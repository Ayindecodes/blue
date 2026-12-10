"""Tests for the TempNumbers add-on, run against the real control.py (copied to _vendor/).

    python -X utf8 -m unittest deploy/ops/test_tn_control_plugin.py
"""

import importlib.util
import json
import os
import sys
import tarfile
import io
import shutil
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).parent
TMP = Path(tempfile.mkdtemp())
os.environ["TN_OPS_DIR"] = str(TMP / "ops")
sys.path.insert(0, str(HERE))
import tn_control_plugin as plugin  # noqa: E402

spec = importlib.util.spec_from_file_location("control", HERE / "_vendor" / "control.py")
control = importlib.util.module_from_spec(spec)
sys.modules["control"] = control
spec.loader.exec_module(control)
plugin.install(control)
plugin.HEALTH_WAIT = 0.1
plugin.time.sleep = lambda s: None

TOKEN_A = "1111111111:" + "A" * 35
TOKEN_B = "2222222222:" + "B" * 35
TOKEN_P = "3333333333:" + "P" * 35  # a platform client's bot
NAMES = {TOKEN_A: "temppnumbers_bot", TOKEN_B: "tempnumberadderbot", TOKEN_P: "mediatelnew_bot"}
CLIENT = 7955305827  # owner of the client's TempNumbers bot


class FakeTg:
    def __init__(self):
        self.calls, self.docs, self.n = [], [], 100

    def call(self, method, http_timeout=30, **params):
        self.calls.append((method, params))
        self.n += 1
        return {"message_id": self.n}

    def send_document(self, chat_id, filename, content, caption="", silent=False):
        self.docs.append((filename, content, caption))

    def texts(self):
        return [p.get("text", "") for m, p in self.calls if m in ("sendMessage", "editMessageText")]

    def buttons(self):
        out = []
        for m, p in self.calls:
            mk = p.get("reply_markup")
            if mk and "inline_keyboard" in mk:
                out += [b for row in mk["inline_keyboard"] for b in row]
        return out


