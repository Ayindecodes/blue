#!/usr/bin/env python3
"""Watchdog for the TempNumbers bot instances on this server (standard library only).

Runs on the host from cron, outside Docker, so it still reports when Docker or a bot is down.
Messages go to the owner through the server control bot (@Uptimechecksbot): its token and chat are
read from /opt/botplatform/platform.env. Sending with a bot token never conflicts with the control
bot itself (only receiving updates is exclusive).

  tnops.py check        every 5 min: alert when an instance goes down / recovers (no repeats)
  tnops.py offsite      nightly: send each instance's newest database backup (off-server copy)
  tnops.py status       print the current state of every instance
  tnops.py test-alert   send a test message to the owner
  tnops.py addon        (re)start @Uptimechecksbot with the TempNumbers buttons (control_launcher.py)
"""

from __future__ import annotations

import io
import json
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path

HOME = Path("/opt/tempnumbers-ops")
STATE = Path("/var/lib/tnops")
PLATFORM_ENV = Path("/opt/botplatform/platform.env")
OWN_ENV = HOME / "ops.env"  # fallback if the platform is ever removed: ALERT_BOT_TOKEN / ALERT_CHAT_ID
FAILS_BEFORE_ALERT = 2  # 2 checks x 5 min: a restart during an update never alerts
REMIND_AFTER = 6 * 3600

Runner = Callable[[list[str], int], tuple[int, str]]
Sender = Callable[[str], None]


def run(args: list[str], timeout: int = 60) -> tuple[int, str]:
    try:
        p = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
        return p.returncode, (p.stdout + p.stderr).strip()
    except subprocess.TimeoutExpired:
        return 124, "timed out"
    except OSError as exc:
        return 127, str(exc)


def load_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    try:
        lines = path.read_text().splitlines()
    except OSError:
        return values
    for line in lines:
        m = re.match(r"^([A-Z][A-Z0-9_]*)=(.*)$", line.strip())
        if m:
            v = m.group(2)
            if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
                v = v[1:-1]
            values[m.group(1)] = v
    return values


def alert_config() -> tuple[str, list[int]]:
    env = load_env(PLATFORM_ENV) or load_env(OWN_ENV)
    ids = []
    for part in [env.get("ALERT_CHAT_ID", "")] + env.get("OPERATOR_TELEGRAM_IDS", "").split(","):
        part = part.strip()
        if part.isdigit() and int(part) not in ids:
            ids.append(int(part))
    return env.get("ALERT_BOT_TOKEN", ""), ids


def tg_request(token: str, method: str, data: bytes, content_type: str, timeout: int = 60) -> dict:
    req = urllib.request.Request(f"https://api.telegram.org/bot{token}/{method}", data=data,
                                 headers={"Content-Type": content_type})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as exc:
        try:
            return json.load(exc)
        except ValueError:
            return {"ok": False, "description": f"HTTP {exc.code}"}


def send_text(token: str, chat_ids: list[int], text: str) -> None:
    for chat in chat_ids:
        data = urllib.parse.urlencode({"chat_id": chat, "text": text, "parse_mode": "HTML",
                                       "disable_web_page_preview": "true"}).encode()
        r = tg_request(token, "sendMessage", data, "application/x-www-form-urlencoded")
        if not r.get("ok"):
            print(f"{now()} telegram sendMessage failed: {r.get('description')}", file=sys.stderr)


def send_document(token: str, chat: int, path: Path, caption: str) -> bool:
    boundary = uuid.uuid4().hex
    body = io.BytesIO()
    for key, value in {"chat_id": str(chat), "caption": caption, "disable_notification": "true"}.items():
        body.write(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode())
    body.write(f'--{boundary}\r\nContent-Disposition: form-data; name="document"; filename="{path.name}"\r\n'
               "Content-Type: application/octet-stream\r\n\r\n".encode())
    body.write(path.read_bytes())
    body.write(f"\r\n--{boundary}--\r\n".encode())
    r = tg_request(token, "sendDocument", body.getvalue(), f"multipart/form-data; boundary={boundary}", 300)
    return bool(r.get("ok"))


def now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def instances() -> list[dict]:
    return json.loads((HOME / "instances.json").read_text())


# ─── checks ────────────────────────────────────────────────────────────────

