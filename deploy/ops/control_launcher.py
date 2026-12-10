#!/usr/bin/env python3
"""Starts the server control bot (@Uptimechecksbot, /opt/botplatform/bin/control.py) with the TempNumbers add-on.

systemd runs this file instead of control.py (drop-in /etc/systemd/system/botplatform-control.service.d/
tempnumbers.conf), so updates of control.py never remove the add-on. control.py itself is not changed.
If anything about the add-on fails, the control bot starts exactly as without it.
"""

from __future__ import annotations

import importlib.util
import logging
import os
import runpy
import sys

CONTROL = os.environ.get("TN_CONTROL_FILE", "/opt/botplatform/bin/control.py")
OPS = os.environ.get("TN_OPS_DIR", "/opt/tempnumbers-ops")


def load_control():
    spec = importlib.util.spec_from_file_location("control", CONTROL)
    module = importlib.util.module_from_spec(spec)
    sys.modules["control"] = module
    spec.loader.exec_module(module)  # runs control.py as a module: its `if __name__ == "__main__"` does not start it
    return module


def main() -> int:
    try:
        control = load_control()
        entry = control.main
    except Exception:
        logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
        logging.exception("TempNumbers launcher: could not load %s as a module; starting it directly", CONTROL)
        sys.modules.pop("control", None)
        runpy.run_path(CONTROL, run_name="__main__")
        return 0
    try:
        sys.path.insert(0, OPS)
        import tn_control_plugin

        tn_control_plugin.install(control)
        print("TempNumbers add-on loaded", file=sys.stderr, flush=True)
    except Exception as exc:  # the control bot must keep working even if the add-on breaks
        logging.getLogger("control").warning("TempNumbers add-on not loaded: %s", exc)
    return entry()


if __name__ == "__main__":
    raise SystemExit(main())
