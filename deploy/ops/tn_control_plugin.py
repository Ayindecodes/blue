"""TempNumbers add-on for the server control bot (@Uptimechecksbot, /opt/botplatform/bin/control.py).

Makes the TempNumbers bot instances (see /opt/tempnumbers-ops/instances.json) work in the control bot's
existing buttons, like the platform's own bots: Status, Check & fix, Restart, Full test, Backup,
Password / token, Recovery kit, Subscriptions and Help. Logs already list every container.

Loaded by control_launcher.py (`install(module)`), which systemd starts instead of control.py, so updates of
control.py never drop it. It only wraps Controller methods; whenever the add-on itself fails, the original
behaviour runs, so the control bot keeps working. Standard library only.

Subscriptions: a client's TempNumbers bot takes part in the control bot's own subscription code (payments,
receipts sent by the client's bot to its owner, reminders, turning off and on). The add-on only answers that
code's questions for it: its token and owner (tenant_env / owner_id), where its payments are kept (billing),
and what "botctl suspend/resume" means for it (stop/start its bot container).
"""

from __future__ import annotations

import io
import json
import logging
import os
import re
import subprocess
import tarfile
import time
from datetime import datetime, timezone
from pathlib import Path

log = logging.getLogger("control.tempnumbers")

OPS = Path(os.environ.get("TN_OPS_DIR", "/opt/tempnumbers-ops"))
KEY = "tn~"  # target prefix: can never collide with a platform tenant slug ([a-z][a-z0-9-]+)
SETTINGS = {"TP": ("TEMP_NUMBERS_AGENT_PASSWORD", "panel password"), "TT": ("TELEGRAM_BOT_TOKEN", "bot token")}
TOKEN_RE = re.compile(r"^\d{6,}:[A-Za-z0-9_-]{30,}$")
HEALTH_WAIT = 150  # seconds to wait for a restarted bot (the panel check runs ~30 s after start)

HELP_TEXT = """🔢 <b>TempNumbers bots</b> (@Temppnumbers_bot, @tempnumberadderbot)

They give workers numbers from tempnumbers.net. They are separate from the other bots, but every button
here works for them too.

• <b>🩺 Check & fix</b> shows when one is down, its panel login fails, or it is turned OFF, with the fix button.
• <b>🔑 Password / token</b> → the bot → <b>New panel password</b> after the panel password was changed, or
  <b>New bot token</b> after a new token was made in @BotFather.
• <b>💾 Backup</b> and the nightly backups (04:40 UTC) include them.
• A bot turned OFF in its own /admin (Bot Status) is not broken: its owner turns it back on there.
• <b>💳 Subscriptions</b> covers a client's TempNumbers bot like the other clients: record a payment (its bot
  sends the owner the receipt, valid 1 month), reminders twice a day from 3 days before the end date, and
  ⏸ Turn off / ▶️ Turn on. A bot you own yourself is never billed.

Full guide: docs/OPERATIONS.md in the GitHub repo Ayindecodes/tempnumbers."""


# ─── instances ──────────────────────────────────────────────────────────────

def instances() -> list[dict]:
    return json.loads((OPS / "instances.json").read_text())


def by_key(key: str) -> dict | None:
    if not key.startswith(KEY):
        return None
    return next((i for i in instances() if i["name"] == key[len(KEY):]), None)


def short(inst: dict) -> str:
    return inst["label"].split(" ")[0]


def env_path(inst: dict) -> Path:
    return Path(inst["dir"]) / inst.get("env", ".env")


def read_env(path: Path) -> dict[str, str]:
    out = {}
    for line in path.read_text().splitlines():
        k, sep, v = line.partition("=")
        if sep and re.match(r"^[A-Z][A-Z0-9_]*$", k):
            out[k] = v
    return out


def compose_args(inst: dict) -> list[str]:
    args = ["docker", "compose", "-f", str(Path(inst["dir"]) / inst.get("compose", "docker-compose.yml")),
            "--project-directory", inst["dir"]]
    if inst.get("profile"):
        args += ["--profile", inst["profile"]]
    return args