def inspect_problems(inst: dict, runner: Runner = run) -> tuple[list[str], dict]:
    """Problems for one instance (empty = healthy) and the bot's /health payload (if reachable)."""
    problems: list[str] = []
    health: dict = {}
    project = inst["project"]
    for svc in ("bot", "postgres", "redis"):
        name = f"{project}-{svc}-1"
        rc, out = runner(["docker", "inspect", "-f", "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}", name], 30)
        if rc != 0:
            problems.append(f"{svc} container missing")
            continue
        state, _, hc = out.strip().partition("|")
        if state != "running":
            problems.append(f"{svc} {state}")
        elif hc == "unhealthy":
            problems.append(f"{svc} unhealthy")
    if not any(p.startswith("bot ") for p in problems):
        rc, out = runner(["docker", "exec", f"{project}-bot-1", "wget", "-qO-", "-T", "10", "http://127.0.0.1:8080/health"], 30)
        try:
            health = json.loads(out) if rc == 0 else {}
        except ValueError:
            health = {}
        if not health.get("ok"):
            problems.append("bot not answering")
        panel = health.get("panel") or {}
        if panel.get("ok") is False:
            since = (panel.get("failingSince") or "")[:16].replace("T", " ")
            problems.append(f"panel login failing since {since} UTC: {panel.get('error')}")
    return problems, health


HINTS = (
    "\n\nWhat to do: open @Uptimechecksbot → 🩺 Check & fix and tap the button it offers.\n"
    "• Bot down: 🔄 Restart.\n"
    "• Panel login failing (password changed): 🔑 New panel password, then send the new password.\n"
    "• Still down after a restart: 📜 Logs → send the last lines to your developer."
)

SERVICE = "botplatform-control"
DROPIN = Path(f"/etc/systemd/system/{SERVICE}.service.d/tempnumbers.conf")
DROPIN_TEXT = (
    "# TempNumbers add-on: start @Uptimechecksbot through the launcher, which runs /opt/botplatform/bin/control.py\n"
    "# unchanged plus /opt/tempnumbers-ops/tn_control_plugin.py. To undo: delete this file, systemctl daemon-reload,\n"
    "# systemctl restart botplatform-control.\n"
    "[Service]\nExecStart=\nExecStart=/usr/bin/python3 -I -u /opt/tempnumbers-ops/control_launcher.py\n"
)
PROC = Path("/proc")
REPAIR_EVERY = 3600


def addon_running(runner: Runner = run, proc: Path = PROC) -> bool | None:
    """Whether @Uptimechecksbot runs with the TempNumbers add-on (None: it is not running, or not on this server)."""
    rc, out = runner(["systemctl", "show", "-p", "MainPID", "--value", SERVICE], 30)
    pid = out.strip()
    if rc != 0 or not pid.isdigit() or pid == "0":
        return None
    try:
        return b"control_launcher.py" in (proc / pid / "cmdline").read_bytes()
    except OSError:
        return None


def install_addon(runner: Runner = run, dropin: Path = DROPIN) -> tuple[int, str]:
    """(Re)start @Uptimechecksbot through the launcher. control.py itself is never changed."""
    dropin.parent.mkdir(parents=True, exist_ok=True)
    dropin.write_text(DROPIN_TEXT)
    for args in (["systemctl", "daemon-reload"], ["systemctl", "restart", SERVICE]):
        rc, out = runner(args, 120)
        if rc != 0:
            return rc, out
    return 0, ""


def check_addon(send: Sender, state_dir: Path, runner: Runner = run, proc: Path = PROC, dropin: Path = DROPIN,
                clock: Callable[[], float] = time.time) -> None:
    path = state_dir / "addon.json"
    try:
        st = json.loads(path.read_text())
    except (OSError, ValueError):
        st = {}
    if not isinstance(st, dict):  # older versions wrote "1" after alerting
        st = {"alerted": True}
    running = addon_running(runner, proc)
    if running is None:
        return  # the control bot is down or restarting: its own checks handle that
    if running:
        if st.get("alerted"):
            send("✅ @Uptimechecksbot shows the TempNumbers bots again.")
        path.unlink(missing_ok=True)
        return
    if clock() - st.get("repaired_at", 0) < REPAIR_EVERY:
        return
    rc, out = install_addon(runner, dropin)  # its service setup was replaced: put the launcher back
    st["repaired_at"] = clock()
    print(f"{now()} addon was not loaded; repair {'ok' if rc == 0 else 'FAILED: ' + out[-200:]}")
    if rc != 0 and not st.get("alerted"):
        send("⚠️ <b>@Uptimechecksbot no longer shows the TempNumbers bots</b>, and I couldn't fix it by myself.\n"
             "Their alerts (these messages) and backups still work.\n\nOn the server run:\n"
             "<code>python3 /opt/tempnumbers-ops/tnops.py addon</code>")
        st["alerted"] = True
    path.write_text(json.dumps(st))


