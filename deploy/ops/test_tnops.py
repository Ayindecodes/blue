"""Tests for the watchdog (python -m unittest deploy/ops/test_tnops.py). No Docker or network needed."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import tnops  # noqa: E402

INST = {"name": "demo", "label": "@demo_bot", "project": "demo", "backups": "/nonexistent"}


def fake_runner(states: dict[str, str], health: dict | None):
    """states: service -> 'running|healthy' or None for missing."""
    def runner(args, timeout):
        if args[:2] == ["docker", "inspect"]:
            svc = args[-1].removeprefix("demo-").removesuffix("-1")
            st = states.get(svc)
            return (0, st) if st else (1, "No such object")
        if args[:2] == ["docker", "exec"]:
            return (0, json.dumps(health)) if health is not None else (1, "error")
        return 1, ""
    return runner


HEALTHY = {"bot": "running|healthy", "postgres": "running|healthy", "redis": "running|healthy"}
OK_HEALTH = {"ok": True, "botEnabled": True, "panel": {"ok": True}}


class Check(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.sent: list[str] = []
        self.t = 1_000_000.0

    def run_check(self, states, health):
        tnops.check(runner=fake_runner(states, health), send=self.sent.append, state_dir=self.dir,
                    clock=lambda: self.t, items=[INST])

    def test_healthy_sends_nothing(self):
        self.run_check(HEALTHY, OK_HEALTH)
        self.assertEqual(self.sent, [])

    def test_alerts_only_after_two_failed_checks_then_once(self):
        down = {**HEALTHY, "bot": "exited|"}
        self.run_check(down, None)
        self.assertEqual(self.sent, [])  # a single failure (e.g. restart during update) is ignored
        self.run_check(down, None)
        self.assertEqual(len(self.sent), 1)
        self.assertIn("@demo_bot", self.sent[0])
        self.assertIn("bot exited", self.sent[0])
        self.run_check(down, None)
        self.assertEqual(len(self.sent), 1)  # no repeats

    def test_reminds_after_six_hours_and_reports_recovery(self):
        down = {**HEALTHY, "postgres": None}
        self.run_check(down, OK_HEALTH)
        self.run_check(down, OK_HEALTH)
        self.t += 6 * 3600
        self.run_check(down, OK_HEALTH)
        self.assertEqual(len(self.sent), 2)
        self.assertIn("still NOT working", self.sent[1])
        self.run_check(HEALTHY, OK_HEALTH)
        self.assertIn("working again", self.sent[-1])

    def test_recovery_after_single_blip_is_silent(self):
        self.run_check({**HEALTHY, "bot": "restarting|"}, None)
        self.run_check(HEALTHY, OK_HEALTH)
        self.assertEqual(self.sent, [])

    def test_panel_login_failure_is_reported(self):
        bad = {"ok": True, "panel": {"ok": False, "error": "login rejected", "failingSince": "2026-10-29T21:00:00Z"}}
        self.run_check(HEALTHY, bad)
        self.run_check(HEALTHY, bad)
        self.assertIn("panel login failing since 2026-10-29 21:00 UTC: login rejected", self.sent[0])

    def test_unhealthy_and_unanswering_bot(self):
        problems, _ = tnops.inspect_problems(INST, fake_runner({**HEALTHY, "redis": "running|unhealthy"}, {"ok": False}))
        self.assertEqual(problems, ["redis unhealthy", "bot not answering"])


class Addon(unittest.TestCase):
    """@Uptimechecksbot must run through control_launcher.py; the watchdog repairs that by itself."""

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.proc = self.dir / "proc"
        (self.proc / "42").mkdir(parents=True)
        self.dropin = self.dir / "dropin" / "tempnumbers.conf"
        self.sent: list[str] = []
        self.calls: list[list[str]] = []
        self.restart_ok = True
        self.t = 1_000_000.0

    def cmdline(self, text: str):
        (self.proc / "42" / "cmdline").write_bytes(text.replace(" ", "\0").encode())

    def runner(self, args, timeout):
        self.calls.append(args)
        if args[:2] == ["systemctl", "show"]:
            return 0, "42\n"
        if args[:2] == ["systemctl", "restart"]:
            if self.restart_ok:
                self.cmdline("/usr/bin/python3 -I -u /opt/tempnumbers-ops/control_launcher.py")
            return (0, "") if self.restart_ok else (1, "Job failed")
        if args[:2] == ["systemctl", "daemon-reload"]:
            return 0, ""
        return fake_runner(HEALTHY, OK_HEALTH)(args, timeout)

    def check(self):
        tnops.check(runner=self.runner, send=self.sent.append, state_dir=self.dir / "state", clock=lambda: self.t,
                    items=[INST], proc=self.proc, dropin=self.dropin, billing=self.dir / "billing")

    def test_running_with_the_addon_does_nothing(self):
        self.cmdline("/usr/bin/python3 -I -u /opt/tempnumbers-ops/control_launcher.py")
        self.check()
        self.assertEqual(self.sent, [])
        self.assertFalse(any(c[:2] == ["systemctl", "restart"] for c in self.calls))

    def test_without_the_addon_it_restores_the_launcher_silently(self):
        self.cmdline("/usr/bin/python3 -I -u /opt/botplatform/bin/control.py")
        self.check()
        self.assertIn("ExecStart=/usr/bin/python3 -I -u /opt/tempnumbers-ops/control_launcher.py", self.dropin.read_text())
        self.assertIn(["systemctl", "daemon-reload"], self.calls)
        self.assertIn(["systemctl", "restart", "botplatform-control"], self.calls)
        self.assertEqual(self.sent, [])
        self.check()
        self.assertEqual(sum(c[:2] == ["systemctl", "restart"] for c in self.calls), 1)

    def test_failed_repair_alerts_once_and_retries_hourly(self):
        self.cmdline("/usr/bin/python3 -I -u /opt/botplatform/bin/control.py")
        self.restart_ok = False
        self.check()
        self.check()
        self.assertEqual(len(self.sent), 1)
        self.assertIn("tnops.py addon", self.sent[0])
        self.assertEqual(sum(c[:2] == ["systemctl", "restart"] for c in self.calls), 1)
        self.t += 3600
        self.restart_ok = True
        self.check()
        self.check()
        self.assertIn("shows the TempNumbers bots again", self.sent[-1])

    def test_alert_state_from_older_version_reports_the_fix(self):
        (self.dir / "state").mkdir()
        (self.dir / "state" / "addon.json").write_text("1")
        self.cmdline("/usr/bin/python3 -I -u /opt/tempnumbers-ops/control_launcher.py")
        self.check()
        self.assertEqual(self.sent, ["✅ @Uptimechecksbot shows the TempNumbers bots again."])

    def test_control_bot_not_running_is_left_alone(self):
        tnops.check(runner=lambda a, t: (0, "0\n") if a[:2] == ["systemctl", "show"] else fake_runner(HEALTHY, OK_HEALTH)(a, t),
                    send=self.sent.append, state_dir=self.dir / "state", items=[INST], proc=self.proc,
                    dropin=self.dropin, billing=self.dir / "billing")
        self.assertFalse(self.dropin.exists())
        self.assertEqual(self.sent, [])


class TurnedOff(unittest.TestCase):
    """A bot turned off from 💳 Subscriptions: no alerts, and it stays stopped."""

    def test_no_alert_and_kept_stopped(self):
        d = Path(tempfile.mkdtemp())
        (d / "billing").mkdir()
        (d / "billing" / "demo.off").write_text("x")
        calls, sent = [], []

        def runner(args, timeout):
            calls.append(args)
            if args[:2] == ["systemctl", "show"]:
                return 0, "0"
            if args[:2] == ["docker", "inspect"]:
                return 0, "running"
            return 0, ""

        for _ in range(3):
            tnops.check(runner=runner, send=sent.append, state_dir=d / "state", items=[INST], proc=d,
                        dropin=d / "x.conf", billing=d / "billing")
        self.assertEqual(sent, [])
        self.assertIn(["docker", "stop", "demo-bot-1"], calls)


class Env(unittest.TestCase):
    def test_reads_quoted_values(self):
        p = Path(tempfile.mkdtemp()) / "x.env"
        p.write_text("ALERT_BOT_TOKEN='123:abc'\nALERT_CHAT_ID='42'\n# comment\n")
        self.assertEqual(tnops.load_env(p), {"ALERT_BOT_TOKEN": "123:abc", "ALERT_CHAT_ID": "42"})


if __name__ == "__main__":
    unittest.main()