class World:
    """Fake server: two TempNumbers instances (the operator's own + a client's), one platform client, one other project."""

    def __init__(self):
        self.root = Path(tempfile.mkdtemp())
        ops = TMP / "ops"
        ops.mkdir(parents=True, exist_ok=True)
        shutil.rmtree(ops / "billing", ignore_errors=True)
        tenant = self.root / "tenants" / "mediatel"
        tenant.mkdir(parents=True)
        (tenant / "tenant.env").write_text(f"BOT_TOKEN={TOKEN_P}\nOWNER_TELEGRAM_ID=555\nBRAND_NAME=Mediatel\n")
        self.insts = []
        for name, project, token, compose, profile in (("tempnumbers", "tempnumbers", TOKEN_A, "docker-compose.yml", "bot"),
                                                       ("davidmikee", "tn-davidmikee", TOKEN_B, "compose.yml", None)):
            d = self.root / project
            (d / "backups").mkdir(parents=True)
            (d / ".env").write_text(f"TELEGRAM_BOT_TOKEN={token}\nTEMP_NUMBERS_AGENT_USERNAME={name}-agent\n"
                                    "TEMP_NUMBERS_AGENT_PASSWORD=old-pass\n" + ("OWNER_TELEGRAM_ID=1\n" if name == "tempnumbers" else ""))
            (d / compose).write_text("services: {}\n")
            (d / "backups" / "db-2026-10-29.dump").write_bytes(b"PGDMP-" + name.encode())
            inst = {"name": name, "label": f"@{name}_bot ({name})", "project": project, "dir": str(d),
                    "backups": str(d / "backups"), "compose": compose}
            if profile:
                inst["profile"] = profile
            self.insts.append(inst)
        (ops / "instances.json").write_text(json.dumps(self.insts))
        self.state = {p: {"bot": "running|Up 2 hours (healthy)", "postgres": "running|Up (healthy)", "redis": "running|Up (healthy)"}
                      for p in ("tempnumbers", "tn-davidmikee")}
        self.health = {p: {"ok": True, "botEnabled": True, "panel": {"ok": True}} for p in ("tempnumbers", "tn-davidmikee")}
        self.commands = []
        self.bot_info_result = True  # True: every known token works
        self.tg = FakeTg()
        self.client_msgs = []  # (token, chat_id, text) sent as a client's own bot
        self.now = datetime(2026, 10, 29, 10, 0, tzinfo=timezone.utc)
        self.ctl = control.Controller(self.tg, {1}, root=self.root, runner=self.run, bot_info=self.bot_info,
                                      client_bot=self.client_bot, clock=lambda: self.now)

    def bot_info(self, token):
        if self.bot_info_result is True:
            return {"username": NAMES.get(token, "x")}
        return self.bot_info_result

    def client_bot(self, token):
        world = self

        class Bot:
            def call(self, method, **params):
                world.client_msgs.append((token, params.get("chat_id"), params.get("text", "")))
                return {"message_id": 1}
        return Bot()

    def run(self, args, timeout=300):
        self.commands.append(args)
        if args[:3] == ["docker", "ps", "-a"]:
            lines = ["choicesms-bot-1\trunning\tUp 3 days (healthy)\tchoicesms",
                     "bots-db\trunning\tUp 3 days (healthy)\tbotplatform",
                     "bot-mediatel\trunning\tUp 3 days (healthy)\tbotplatform"]
            for p, svcs in self.state.items():
                for svc, st in svcs.items():
                    if st:
                        state, status = st.split("|")
                        lines.append(f"{p}-{svc}-1\t{state}\t{status}\t{p}")
            return 0, "\n".join(lines)
        if args[:2] == ["docker", "exec"] and "wget" in args:
            project = args[2].removesuffix("-bot-1")
            h = self.health.get(project)
            return (0, json.dumps(h)) if h else (1, "no")
        if args[:2] == ["docker", "exec"] and "psql" in args and args[2] == "tn-davidmikee-postgres-1":
            return 0, f"{CLIENT}\n"
        if args[:2] == ["docker", "exec"] and "prodCheck.js" in args[-1]:
            return 0, f"✅ [Database] reachable ({args[2]})\n✅ 0 failure(s), 0 warning(s)"
        if args[:2] == ["docker", "compose"]:
            return 0, "recreated"
        if args[:2] == ["docker", "restart"]:
            return 0, "restarted"
        return 0, ""

    def env(self, i):
        return plugin.read_env(Path(self.insts[i]["dir"]) / ".env")


class Status(unittest.TestCase):
    def test_tempnumbers_section_replaces_generic_lines(self):
        w = World()
        text = w.ctl.status_text()
        self.assertIn("<b>TempNumbers bots</b>", text)
        self.assertIn("✅ <b>@tempnumbers_bot (tempnumbers)</b>: bot working, ON, panel login ok", text)
        self.assertNotIn("✅ tempnumbers: working", text)
        self.assertIn("✅ choicesms: working", text)  # other projects untouched

    def test_problems_show_in_status(self):
        w = World()
        w.state["tn-davidmikee"]["bot"] = "exited|Exited (1)"
        w.health["tempnumbers"]["panel"] = {"ok": False}
        w.health["tempnumbers"]["botEnabled"] = False
        text = w.ctl.status_text()
        self.assertIn("❌ <b>@davidmikee_bot (davidmikee)</b>: bot stopped", text)
        self.assertIn("turned OFF", text)
        self.assertIn("panel login FAILING", text)


