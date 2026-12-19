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
    def test_upgrade_preserves_backup_and_rolls_back(self):
        for success in (True, False):
            with TemporaryDirectory() as folder:
                cli = Path(folder) / "vag.mjs"
                cli.write_bytes(b"original")
                with patch.object(init, "CLI", cli), patch.object(init, "PAYLOAD", payload()), \
                        patch.object(init, "gateway_state", return_value="ready"), \
                        patch.object(init, "gateway_version", return_value="0.1.0"), \
                        patch.object(init, "idle_gateway", return_value=True), \
                        patch.object(init, "run", return_value=Mock(returncode=0)), \
                        patch.object(init, "restart_and_verify", side_effect=[success, True]):
                    result = init.upgrade_gateway("0.1.0", "1.0.0")
                    self.assertEqual(result, "OK" if success else "GATEWAY_RESTORED")
                    self.assertEqual((cli.parent / "vag.mjs.previous").read_bytes(), b"original")
                    expected = (ROOT / "dist/vag.mjs").read_bytes().replace(b"\r\n", b"\n")
                    self.assertEqual(cli.read_bytes(), expected if success else b"original")

    def test_upgrade_blocks_busy_stale_and_downgrade(self):
        with patch.object(init, "gateway_state", return_value="ready"), \
                patch.object(init, "gateway_version", return_value="1.0.0"), \
                patch.object(init, "idle_gateway", return_value=False), patch.object(init, "stage") as stage:
            self.assertEqual(init.upgrade_gateway("1.0.0", "1.1.0"), "GATEWAY_BUSY")
            self.assertEqual(init.upgrade_gateway("0.1.0", "1.1.0"), "DEPLOY_CONFLICT")
            self.assertEqual(init.upgrade_gateway("1.0.0", "0.1.0"), "DEPLOY_CONFLICT")
            stage.assert_not_called()

    def test_desktop_packages_use_installed_candidates_only(self):
        policy = b"xrdp:\n  Installed: 1.0\n  Candidate: 1.1\nthunar:\n  Installed: (none)\n  Candidate: 1.0\n"
        with patch.object(init, "run", return_value=Mock(returncode=0, stdout=policy)):
            self.assertEqual(init.desktop_versions(), {"xrdp": ["1.0", "1.1"]})

    def test_desktop_independent_updates(self):
        pkgs = {"xrdp": ["1", "2"], "xfce4-session": ["1", "1"], "xorgxrdp": ["1", "1"]}
        with patch.object(init, "gateway_state", return_value="ready"), \
                patch.object(init, "desktop_state", return_value="missing") as state, \
                patch.object(init, "desktop_versions", return_value=pkgs) as versions, \
                patch.object(init, "run") as run, patch.object(init, "install", return_value=True) as install:
            self.assertEqual(init.desktop_update(), "DESKTOP_MISSING")
            versions.assert_not_called()
            state.return_value = "ready"
            digest = json.loads(init.desktop_update())["digest"]
            self.assertEqual(init.desktop_update("stale"), "DEPLOY_CONFLICT")
            run.return_value = Mock(returncode=0, stdout=b"connected")
            self.assertEqual(init.desktop_update(digest), "RDP_BUSY")
            ok = Mock(returncode=0, stdout=b"")
            run.side_effect = [ok, ok, Mock(returncode=0, stdout=b"Inst xrdp [1] (2)\nInst other [1] (2)")]
            self.assertEqual(init.desktop_update(digest), "DESKTOP_PLAN")
            install.assert_not_called()
            versions.side_effect = [pkgs, dict(pkgs, xrdp=["2", "2"])]
            run.side_effect = [ok, ok, Mock(returncode=0, stdout=b"Inst xrdp [1] (2)")]
            self.assertEqual(init.desktop_update(digest), "OK")
            self.assertIn("--only-upgrade", install.call_args.args)
            self.assertEqual(install.call_args.args[-1], "xrdp=2")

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
        with patch.object(init, "install_desktop", return_value="APT_OK") as install, \
                patch.object(init, "account", return_value=True) as account:
            self.assertEqual(init.apply("desktop", BLANK), "DEPLOY_CONFLICT")
            install.assert_not_called()
            state = dict(BLANK, gateway="ready")
            self.assertEqual(init.apply("desktop", state), "APT_OK")
            install.assert_called_once_with()
            self.assertEqual(init.apply("account", state), "DEPLOY_DESKTOP_DEPS")
            blocked = dict(state, desktop="blocked", desktopPackages="installed")
            self.assertEqual(init.apply("desktop", blocked), "DEPLOY_DESKTOP")
            self.assertEqual(init.apply("account", blocked), "DEPLOY_DESKTOP")
            install.assert_called_once_with()
            account.assert_not_called()
            self.assertEqual(init.apply("account", dict(state, desktop="ready")), "OK")
            account.assert_called_once_with("ensure")

    def test_missing_packages_and_running_service_are_independent(self):
        installed = set(init.DESKTOP_PACKAGES)
        self.assertTrue({"xrdp", "xorgxrdp", "xfce4-session", "dbus-x11", "xfwm4", "xauth"} <= installed)
        output = "".join(name + "\tinstalled\n" for name in installed).encode()
        with patch.object(init, "run", return_value=Mock(returncode=0, stdout=output)) as run:
            self.assertEqual(init.desktop_packages_installed(), installed)
            self.assertEqual(set(run.call_args.args[3:]), installed)
            run.return_value = Mock(returncode=1, stdout=b"xrdp\tinstalled\nxorgxrdp\tconfig-files\n")
            self.assertEqual(init.desktop_packages_installed(), {"xrdp"})
            run.return_value = Mock(returncode=2, stdout=b"")
            self.assertEqual(init.desktop_inspection("ready"), ("blocked", "unknown"))
        with patch.object(init, "desktop_packages_installed") as packages, \
                patch.object(init, "available", return_value=True) as available, \
                patch.object(init, "unit", return_value="not-found"), \
                patch.object(init.os.path, "lexists", return_value=False), patch.object(init, "run") as run:
            for pkg in installed:
                packages.return_value = installed - {pkg}
                self.assertEqual(init.desktop_inspection("ready"), ("missing", "missing"))
            run.assert_not_called()
            packages.return_value = set()
            available.return_value = False
            self.assertEqual(init.desktop_inspection("ready"), ("blocked", "conflict"))
            packages.return_value = installed
            status = dict(installed=True, ready=True, status="ready", protocol="rdp",
                          listenHost="127.0.0.1", port=3389, certificateFingerprint="ab" * 32)
            for broken in (dict(status="stopped"), dict(ready=False), dict(installed=False),
                           dict(listenHost="0.0.0.0"), dict(port=3390), dict(certificateFingerprint="unknown")):
                run.return_value = Mock(returncode=0, stdout=json.dumps(dict(status, **broken)).encode())
                self.assertEqual(init.desktop_inspection("ready"), ("blocked", "installed"))
            run.return_value = Mock(returncode=0, stdout=json.dumps(status).encode())
            evidence = {}
            self.assertEqual(init.desktop_inspection("ready", evidence), ("ready", "installed"))
            self.assertEqual(evidence, {"desktopFingerprint": status["certificateFingerprint"]})
            run.assert_called_with("/usr/bin/node", str(init.CLI), "desktop", "status", "--json")

    def test_install_requires_apt_evidence_and_fresh_status(self):
        start = b"Installing the XFCE and xrdp packages.\n"
        updated = start + b"VAG_DESKTOP_APT_UPDATED\n"
        complete = updated + b"VAG_DESKTOP_APT_INSTALLED\n"
        with patch.object(init.subprocess, "run") as run, patch.object(init, "desktop_inspection") as inspect:
            for stdout, code, state, expected in (
                (b"", 0, ("missing", "missing"), "DEPLOY_DESKTOP_NOT_RUN"),
                (updated, 0, ("ready", "installed"), "DEPLOY_DESKTOP_NOT_RUN"),
                (start, 1, ("missing", "missing"), "DESKTOP_APT"),
                (updated, 1, ("missing", "missing"), "DESKTOP_APT"),
                (complete, 0, ("missing", "missing"), "DEPLOY_DESKTOP_DEPS"),
                (complete, 0, ("blocked", "installed"), "DEPLOY_DESKTOP"),
                (complete, 0, ("blocked", "unknown"), "DEPLOY_CHECK"),
                (start, 0, ("ready", "installed"), "APT_LEGACY_OK"),
                (complete, 0, ("ready", "installed"), "APT_OK"),
            ):
                run.return_value = Mock(returncode=code, stdout=stdout)
                inspect.return_value = state
                self.assertEqual(init.install_desktop(), expected)
                self.assertEqual(run.call_args.args[0],
                                 ("/usr/bin/node", str(init.CLI), "desktop", "setup", "--non-interactive"))
                self.assertIs(run.call_args.kwargs["stderr"], init.subprocess.DEVNULL)
            inspect.assert_called_with("ready")

    def test_initializer_does_not_take_the_desktop_setup_home_lock(self):
        with patch.object(init.os, "open", return_value=10) as opened, patch.object(init.os, "close") as closed, \
                patch.object(init.os, "umask"), patch.dict(init.os.environ), \
                patch.object(init.os, "O_NOFOLLOW", 0, create=True), patch.object(init.os, "O_NONBLOCK", 0, create=True), \
                patch.object(init.os, "geteuid", return_value=1001, create=True), \
                patch.object(init.os, "fstat", return_value=Mock(st_mode=init.stat.S_IFREG, st_uid=1001, st_nlink=1)), \
                patch.object(init, "fcntl", LOCK_EX=2, LOCK_NB=4) as locks, \
                patch.object(init, "inspect", return_value=dict(BLANK, gateway="ready")), \
                patch.object(init, "install_desktop", return_value="APT_OK") as install:
            self.assertEqual(init.main("desktop"), "APT_OK")
            self.assertEqual(opened.call_args.args[0], init.HOME / ".vag-initialize.lock")
            closed.assert_called_once_with(10)
            locks.flock.side_effect = BlockingIOError()
            self.assertEqual(init.main("desktop"), "DEPLOY_BUSY")
            install.assert_called_once_with()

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
