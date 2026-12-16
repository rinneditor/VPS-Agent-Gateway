"""Local bootstrap regression tests. No network, package manager or privilege changes."""
import base64
import gzip
import hashlib
import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import sys
import unittest
from unittest.mock import patch, Mock

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("init", ROOT / "desktop/electron/initialize.py")
init = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, fcntl=Mock(), pwd=Mock()):
    spec.loader.exec_module(init)

BLANK = dict(gateway="missing", desktop="missing", account="missing",
             sudo=True, supported=True, swap=True, disk=6000)


def payload(bad=False):
    content = {}
    for name in ("scripts/install.sh", "dist/vag.mjs"):
        data = (ROOT / name).read_bytes().replace(b"\r\n", b"\n")
        digest = "bad" if bad else hashlib.sha256(data).hexdigest()
        content[name] = [base64.b64encode(gzip.compress(data)).decode(), digest]
    return base64.b64encode(json.dumps(content).encode()).decode()


class TestInitialize(unittest.TestCase):
    def test_install_gateway_with_real_files(self):
        staged = []
        def fake_install(command, path):
            self.assertEqual(command, "/bin/bash")
            folder = Path(path).parents[1]
            staged.append(folder)
            for name in ("scripts/install.sh", "dist/vag.mjs"):
                self.assertEqual((folder / name).read_bytes(), (ROOT / name).read_bytes().replace(b"\r\n", b"\n"))
            return True
        with patch.object(init, "PAYLOAD", payload()), patch.object(init, "install", fake_install), \
                patch.object(init, "gateway_state", return_value="ready"):
            self.assertEqual(init.apply("gateway", BLANK), "OK")
        self.assertFalse(staged[0].exists())

    def test_tamper_and_stale_state(self):
        with patch.object(init, "PAYLOAD", payload(True)), patch.object(init, "install") as install:
            with self.assertRaises(ValueError):
                init.apply("gateway", BLANK)
            for key, value, code in (("sudo", False, "DEPLOY_PLATFORM"), ("gateway", "ready", "OK"),
                                     ("disk", 100, "DEPLOY_DISK"), ("gateway", "blocked", "DEPLOY_CONFLICT")):
                self.assertEqual(init.apply("gateway", dict(BLANK, **{key: value})), code)
            with patch.object(init.os.path, "lexists", return_value=True):
                self.assertEqual(init.apply("gateway", dict(BLANK, swap=False)), "DEPLOY_SWAP")
            install.assert_not_called()

    def test_desktop_and_account_only_after_gateway(self):
        with patch.object(init, "install", return_value=True) as install, \
                patch.object(init, "desktop_state", return_value="ready"), \
                patch.object(init, "account", return_value=True) as account:
            self.assertEqual(init.apply("desktop", BLANK), "DEPLOY_CONFLICT")
            install.assert_not_called()
            state = dict(BLANK, gateway="ready")
            self.assertEqual(init.apply("desktop", state), "OK")
            install.assert_called_once_with("/usr/bin/node", str(init.CLI), "desktop", "setup", "--non-interactive")
            self.assertEqual(init.apply("account", state), "DEPLOY_CONFLICT")
            account.assert_not_called()
            self.assertEqual(init.apply("account", dict(state, desktop="ready")), "OK")
            account.assert_called_once_with("ensure")

    def test_ambiguous_gateway_and_port_conflict_are_not_missing(self):
        with TemporaryDirectory() as d, patch.object(init, "HOME", Path(d)), \
                patch.object(init, "UNIT", Path(d) / "vag.service"), patch.object(init, "VAG", Path(d) / ".vag"), \
                patch.object(init, "unit", return_value="not-found") as unit, \
                patch.object(init, "available", return_value=True) as free:
            self.assertEqual(init.gateway_state(), "missing")
            free.return_value = False
            self.assertEqual(init.gateway_state(), "blocked")
            free.return_value = True
            unit.return_value = "unknown"
            self.assertEqual(init.gateway_state(), "blocked")
            unit.return_value = "not-found"
            init.VAG.mkdir()
            self.assertEqual(init.gateway_state(), "blocked")


if __name__ == "__main__":
    unittest.main()