def health(ctl, inst: dict) -> dict:
    rc, out = ctl.run(["docker", "exec", f"{inst['project']}-bot-1", "wget", "-qO-", "-T", "10",
                       "http://127.0.0.1:8080/health"], timeout=30)
    try:
        return json.loads(out) if rc == 0 else {}
    except ValueError:
        return {}


def container_problems(ctl, conts: dict, inst: dict) -> list[str]:
    bad = []
    for svc in ("bot", "postgres", "redis"):
        ok, state = ctl.health(conts.get(f"{inst['project']}-{svc}-1"))
        if not ok:
            bad.append(f"{'database' if svc == 'postgres' else svc} {state}")
    return bad


def dump_db(inst: dict, target: Path) -> None:
    """pg_dump of the instance's database into `target` (binary, so not via the text runner)."""
    tmp = target.with_suffix(".part")
    with open(tmp, "wb") as fh:
        p = subprocess.run(["docker", "exec", f"{inst['project']}-postgres-1", "pg_dump", "-U", "tempnumbers",
                            "-d", "tempnumbers", "-Fc"], stdout=fh, stderr=subprocess.PIPE, timeout=300)
    if p.returncode != 0 or tmp.stat().st_size == 0:
        tmp.unlink(missing_ok=True)
        raise RuntimeError(p.stderr.decode(errors="replace")[-300:] or "pg_dump failed")
    os.chmod(tmp, 0o600)
    os.replace(tmp, target)


def newest_dump(inst: dict) -> Path | None:
    dumps = sorted(Path(inst["backups"]).glob("db-2*.dump"), key=lambda p: p.stat().st_mtime)
    return dumps[-1] if dumps else None


def billing_dir() -> Path:
    d = OPS / "billing"
    d.mkdir(mode=0o700, parents=True, exist_ok=True)
    return d


def off_marker(inst: dict) -> Path:
    """Exists while the bot is turned off from 💳 Subscriptions (the watchdog keeps it stopped, without alerts)."""
    return OPS / "billing" / f"{inst['name']}.off"


def is_off(inst: dict) -> bool:
    return off_marker(inst).exists()


def switch(runner, inst: dict, off: bool) -> tuple[int, str]:
    """`botctl suspend|resume` for a TempNumbers bot: stop or start its bot container (data stays)."""
    marker = off_marker(inst)
    if off:
        billing_dir()
        marker.write_text(datetime.now(timezone.utc).isoformat())  # first, so the watchdog never alerts
        rc, out = runner(compose_args(inst) + ["stop", "bot"], timeout=300)
        if rc != 0:
            marker.unlink(missing_ok=True)
        return rc, out
    rc, out = runner(compose_args(inst) + ["up", "-d", "bot"], timeout=600)
    if rc == 0:
        marker.unlink(missing_ok=True)
    return rc, out