class CheckAndFix(unittest.TestCase):
    def test_everything_working(self):
        w = World()
        text, buttons = w.ctl.check_message()
        self.assertIn("Everything is working", text)

    def test_panel_login_failure_offers_new_password(self):
        w = World()
        w.health["tn-davidmikee"]["panel"] = {"ok": False, "failingSince": "2026-10-29T21:00:00Z"}
        text, buttons = w.ctl.check_message()
        self.assertIn("can't log in to tempnumbers.net (login davidmikee-agent) since 2026-10-29 21:00 UTC", text)
        datas = [d for row in buttons for _, d in row]
        self.assertIn("pk:tn~davidmikee.TP", datas)
        self.assertIn("rx:p.tn-davidmikee", datas)

    def test_down_bot_offers_restart_and_replaces_generic_problem(self):
        w = World()
        w.state["tempnumbers"]["postgres"] = "exited|Exited (0)"
        text, buttons = w.ctl.check_message()
        self.assertIn("@tempnumbers_bot (tempnumbers)</b> is not working (database stopped)", text)
        self.assertNotIn("<b>tempnumbers</b> is not working", text)
        self.assertIn(("🔄 Restart @tempnumbers_bot", "rx:p.tempnumbers"), [b for row in buttons for b in row])

    def test_revoked_token_offers_new_token(self):
        w = World()
        w.bot_info_result = False
        text, buttons = w.ctl.check_message()
        self.assertIn("no longer works", text)
        self.assertIn("pk:tn~tempnumbers.TT", [d for row in buttons for _, d in row])

    def test_bot_turned_off_is_only_a_note(self):
        w = World()
        w.health["tempnumbers"]["botEnabled"] = False
        text, _ = w.ctl.check_message()
        self.assertIn("Everything is working", text)
        self.assertIn("turned OFF in its own admin panel", text)


class Buttons(unittest.TestCase):
    def test_restart_list_uses_readable_names_and_restarts_the_project(self):
        w = World()
        self.assertEqual(w.ctl.restart_targets()["p.tempnumbers"], "@tempnumbers_bot (tempnumbers) (TempNumbers)")
        w.ctl.do_rx(1, "p.tn-davidmikee")
        self.assertIn(["docker", "restart", "tn-davidmikee-bot-1", "tn-davidmikee-postgres-1", "tn-davidmikee-redis-1"],
                      w.commands)

    def test_full_test_lists_and_runs_ours(self):
        w = World()
        w.ctl.do_ts(1, "")
        self.assertIn("tx:tn~tempnumbers", [b["callback_data"] for b in w.tg.buttons()])
        w.ctl.do_tx(1, "tn~davidmikee")
        self.assertIn(["docker", "exec", "tn-davidmikee-bot-1", "node", "dist/cli/prodCheck.js"], w.commands)
        self.assertTrue(any("All checks passed" in t for t in w.tg.texts()))

    def test_full_test_all_includes_ours_and_platform(self):
        w = World()
        w.ctl.do_tx(1, "all")
        self.assertTrue(any(c[-2:] == ["selftest", "all"] for c in w.commands))
        self.assertEqual(sum("prodCheck.js" in c[-1] for c in w.commands), 2)

    def test_backup_sends_our_dumps(self):
        w = World()
        plugin.dump_db = lambda inst, target: target.write_bytes(b"FRESH-" + inst["name"].encode())
        w.ctl.do_bk(1, "")
        names = [d[0] for d in w.tg.docs]
        self.assertTrue(any(n.startswith("tempnumbers-db-") for n in names))
        self.assertTrue(any(n.startswith("davidmikee-db-") for n in names))
        self.assertTrue(any("TempNumbers backups done" in t for t in w.tg.texts()))

    def test_password_flow_updates_env_restarts_and_checks_panel(self):
        w = World()
        w.ctl.do_pw(1, "")
        self.assertIn("pt:tn~davidmikee", [b["callback_data"] for b in w.tg.buttons()])
        w.ctl.do_pt(1, "tn~davidmikee")
        w.ctl.do_pk(1, "tn~davidmikee.TP")
        w.ctl.on_message({"chat": {"id": 1, "type": "private"}, "from": {"id": 1}, "message_id": 55, "text": "n3w-p@ss"})
        self.assertEqual(w.env(1)["TEMP_NUMBERS_AGENT_PASSWORD"], "n3w-p@ss")
        self.assertTrue((Path(w.insts[1]["dir"]) / ".env.bak").read_text().count("old-pass") == 1)
        self.assertIn(("deleteMessage", {"chat_id": 1, "message_id": 55}), w.tg.calls)
        self.assertTrue(any(c[:2] == ["docker", "compose"] and c[-4:] == ["up", "-d", "--force-recreate", "bot"]
                            and "--profile" not in c for c in w.commands))
        self.assertTrue(any("The panel login works" in t for t in w.tg.texts()))
        self.assertFalse(any("n3w-p@ss" in t for t in w.tg.texts()))  # never echoed

    def test_main_bot_restart_uses_its_profile(self):
        w = World()
        w.ctl.do_pk(1, "tn~tempnumbers.TP")
        w.ctl.on_message({"chat": {"id": 1, "type": "private"}, "from": {"id": 1}, "message_id": 56, "text": "abc"})
        self.assertTrue(any(c[:2] == ["docker", "compose"] and "--profile" in c for c in w.commands))

    def test_bad_token_is_rejected_without_changes(self):
        w = World()
        w.bot_info_result = False
        w.ctl.do_pk(1, "tn~tempnumbers.TT")
        w.ctl.on_message({"chat": {"id": 1, "type": "private"}, "from": {"id": 1}, "message_id": 57, "text": "3333333333:" + "C" * 35})
        self.assertEqual(w.env(0)["TELEGRAM_BOT_TOKEN"], TOKEN_A)
        self.assertTrue(any("does not accept that token" in t for t in w.tg.texts()))
        w.bot_info_result = {"username": "x"}
        w.ctl.do_pk(1, "tn~tempnumbers.TT")
        w.ctl.on_message({"chat": {"id": 1, "type": "private"}, "from": {"id": 1}, "message_id": 58, "text": TOKEN_B})
        self.assertEqual(w.env(0)["TELEGRAM_BOT_TOKEN"], TOKEN_A)  # another bot's token is refused

    def test_recovery_kit_includes_our_files(self):
        w = World()
        kit = w.ctl.build_kit()
        with tarfile.open(fileobj=io.BytesIO(kit), mode="r:gz") as tar:
            names = tar.getnames()
        for expected in ("README.txt", "tempnumbers/instances.json", "tempnumbers/tempnumbers/.env",
                         "tempnumbers/davidmikee/compose.yml", "tempnumbers/davidmikee/db.dump"):
            self.assertIn(expected, names)

    def test_help_topic(self):
        w = World()
        w.ctl.do_hp(1, "")
        self.assertIn("hv:tn", [b["callback_data"] for b in w.tg.buttons()])


