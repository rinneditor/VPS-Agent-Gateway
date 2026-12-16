"""Exercise the shipped installer in a private filesystem with fake system services."""
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

DESKTOP = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("reader", DESKTOP / "electron/vpb-profile.py")
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)
SOURCE = (DESKTOP / "vendor/vpb/vps-proxy.py").read_bytes().replace(b"\r\n", b"\n")


def payload(source=SOURCE):
    fields = dict(name="demo", address="8.8.8.8", port=8443,
                  source=base64.b64encode(source).decode())
    return base64.b64encode(json.dumps(fields).encode())


class TestVPB(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name)
        root = self.base / "config"
        self.paths = dict(ROOT=root, STATE=root / "deployment.json", CONFIG=root / "config.json",
                          BINARY=self.base / "core", MANAGER=self.base / "manager",
                          UNIT=self.base / "vps-proxy.service", LOCK=str(self.base / "lock"))
        self.active = False
        self.fail = False
        self.busy = False
        self.occupied = False
        self.installs = 0
        self.staged = []
        self.orig_run = runpy.run_path
        def lock(*args):
            if self.busy:
                raise BlockingIOError
        fake = SimpleNamespace(LOCK_EX=1, LOCK_NB=2, flock=lock)
        for context in [
            patch.multiple(reader, **self.paths), patch.object(reader, "unit", self.unit),
            patch.dict(sys.modules, fcntl=fake), patch.object(reader.platform, "machine", return_value="x86_64"),
            patch.object(reader.shutil, "which", return_value="exists"),
            patch.object(os, "O_NOFOLLOW", getattr(os, "O_NOFOLLOW", 0), create=True),
            patch.object(os, "O_NONBLOCK", getattr(os, "O_NONBLOCK", 0), create=True),
            patch.object(os, "fchmod", lambda *_: None, create=True),
            patch.object(reader.runpy, "run_path", self.bundle),
        ]:
            context.start()
            self.addCleanup(context.stop)
        real_stat = os.fstat
        def owned(fd):
            return SimpleNamespace(st_uid=0, st_mode=real_stat(fd).st_mode, st_nlink=1)
        # Simulate a root-owned lock even when the tests run unprivileged.
        orig_fdopen = os.fdopen
        lock_fds = set()
        def track(fd, *args, **kwargs):
            lock_fds.add(fd)
            return orig_fdopen(fd, *args, **kwargs)
        for context in [patch.object(os, "fdopen", track),
                        patch.object(os, "fstat", lambda fd: owned(fd) if fd in lock_fds else real_stat(fd))]:
            context.start()
            self.addCleanup(context.stop)

    def unit(self, key):
        if key == "LoadState":
            return "loaded" if reader.UNIT.exists() else "not-found"
        return "active" if self.active else "inactive"

    def bundle(self, path):
        self.installs += 1
        self.staged.append(Path(path))
        module = self.orig_run(path)
        env = module["install"].__globals__
        env.update({k:v for k,v in self.paths.items() if k in env})
        env["CONF_DIR"] = reader.ROOT
        def binary(work):
            target = work / "sing-box"
            target.write_bytes(b"test")
            return target
        def activate(state):
            if self.fail:
                raise env["BundleError"]("secret diagnostic")
            self.active = True
        def config(name, address, port, work):
            return {"inbounds": [env["inbound"](kind, port, "fake", env["tls_config"]("cert", "secret-key"))
                                 for kind in ("anytls", "hysteria2")]}
        env.update(download_binary=binary, run=lambda *args, **kwargs: None, activate=activate,
                   fresh_config=config, listeners=lambda port: ["tcp"] if self.occupied else [])
        return module

    def test_upgrade_preserves_config_and_restores_old_files_on_failure(self):
        self.assertEqual(reader.deploy(payload()), "VPB_INSTALLED")
        before = [p.read_bytes() for p in (reader.CONFIG, reader.STATE, reader.UNIT)]
        old = reader.installed()
        self.assertEqual(old["version"], "builtin")
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "vps-proxy.py"
            path.write_bytes(SOURCE + b"\n# VAG-VPB-1 v1.0.0\n")
            module = self.bundle(str(path))
            binary = path.parent / "new-core"
            binary.write_bytes(b"new")
            attempts = []
            def verify(*args):
                attempts.append(reader.BINARY.read_bytes())
                if len(attempts) == 1:
                    raise RuntimeError()
            module.update(download_binary=lambda work: binary, run=lambda *args: None, verify_listeners=verify)
            with patch.object(reader, "unit", return_value=""):
                with self.assertRaisesRegex(reader.Stop, "VPB_ROLLED_BACK"):
                    reader.upgrade(module, path, old["digest"], "v1.0.0")
                self.assertEqual(attempts, [b"new", b"test"])
                self.assertEqual(reader.installed(), old)
                self.assertEqual(reader.upgrade(module, path, old["digest"], "v1.0.0"), "VPB_UPGRADED")
                self.assertEqual(reader.installed()["version"], "v1.0.0")
                self.assertEqual(reader.BINARY.read_bytes(), b"new")
                with self.assertRaisesRegex(reader.Stop, "VPB_CHANGED"):
                    reader.upgrade(module, path, old["digest"], "v1.0.0")
            self.assertEqual(before, [p.read_bytes() for p in (reader.CONFIG, reader.STATE, reader.UNIT)])

    def test_fresh_install_and_concurrent_import(self):
        self.assertFalse(reader.present())
        self.assertEqual(reader.deploy(payload()), "VPB_INSTALLED")
        self.assertTrue(reader.present())
        self.assertEqual(reader.MANAGER.read_bytes(), SOURCE)
        self.assertFalse(self.staged[0].exists())
        raw = reader.profile(2222)
        self.assertNotIn("secret-key", raw)
        self.assertEqual(json.loads(raw)["port"], 8443)
        self.assertEqual(reader.deploy(payload()), "VPB_EXISTS")
        self.assertEqual(self.installs, 1)
        self.active = False
        with self.assertRaisesRegex(reader.Stop, "VPB_STOPPED"):
            reader.deploy(payload())
        self.assertEqual(self.installs, 1)

    def test_corrupt_source_partial_install_and_lock(self):
        self.assertEqual(hashlib.sha256(SOURCE).hexdigest(), reader.DIGEST)
        with self.assertRaisesRegex(reader.Stop, "VPB_DIGEST"):
            reader.deploy(payload(b"tampered"))
        self.busy = True
        with self.assertRaisesRegex(reader.Stop, "VPB_BUSY"):
            reader.deploy(payload())
        self.busy = False
        reader.MANAGER.write_text("keep")
        with self.assertRaisesRegex(reader.Stop, "VPB_PARTIAL"):
            reader.deploy(payload())
        self.assertEqual(reader.MANAGER.read_text(), "keep")
        self.assertEqual(self.installs, 0)

    def test_port_conflict_and_rollback(self):
        self.occupied = True
        with self.assertRaisesRegex(reader.Stop, "VPB_PORT"):
            reader.deploy(payload())
        self.assertFalse(reader.present())
        self.occupied = False
        self.fail = True
        with self.assertRaisesRegex(reader.Stop, "^VPB_INSTALL$"):
            reader.deploy(payload())
        self.assertFalse(reader.present())
        self.assertTrue(all(not p.exists() for p in self.staged))
        self.fail = False
        self.assertEqual(reader.deploy(payload()), "VPB_INSTALLED")


if __name__ == "__main__":
    unittest.main()