def keep_off(inst: dict, runner: Runner) -> None:
    """A bot turned off from 💳 Subscriptions stays off, even if something started it again."""
    name = f"{inst['project']}-bot-1"
    rc, out = runner(["docker", "inspect", "-f", "{{.State.Status}}", name], 30)
    if rc == 0 and out.strip() in ("running", "restarting"):
        runner(["docker", "stop", name], 120)
        print(f"{now()} {inst['name']} is turned off (subscription): stopped it again")


def check(runner: Runner = run, send: Sender | None = None, state_dir: Path = STATE, clock: Callable[[], float] = time.time,
          items: list[dict] | None = None, proc: Path = PROC, dropin: Path = DROPIN, billing: Path = HOME / "billing") -> None:
    state_dir.mkdir(parents=True, exist_ok=True)
    if send is None:
        token, chats = alert_config()
        send = (lambda text: send_text(token, chats, text)) if token and chats else (lambda text: print(text))
    check_addon(send, state_dir, runner, proc, dropin, clock)
    for inst in items if items is not None else instances():
        path = state_dir / f"{inst['name']}.json"
        if (billing / f"{inst['name']}.off").exists():
            keep_off(inst, runner)
            path.write_text(json.dumps({"fails": 0, "alerted": "ok", "last_alert": 0}))
            continue
        problems, _ = inspect_problems(inst, runner)
        try:
            st = json.loads(path.read_text())
        except (OSError, ValueError):
            st = {"fails": 0, "alerted": "ok", "last_alert": 0}
        t = clock()
        if problems:
            st["fails"] = st.get("fails", 0) + 1
            summary = "; ".join(problems)
            due = st.get("alerted") != summary or t - st.get("last_alert", 0) >= REMIND_AFTER
            if st["fails"] >= FAILS_BEFORE_ALERT and due:
                again = "still " if st.get("alerted") == summary else ""
                send(f"❌ <b>{inst['label']}</b> is {again}NOT working\n{summary}{HINTS}")
                st.update(alerted=summary, last_alert=t)
                print(f"{now()} {inst['name']} ALERT {summary}")
        else:
            if st.get("alerted", "ok") != "ok":
                send(f"✅ <b>{inst['label']}</b> is working again.")
                print(f"{now()} {inst['name']} RECOVERED")
            st = {"fails": 0, "alerted": "ok", "last_alert": 0}
        path.write_text(json.dumps(st))


def newest_dump(backups: str) -> Path | None:
    dumps = sorted(Path(backups).glob("db-2*.dump"), key=lambda p: p.stat().st_mtime)
    return dumps[-1] if dumps else None


def offsite() -> int:
    token, chats = alert_config()
    if not token or not chats:
        print(f"{now()} offsite skipped: no alert bot configured", file=sys.stderr)
        return 1
    rc = 0
    for inst in instances():
        dump = newest_dump(inst["backups"])
        if dump is None or time.time() - dump.stat().st_mtime > 30 * 3600:
            send_text(token, chats, f"⚠️ <b>{inst['label']}</b>: no backup from the last night was found on the server.")
            rc = 1
            continue
        taken = datetime.fromtimestamp(dump.stat().st_mtime, timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
        ok = all(send_document(token, chat, dump, f"💾 Nightly backup: {inst['label']} ({taken})") for chat in chats)
        print(f"{now()} offsite {inst['name']} {'ok' if ok else 'FAILED'}")
        rc |= 0 if ok else 1
    return rc


def status() -> None:
    for inst in instances():
        if (HOME / "billing" / f"{inst['name']}.off").exists():
            print(f"OFF  {inst['label']}: turned off from 💳 Subscriptions")
            continue
        problems, health = inspect_problems(inst)
        panel = (health.get("panel") or {}).get("ok")
        print(f"{'OK  ' if not problems else 'DOWN'} {inst['label']}: bot {'ON' if health.get('botEnabled') else 'OFF/unknown'}, "
              f"panel {'ok' if panel else 'FAILING' if panel is False else 'not checked yet'}"
              + (f" — {'; '.join(problems)}" if problems else ""))


def main(argv: list[str]) -> int:
    cmd = argv[1] if len(argv) > 1 else ""
    if cmd == "check":
        check()
        return 0
    if cmd == "offsite":
        return offsite()
    if cmd == "status":
        status()
        return 0
    if cmd == "addon":
        rc, out = install_addon()
        print("@Uptimechecksbot restarted with the TempNumbers add-on" if rc == 0 else f"FAILED: {out}")
        return rc
    if cmd == "test-alert":
        token, chats = alert_config()
        names = ", ".join(i["label"] for i in instances())
        send_text(token, chats, f"🧪 <b>Test alert</b> from the TempNumbers watchdog.\nAlerts and nightly backups for {names} arrive here.")
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