class Subscriptions(unittest.TestCase):
    """The client's TempNumbers bot in 💳 Subscriptions, handled by the control bot's own subscription code."""

    def msg(self, w, text, mid=60):
        w.ctl.on_message({"chat": {"id": 1, "type": "private"}, "from": {"id": 1}, "message_id": mid, "text": text})

    def pay(self, w, amount="5000"):
        w.ctl.do_sp(1, "davidmikee.num")
        self.msg(w, amount)
        w.ctl.do_sy(1, "davidmikee.num")

    def billing(self):
        return json.loads((TMP / "ops" / "billing" / "davidmikee.json").read_text())

    def test_list_shows_the_client_bot_and_not_the_owners_own(self):
        w = World()
        w.ctl.do_sb(1, "")
        text = w.tg.texts()[-1]
        self.assertIn("<b>@tempnumberadderbot</b> (number bot): no subscription", text)
        self.assertIn("<b>@mediatelnew_bot</b> (number bot)", text)  # platform clients unchanged
        self.assertIn("Your own bots (never billed): @temppnumbers_bot", text)
        datas = [b["callback_data"] for b in w.tg.buttons()]
        self.assertIn("sv:davidmikee", datas)
        self.assertNotIn("sv:tempnumbers", datas)

    def test_own_bot_cannot_be_billed(self):
        w = World()
        w.ctl.do_sp(1, "tempnumbers.num")
        self.assertNotIn(("AMOUNT", "tempnumbers.num"), [v[:2] for v in w.ctl.pending.values()])

    def test_payment_sends_receipt_privately_to_the_client_owner_from_their_bot(self):
        w = World()
        w.ctl.do_sv(1, "davidmikee")
        self.assertIn(f"<code>{CLIENT}</code>", w.tg.texts()[-1])
        self.pay(w)
        token, chat, receipt = w.client_msgs[-1]
        self.assertEqual((token, chat), (TOKEN_B, CLIENT))
        for part in ("PAYMENT RECEIPT", "DAVIDMIKEE-0001", "@tempnumberadderbot", "₦5,000", "29 Oct 2026",
                     "Valid until: <b>29 Nov 2026</b>"):
            self.assertIn(part, receipt)
        self.assertEqual(len(w.client_msgs), 1)  # only the owner, nobody else
        self.assertIn(receipt, w.tg.texts())  # the operator's copy
        sub = self.billing()["num"]
        self.assertEqual((sub["paid_until"], sub["price"]), ("2026-11-29", "₦5,000"))
        self.assertFalse((w.root / "tenants" / "davidmikee").exists())
        w.ctl.do_sb(1, "")
        self.assertIn("paid until 29 Nov 2026", w.tg.texts()[-1])
        self.assertIn("💳 ✅ paid until 29 Nov 2026", w.ctl.status_text())

    def test_early_renewal_extends_from_the_end_date_and_numbers_receipts(self):
        w = World()
        self.pay(w)
        w.ctl.do_sa(1, "davidmikee.num")  # "Same as last time"
        w.ctl.do_sy(1, "davidmikee.num")
        self.assertIn("DAVIDMIKEE-0002", w.client_msgs[-1][2])
        self.assertEqual(self.billing()["num"]["paid_until"], "2026-12-29")

    def test_reminders_twice_a_day_from_three_days_before(self):
        w = World()
        self.pay(w)
        sent = lambda: [t for tok, c, t in w.client_msgs if "Subscription reminder" in t or "Subscription expired" in t]
        w.now = datetime(2026, 11, 25, 8, 5, tzinfo=timezone.utc)  # 4 days left: nothing
        w.ctl.billing_tick()
        self.assertEqual(sent(), [])
        w.now = datetime(2026, 11, 26, 8, 5, tzinfo=timezone.utc)  # 3 days left, 09:05 in Nigeria
        w.ctl.billing_tick()
        w.ctl.billing_tick()
        self.assertEqual(len(sent()), 1)
        self.assertIn("in <b>3 days</b>", sent()[0])
        self.assertEqual(w.client_msgs[-1][:2], (TOKEN_B, CLIENT))
        w.now = datetime(2026, 11, 26, 17, 5, tzinfo=timezone.utc)  # 18:05 in Nigeria
        w.ctl.billing_tick()
        self.assertEqual(len(sent()), 2)
        w.now = datetime(2026, 11, 30, 8, 5, tzinfo=timezone.utc)  # expired yesterday
        w.ctl.billing_tick()
        self.assertIn("expired", sent()[-1].lower())
        self.assertIn("sx:davidmikee.num", [b["callback_data"] for b in w.tg.buttons()])  # operator: turn it off?

    def test_turn_off_and_on(self):
        w = World()
        w.ctl.do_sx(1, "davidmikee.num")
        w.ctl.do_sxx(1, "davidmikee.num")
        stop = [c for c in w.commands if c[:2] == ["docker", "compose"] and c[-2:] == ["stop", "bot"]]
        self.assertTrue(stop and "tn-davidmikee" in stop[0][3])
        self.assertTrue(plugin.is_off(w.insts[1]))
        self.assertIn("is paused", w.client_msgs[-1][2])
        self.assertEqual(w.client_msgs[-1][1], CLIENT)
        w.state["tn-davidmikee"]["bot"] = "exited|Exited (0)"
        self.assertIn("⏸ <b>@davidmikee_bot (davidmikee)</b>: turned off", w.ctl.status_text())
        self.assertNotIn("davidmikee", w.ctl.check_message()[0])  # not a problem
        self.assertNotIn("p.tn-davidmikee", w.ctl.restart_targets())  # a restart would bypass it
        w.ctl.do_sr(1, "davidmikee.num")
        self.assertTrue(any(c[:2] == ["docker", "compose"] and c[-3:] == ["up", "-d", "bot"] for c in w.commands))
        self.assertFalse(plugin.is_off(w.insts[1]))
        self.assertIn("back on", w.client_msgs[-1][2])

    def test_paying_turns_a_turned_off_bot_back_on(self):
        w = World()
        w.ctl.do_sxx(1, "davidmikee.num")
        self.pay(w)
        self.assertFalse(plugin.is_off(w.insts[1]))
        self.assertIn("running again", w.client_msgs[-1][2])

    def test_password_change_on_a_turned_off_bot_does_not_start_it(self):
        w = World()
        w.ctl.do_sxx(1, "davidmikee.num")
        n = len(w.commands)
        w.ctl.do_pk(1, "tn~davidmikee.TP")
        self.msg(w, "new-pass", 61)
        self.assertEqual(w.env(1)["TEMP_NUMBERS_AGENT_PASSWORD"], "new-pass")
        self.assertFalse(any(c[:2] == ["docker", "compose"] for c in w.commands[n:]))

    def test_platform_clients_still_use_their_own_files_and_botctl(self):
        w = World()
        w.ctl.do_sp(1, "mediatel.num")
        self.msg(w, "3000")
        w.ctl.do_sy(1, "mediatel.num")
        self.assertTrue((w.root / "tenants" / "mediatel" / "billing.json").is_file())
        self.assertFalse((TMP / "ops" / "billing" / "mediatel.json").exists())
        w.ctl.do_sxx(1, "mediatel.num")
        self.assertIn([w.ctl.botctl, "suspend", "mediatel"], w.commands)

    def test_other_screens_never_list_the_client_bot_as_a_platform_bot(self):
        w = World()
        self.assertNotIn("davidmikee", w.ctl.tenants())
        w.ctl.do_ts(1, "")
        rows = [b["callback_data"] for b in w.tg.buttons()]
        self.assertEqual(rows, ["tx:mediatel", "tx:tn~tempnumbers", "tx:tn~davidmikee", "tx:all", "menu"])

    def test_recovery_kit_has_the_payments(self):
        w = World()
        self.pay(w)
        with tarfile.open(fileobj=io.BytesIO(w.ctl.build_kit()), mode="r:gz") as tar:
            self.assertIn("tempnumbers/billing/davidmikee.json", tar.getnames())