def set_env_value(path: Path, key: str, value: str) -> None:
    """Replace KEY=… in a docker env file (values are literal there), keeping a .bak copy of the old file."""
    lines = path.read_text().splitlines()
    out, found = [], False
    for line in lines:
        if line.startswith(f"{key}="):
            out.append(f"{key}={value}")
            found = True
        else:
            out.append(line)
    if not found:
        out.append(f"{key}={value}")
    backup = path.with_name(path.name + ".bak")
    backup.write_text(path.read_text())
    os.chmod(backup, 0o600)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text("\n".join(out) + "\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


# ─── install ────────────────────────────────────────────────────────────────

def install(mod) -> None:
    """Wrap the control bot's Controller so its buttons also cover the TempNumbers bots."""
    C = mod.Controller
    if getattr(C, "_tn_installed", False):
        return
    esc, Problem, HOME = mod.esc, mod.Problem, mod.HOME
    AFTER = getattr(mod, "AFTER", [[HOME]])

    def safe(fallback):
        def deco(fn):
            def wrapper(self, *args):
                try:
                    return fn(self, *args)
                except Exception:  # never let the add-on break the control bot
                    log.exception("TempNumbers add-on failed in %s; using the original", fn.__name__)
                    return fallback(self, *args)
            wrapper.__name__ = fn.__name__
            return wrapper
        return deco

    def ours_failed(self, chat_id, *_):
        self.send(chat_id, "❌ Something went wrong with the TempNumbers bots action. Try again, or send "
                           "📜 Logs to your developer.", [[HOME]])

    # ── 📊 Status ──
    orig_status = C.status_text

    @safe(orig_status)
    def status_text(self):
        text = orig_status(self)
        conts = self.containers()
        if not conts:
            return text
        insts = instances()
        projects = {esc(i["project"]) for i in insts}
        kept = [ln for ln in text.split("\n") if not any(re.match(rf"^(✅|❌) {re.escape(p)}: ", ln) for p in projects)]
        # drop the "Other bots" header if nothing is left under it
        if "<b>Other bots on this server</b>" in kept:
            i = kept.index("<b>Other bots on this server</b>")
            if i == len(kept) - 1 or not kept[i + 1].strip():
                del kept[i]
                if i > 0 and not kept[i - 1].strip():
                    del kept[i - 1]
        lines = kept + ["", "<b>TempNumbers bots</b>"]
        for inst in insts:
            sub = sub_note(self, inst)
            if is_off(inst):
                lines.append(f"⏸ <b>{esc(inst['label'])}</b>: turned off (💳 Subscriptions)")
                continue
            bad = container_problems(self, conts, inst)
            h = health(self, inst) if not bad else {}
            panel = (h.get("panel") or {}).get("ok")
            ok = not bad and bool(h.get("ok")) and panel is not False
            if bad:
                parts = bad
            else:
                parts = ["bot working" if h.get("ok") else "bot not answering",
                         "ON" if h.get("botEnabled") else "turned OFF (its /admin → Bot Status)",
                         {True: "panel login ok", False: "panel login FAILING"}.get(panel, "panel login ?")]
            lines.append(f"{'✅' if ok else '❌'} <b>{esc(inst['label'])}</b>: {', '.join(parts)}{sub}")
        return "\n".join(lines)

    def sub_note(self, inst) -> str:
        """ " · 💳 paid until …" for a client's (billed) bot; nothing for the operator's own bots."""
        try:
            if ours(self, inst["name"]) is None or self.own(inst["name"]):
                return ""
            with billing_context(self):
                return f" · 💳 {esc(self.sub_line(inst['name'], 'num'))}"
        except Exception:
            return ""

    # ── 🩺 Check & fix ──
    orig_diagnose = C.diagnose

    @safe(orig_diagnose)
    def diagnose(self):
        problems = orig_diagnose(self)
        conts = self.containers()
        if not conts:
            return problems
        insts = instances()
        generic = tuple(f"<b>{esc(i['project'])}</b> is not working" for i in insts)
        problems = [p for p in problems if not p.text.startswith(generic)]
        for inst in insts:
            if is_off(inst):  # turned off from 💳 Subscriptions on purpose
                continue
            label, name, restart = esc(inst["label"]), short(inst), f"rx:p.{inst['project']}"
            bad = container_problems(self, conts, inst)
            if bad:
                problems.append(Problem(True, f"<b>{label}</b> is not working ({esc(', '.join(bad))}).",
                                        [[(f"🔄 Restart {name}", restart)]]))
                continue
            env = read_env(env_path(inst))
            token = env.get("TELEGRAM_BOT_TOKEN", "")
            if token and self.bot_info(token) is False:
                problems.append(Problem(True, f"The token of <b>{label}</b> no longer works: it was revoked or the bot "
                                              "was deleted in @BotFather. Make a new token and enter it here.",
                                        [[(f"🔑 New bot token · {name}", f"pk:{KEY}{inst['name']}.TT")]]))
                continue
            h = health(self, inst)
            if not h.get("ok"):
                problems.append(Problem(True, f"<b>{label}</b> is not answering.", [[(f"🔄 Restart {name}", restart)]]))
                continue
            panel = h.get("panel") or {}
            if panel.get("ok") is False:
                since = (panel.get("failingSince") or "")[:16].replace("T", " ")
                login = esc(env.get("TEMP_NUMBERS_AGENT_USERNAME", "?"))
                problems.append(Problem(True, f"<b>{label}</b> can't log in to tempnumbers.net (login {login}) since {since} "
                                              "UTC, so workers can't get numbers. Usually the panel password was "
                                              "changed: get the new one.",
                                        [[(f"🔑 New panel password · {name}", f"pk:{KEY}{inst['name']}.TP")],
                                         [(f"🔄 Restart {name} and retry", restart)]]))
            if h.get("botEnabled") is False:
                problems.append(Problem(False, f"<b>{label}</b> is turned OFF in its own admin panel, so workers can't "
                                               "get numbers. Its owner turns it on: /admin → Bot Status → Turn ON."))
        return problems

    # ── 🔄 Restart: readable names ──
    orig_targets = C.restart_targets

    @safe(orig_targets)
    def restart_targets(self):
        targets = orig_targets(self)
        for inst in instances():
            key = f"p.{inst['project']}"
            if key in targets:
                if is_off(inst):  # a restart would start a bot turned off for non-payment
                    del targets[key]
                else:
                    targets[key] = f"{inst['label']} (TempNumbers)"
        return targets

    # Screens that list bots: the original screen, with the TempNumbers bots added above its last buttons.
    NAV = {"menu", "tx:all", "pw", "sb", "bs", "hp", "fx"}

    def with_rows(self, orig, chat_id, arg, extra):
        real_show = self.show

        def show(cid, text, buttons=None):
            if buttons is not None:
                i = len(buttons)
                while i > 0 and any(cb in NAV for _, cb in buttons[i - 1]):
                    i -= 1
                buttons = buttons[:i] + extra + buttons[i:]
            return real_show(cid, text, buttons)

        self.show = show
        try:
            return orig(self, chat_id, arg)
        finally:
            del self.show

    # ── 🧪 Full test ──
    orig_ts, orig_tx = C.do_ts, C.do_tx

    def run_test(self, chat_id, inst) -> bool:
        self.progress(chat_id, f"⏳ Testing {esc(inst['label'])}… (about a minute)", replace=False)
        rc, out = self.run(["docker", "exec", f"{inst['project']}-bot-1", "node", "dist/cli/prodCheck.js"], timeout=900)
        self.show(chat_id, f"🧪 Test of <b>{esc(inst['label'])}</b> finished. Results below 👇")
        self.send_output(chat_id, "✅ All checks passed. (⚠️ lines are only notes.)" if rc == 0
                         else "❌ Some checks failed. Tap 🩺 Check & fix, or send this to your developer:", out)
        return rc == 0

    @safe(orig_ts)
    def do_ts(self, chat_id, arg):
        rows = [[(i["label"], f"tx:{KEY}{i['name']}")] for i in instances() if not is_off(i)]
        with_rows(self, orig_ts, chat_id, arg, rows)

    def do_tx(self, chat_id, arg):
        if arg.startswith(KEY):
            try:
                inst = by_key(arg)
                if inst is None:
                    self.show(chat_id, "That bot no longer exists.", [[HOME]])
                    return
                run_test(self, chat_id, inst)
                self.send(chat_id, "Anything else?", AFTER)
            except Exception:
                log.exception("TempNumbers test failed")
                ours_failed(self, chat_id)
            return
        orig_tx(self, chat_id, arg)
        if arg == "all":
            try:
                for inst in [i for i in instances() if not is_off(i)]:
                    self._mid = None
                    run_test(self, chat_id, inst)
                self.send(chat_id, "That was every bot. Anything else?", AFTER)
            except Exception:
                log.exception("TempNumbers test (all) failed")
                ours_failed(self, chat_id)

    # ── 💾 Backup ──
    orig_bk = C.do_bk

    def do_bk(self, chat_id, arg):
        orig_bk(self, chat_id, arg)
        try:
            self._mid = None
            self.progress(chat_id, "⏳ Backing up the TempNumbers bots…", replace=False)
            for inst in instances():
                target = Path(inst["backups"]) / f"db-{datetime.now(timezone.utc):%Y-%m-%d}.dump"
                try:
                    dump_db(inst, target)
                except Exception as exc:
                    self.send(chat_id, f"❌ Backup of <b>{esc(inst['label'])}</b> failed: {esc(str(exc)[:200])}")
                    continue
                self.tg.send_document(chat_id, f"{inst['name']}-{target.name}", target.read_bytes(),
                                      f"💾 Backup of <b>{esc(inst['label'])}</b>")
            self.send(chat_id, "✅ TempNumbers backups done. They also happen every night by themselves.", [[HOME]])
        except Exception:
            log.exception("TempNumbers backup failed")
            ours_failed(self, chat_id)

    # ── 🔑 Password / token ──
    orig_pw, orig_pt, orig_pk, orig_apply = C.do_pw, C.do_pt, C.do_pk, C.apply_setting

    @safe(orig_pw)
    def do_pw(self, chat_id, arg):
        with_rows(self, orig_pw, chat_id, arg, [[(i["label"], f"pt:{KEY}{i['name']}")] for i in instances()])

    def do_pt(self, chat_id, arg):
        if not arg.startswith(KEY):
            return orig_pt(self, chat_id, arg)
        inst = by_key(arg)
        if inst is None:
            self.show(chat_id, "That bot no longer exists.", [[HOME]])
            return
        rows = [[(f"New {label}", f"pk:{arg}.{code}")] for code, (_, label) in SETTINGS.items()]
        self.show(chat_id, f"🔑 What changed for <b>{esc(inst['label'])}</b>?", rows + [[("⬅️ Back", "pw"), HOME]])

    def do_pk(self, chat_id, arg):
        slug, _, code = arg.rpartition(".")
        if not slug.startswith(KEY):
            return orig_pk(self, chat_id, arg)
        inst = by_key(slug)
        if inst is None or code not in SETTINGS:
            self.show(chat_id, "That bot no longer exists.", [[HOME]])
            return
        self.pending[chat_id] = (code, slug, time.time())
        self.show(chat_id, f"✍️ Send me the new <b>{SETTINGS[code][1]}</b> for <b>{esc(inst['label'])}</b> now, as a "
                           "normal message.\n\nI delete your message right away. Changed your mind? Tap Cancel.",
                  [[("✖️ Cancel", "menu")]])

    def apply_setting(self, chat_id, message_id, slug, code, value):
        if not slug.startswith(KEY):
            return orig_apply(self, chat_id, message_id, slug, code, value)
        try:
            self.tg.call("deleteMessage", chat_id=chat_id, message_id=message_id)
        except Exception:
            pass
        try:
            apply_ours(self, chat_id, slug, code, value.strip())
        except Exception:
            log.exception("TempNumbers setting change failed")
            ours_failed(self, chat_id)

    def apply_ours(self, chat_id, slug, code, value):
        inst = by_key(slug)
        if inst is None or code not in SETTINGS:
            self.send(chat_id, "That bot no longer exists.", [[HOME]])
            return
        key, label = SETTINGS[code]
        retry = [[("🔑 Try again", f"pk:{slug}.{code}"), HOME]]
        if not value or "\n" in value or len(value) > 200:
            self.send(chat_id, "❌ I can't use that (empty, too long or a line break). Nothing was changed.", retry)
            return
        if code == "TT":
            others = [read_env(env_path(i)).get("TELEGRAM_BOT_TOKEN") for i in instances() if i is not inst]
            if not TOKEN_RE.match(value) or value in others or self.bot_info(value) is False:
                self.send(chat_id, "❌ Telegram does not accept that token, or another bot already uses it. "
                                   "Nothing was changed.", retry)
                return
        if is_off(inst):
            set_env_value(env_path(inst), key, value)
            self.send(chat_id, f"✅ New {label} saved for <b>{esc(inst['label'])}</b>. The bot is turned off "
                               "(💳 Subscriptions); it uses the new value when it is turned back on.", AFTER)
            return
        self.progress(chat_id, f"⏳ Saving the new {label} for {esc(inst['label'])} and restarting it… "
                               "(1–2 minutes)", replace=False)
        set_env_value(env_path(inst), key, value)
        rc, out = self.run(compose_args(inst) + ["up", "-d", "--force-recreate", "bot"], timeout=600)
        if rc != 0:
            self.show(chat_id, "❌ The bot did not restart. The new value is saved; tap 🩺 Check & fix.", AFTER)
            self.send_output(chat_id, "Details for your developer:", mod.tail(out.replace(value, "•••"), 1500))
            return
        started, h = time.time(), {}
        while time.time() - started < HEALTH_WAIT:
            time.sleep(5)
            h = health(self, inst)
            if h.get("ok") and (code != "TP" or (h.get("panel") or {}).get("ok") is not None):
                break
        note = ""
        if code == "TP":
            panel = (h.get("panel") or {}).get("ok")
            note = ("\n\n✅ The panel login works. Workers can get numbers again." if panel
                    else "\n\n❌ The panel login still fails. The password may be wrong: check it." if panel is False
                    else "\n\n⏳ The panel login was not checked yet: tap 🩺 Check & fix in a minute.")
        elif not h.get("ok"):
            note = "\n\n⚠️ The bot has not answered yet: tap 🩺 Check & fix in a minute."
        buttons = [[("🔑 Enter it again", f"pk:{slug}.TP")]] + AFTER if "still fails" in note else AFTER
        self.show(chat_id, f"✅ New {label} saved for <b>{esc(inst['label'])}</b>.{note}", buttons)

    # ── 🧰 Recovery kit ──
    orig_kit = C.build_kit

    @safe(orig_kit)
    def build_kit(self):
        base = orig_kit(self)
        out = io.BytesIO()
        with tarfile.open(fileobj=io.BytesIO(base), mode="r:gz") as src, tarfile.open(fileobj=out, mode="w:gz") as tar:
            for member in src.getmembers():
                tar.addfile(member, src.extractfile(member) if member.isfile() else None)

            def add(name: str, data: bytes) -> None:
                info = tarfile.TarInfo(name)
                info.size, info.mode, info.mtime = len(data), 0o600, int(time.time())
                tar.addfile(info, io.BytesIO(data))

            add("tempnumbers/README.txt", (
                "TempNumbers bots (separate from the platform bots)\n\n"
                "instances.json             which bots exist and where they live\n"
                "<name>/.env, pg.env        bot token, panel login, database password\n"
                "<name>/compose file        how the bot is started\n"
                "<name>/db.dump             newest database backup\n"
                "billing/<name>.json        subscription payments (💳 Subscriptions)\n\n"
                "Rebuild: see docs/OPERATIONS.md in the GitHub repo Ayindecodes/tempnumbers.\n").encode())
            add("tempnumbers/instances.json", (OPS / "instances.json").read_bytes())
            for f in sorted((OPS / "billing").glob("*.json")):
                add(f"tempnumbers/billing/{f.name}", f.read_bytes())  # subscriptions: payments and receipt numbers
            for inst in instances():
                d = Path(inst["dir"])
                for fname in (inst.get("env", ".env"), "pg.env", inst.get("compose", "docker-compose.yml")):
                    if (d / fname).is_file():
                        add(f"tempnumbers/{inst['name']}/{fname}", (d / fname).read_bytes())
                dump = newest_dump(inst)
                if dump:
                    add(f"tempnumbers/{inst['name']}/db.dump", dump.read_bytes())
        return out.getvalue()

    # ── 💳 Subscriptions ──
    # The control bot's own subscription code runs unchanged. While one of its screens or the reminder tick runs,
    # tenants() also lists the TempNumbers bots, and the few methods it asks about a bot answer for them.
    orig_tenants, orig_env, orig_owner = C.tenants, C.tenant_env, C.owner_id
    orig_billing, orig_save, orig_init = C.billing, C.save_billing, C.__init__

    def ours(self, slug):
        """The TempNumbers instance called `slug`, unless a platform client has that name (that one wins)."""
        if not isinstance(slug, str) or not slug or (self.root / "tenants" / slug / "tenant.env").is_file():
            return None
        return next((i for i in instances() if i["name"] == slug), None)

    def mine(self, slug):
        try:
            return ours(self, slug)
        except Exception:
            log.exception("TempNumbers add-on: instances.json unreadable")
            return None

    class billing_context:
        def __init__(self, ctl):
            self.ctl = ctl

        def __enter__(self):
            self.ctl._tn_bill = getattr(self.ctl, "_tn_bill", 0) + 1

        def __exit__(self, *exc):
            self.ctl._tn_bill -= 1

    def owner_of(self, inst):
        configured = read_env(env_path(inst)).get("OWNER_TELEGRAM_ID", "")
        if configured.isdigit():
            return int(configured)
        cache = self.__dict__.setdefault("_tn_owners", {})
        hit = cache.get(inst["name"])
        if hit and time.time() - hit[1] < 60:
            return hit[0]
        rc, out = self.run(["docker", "exec", f"{inst['project']}-postgres-1", "psql", "-U", "tempnumbers", "-d",
                            "tempnumbers", "-tAc", "select telegram_user_id from telegram_admins where role = 'owner'"],
                           timeout=30)
        owner = int(out.strip()) if rc == 0 and out.strip().isdigit() else None
        if rc == 0:
            cache[inst["name"]] = (owner, time.time())
        return owner

    def tenants(self):
        found = orig_tenants(self)
        if not getattr(self, "_tn_bill", 0):
            return found
        try:
            return sorted(found + [i["name"] for i in instances() if i["name"] not in found])
        except Exception:
            log.exception("TempNumbers add-on: instances.json unreadable")
            return found

    def tenant_env(self, slug):
        inst = mine(self, slug)
        if inst is None:
            return orig_env(self, slug)
        env = read_env(env_path(inst))
        out = {"BOT_TOKEN": env.get("TELEGRAM_BOT_TOKEN", ""), "BRAND_NAME": short(inst)}
        owner = owner_of(self, inst)
        if owner:
            out["OWNER_TELEGRAM_ID"] = str(owner)
        if is_off(inst):
            out["SUSPENDED"] = "true"
        return out

    def owner_id(self, slug):
        inst = mine(self, slug)
        return orig_owner(self, slug) if inst is None else owner_of(self, inst)

    def billing(self, slug):
        inst = mine(self, slug)
        if inst is None:
            return orig_billing(self, slug)
        try:
            return json.loads((billing_dir() / f"{inst['name']}.json").read_text())
        except (OSError, ValueError):
            return {}

    def save_billing(self, slug, data):
        inst = mine(self, slug)
        if inst is None:
            return orig_save(self, slug, data)
        mod.write_json(billing_dir() / f"{inst['name']}.json", data)

    def __init__(self, *args, **kwargs):
        orig_init(self, *args, **kwargs)
        runner = self.run

        def run(args, timeout=300):
            if len(args) >= 3 and args[0] == getattr(self, "botctl", None) and args[1] in ("suspend", "resume"):
                inst = mine(self, args[2])
                if inst is not None:
                    return switch(runner, inst, args[1] == "suspend")
            return runner(args, timeout=timeout)

        self.run = run

    def in_billing(name):
        orig = getattr(C, name, None)
        if orig is None:
            return

        def wrapper(self, *args, **kwargs):
            with billing_context(self):
                return orig(self, *args, **kwargs)

        wrapper.__name__ = name
        setattr(C, name, wrapper)

    for name in ("do_sb", "do_sv", "do_sp", "do_sa", "confirm_payment", "do_sy", "do_sg", "do_sx", "do_sxx", "do_sr",
                 "billing_tick"):
        in_billing(name)

    for fn in (status_text, diagnose, restart_targets, do_ts, do_tx, do_bk, do_pw, do_pt, do_pk, apply_setting,
               build_kit, tenants, tenant_env, owner_id, billing, save_billing, __init__):
        setattr(C, fn.__name__, fn)
    if isinstance(getattr(mod, "HELP", None), dict):
        mod.HELP["tn"] = ("🔢 TempNumbers bots", HELP_TEXT, [])
    C._tn_installed = True
    try:
        log.info("TempNumbers add-on loaded for %d bot(s)", len(instances()))
    except Exception as exc:  # buttons fall back to the originals until the config is readable
        log.warning("TempNumbers add-on loaded, but %s/instances.json is unreadable: %s", OPS, exc)