class Launcher(unittest.TestCase):
    """control_launcher.py: starts control.py's main() with the add-on, and without it if the add-on breaks."""

    def launch(self, control_src: str) -> int:
        d = Path(tempfile.mkdtemp())
        (d / "control.py").write_text(control_src)
        spec_l = importlib.util.spec_from_file_location("control_launcher", HERE / "control_launcher.py")
        launcher = importlib.util.module_from_spec(spec_l)
        spec_l.loader.exec_module(launcher)
        launcher.CONTROL = str(d / "control.py")
        saved = sys.modules.get("control")
        try:
            return launcher.main()
        finally:
            sys.modules["control"] = saved

    def test_add_on_failure_still_starts_the_control_bot(self):
        # no Controller class: install() fails, main() must still run
        self.assertEqual(self.launch("def main():\n    return 7\nif __name__ == '__main__':\n    raise SystemExit(9)\n"), 7)

    def test_add_on_is_installed_before_main(self):
        rc = self.launch(VENDOR_LIKE)
        self.assertEqual(rc, 1)

    def test_unloadable_module_falls_back_to_running_the_file(self):
        with self.assertRaises(SystemExit) as cm:  # no main(): run it as a script, like before the add-on
            self.launch("if __name__ == '__main__':\n    raise SystemExit(5)\n")
        self.assertEqual(cm.exception.code, 5)


# A control.py whose main() reports whether the add-on was installed (1) or not (0).
VENDOR_LIKE = (HERE / "_vendor" / "control.py").read_text(encoding="utf-8").replace(
    "\ndef main() -> int:\n", "\ndef main() -> int:\n    return 1 if getattr(Controller, '_tn_installed', False) else 0\n\n\ndef _unused() -> int:\n", 1)


class Safety(unittest.TestCase):
    def test_missing_config_falls_back_to_the_original(self):
        w = World()
        cfg = TMP / "ops" / "instances.json"
        saved = cfg.read_text()
        cfg.unlink()
        try:
            text = w.ctl.status_text()
            self.assertIn("✅ tempnumbers: working", text)  # original output, no crash
            w.ctl.do_pw(1, "")  # falls back to the original screen
        finally:
            cfg.write_text(saved)

    def test_install_is_idempotent(self):
        before = control.Controller.status_text
        plugin.install(control)
        self.assertIs(control.Controller.status_text, before)


if __name__ == "__main__":
    unittest.main()
