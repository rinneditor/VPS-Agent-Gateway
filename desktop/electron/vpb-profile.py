"""Run via a host-key-checked SSH session. With no payload this is read-only."""
import ast
import base64
import contextlib
import hashlib
import io
import ipaddress
import json
import os
from pathlib import Path
import platform
import re
import runpy
import shutil
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace

ROOT = Path("/etc/vps-proxy")
STATE, CONFIG = ROOT / "deployment.json", ROOT / "config.json"
BINARY = Path("/usr/local/bin/sing-box-vps-proxy")
MANAGER = Path("/usr/local/sbin/vps-proxy")
UNIT = Path("/etc/systemd/system/vps-proxy.service")
LOCK = "/run/lock/vps-proxy.lock"
DIGEST = "b522876c93ca848a00b5aa541e41ce2da4b2dc79c4d988c2ee122e4173a0b3c7"


BASE = "b522876c93ca848a00b5aa541e41ce2da4b2dc79c4d988c2ee122e4173a0b3c7"


class Stop(Exception):
    pass


def unit(key):
    result = subprocess.run(["systemctl", "show", "-p", key, "--value", UNIT.name],
                            capture_output=True, text=True, timeout=8)
    value = result.stdout.strip()
    if result.returncode and not (key == "LoadState" and value == "not-found" and result.returncode == 4):
        raise Stop("VPB_PLATFORM")
    return value


def present():
    paths = (ROOT, STATE, CONFIG, MANAGER, BINARY, UNIT)
    modes = []
    for path in paths:
        try:
            modes.append(path.lstat().st_mode)
        except FileNotFoundError:
            modes.append(0)
    if not any(modes) and unit("LoadState") == "not-found":
        return False
    if not stat.S_ISDIR(modes[0]) or not all(map(stat.S_ISREG, modes[1:])) or unit("LoadState") != "loaded":
        raise Stop("VPB_PARTIAL")
    if unit("ActiveState") != "active":
        raise Stop("VPB_STOPPED")
    return True


def profile(ssh_port):
    state = json.loads(STATE.read_text())
    inbounds = json.loads(CONFIG.read_text())["inbounds"]
    result = {"server": state["address"], "port": state["port"], "sshPort": ssh_port}
    for kind in ("hysteria2", "anytls"):
        selected, = [item for item in inbounds if item["type"] == kind]
        if selected["listen_port"] != state["port"] or not selected["tls"]["enabled"]:
            raise Stop("VPB_CONFIG")
        result[kind] = {
            "password": selected["users"][0]["password"],
            "certificate": "\n".join(selected["tls"]["certificate"]),
        }
    return json.dumps(result, separators=(",", ":"))


LEGACY = "4020c0539940436c9b11398ddf72d1d5fb744358728b347abed5195b4bb11d8a"
LEGACY_UNIT = "b1c5dddb7ed6d93eaacb2106eedc9fb28eda4217da832271ca9c6a9be666e34e"


def installed():
    data = MANAGER.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    marker = re.search(rb"\n# VAG-VPB-1 (v\d{1,6}\.\d{1,6}\.\d{1,6})\n\Z", data)
    version = marker[1].decode() if marker else ("builtin" if digest == BASE else "unknown")
    if digest == LEGACY and hashlib.sha256(UNIT.read_bytes()).hexdigest() == LEGACY_UNIT:
        version = "legacy"
    return {"version": version, "digest": digest}


def compatible(bundle):
    for key in ("install", "download_binary", "verify_listeners", "run", "BundleError"):
        if not callable(bundle.get(key)):
            raise Stop("VPB_RELEASE")
    if (bundle.get("SERVICE") != "vps-proxy.service" or not bundle.get("UNIT_CONTENT") or
            any(bundle.get(k) != p for k, p in (("CONFIG", CONFIG), ("STATE", STATE),
                                                ("MANAGER", MANAGER), ("BINARY", BINARY), ("UNIT", UNIT)))):
        raise Stop("VPB_RELEASE")


def upgrade(bundle, path, expected, version):
    current = installed()
    if current["digest"] != expected or current["version"] == "unknown":
        raise Stop("VPB_CHANGED")
    if current["version"] not in ("builtin", "legacy") and tuple(map(int, current["version"][1:].split("."))) >= tuple(map(int, version[1:].split("."))):
        raise Stop("VPB_CHANGED")
    unit_text = UNIT.read_text()
    if hashlib.sha256(UNIT.read_bytes()).hexdigest() == LEGACY_UNIT:
        if hashlib.sha256(bundle["UNIT_CONTENT"].encode()).hexdigest() not in (LEGACY_UNIT, "cf973406c87d1b5ded726a456515eca42f5189f06b623084e0a797a722176e66"):
            raise Stop("VPB_RELEASE")
        if "ExecStart=/usr/local/bin/sing-box-vps-proxy run -c /run/credentials/vps-proxy.service/config.json" not in unit_text:
            raise Stop("VPB_RELEASE")
    elif unit_text != bundle["UNIT_CONTENT"]:
        raise Stop("VPB_RELEASE")
    state = json.loads(STATE.read_text())
    port = state["port"]
    profile(22)
    if unit("DropInPaths"):
        raise Stop("VPB_RELEASE")
    run = bundle["run"]
    binary = bundle["download_binary"](path.parent)
    run(str(binary), "check", "-c", str(CONFIG))

    def restart():
        run("systemctl", "restart", UNIT.name)
        bundle["verify_listeners"](UNIT.name, port, {"tcp", "udp"})

    # Stage each replacement on its own filesystem and preserve both original files.
    with contextlib.ExitStack() as stack:
        entries = []
        for target, source in ((BINARY, binary), (MANAGER, path)):
            work = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=target.parent, prefix=".vag-upgrade-")))
            new, old = work / "new", work / "old"
            shutil.copyfile(source, new)
            new.chmod(0o755)
            os.link(target, old)
            entries.append((target, new, old))
        try:
            for target, new, old in entries:
                os.replace(new, target)
            restart()
        except Exception:
            try:
                for target, new, old in reversed(entries):
                    if not new.exists():
                        os.replace(old, target)
                restart()
            except Exception:
                raise Stop("VPB_ROLLBACK_FAILED")
            raise Stop("VPB_ROLLED_BACK")
    return "VPB_UPGRADED"


def deploy(payload):
    import fcntl
    args = json.loads(base64.b64decode(payload, validate=True))
    source = base64.b64decode(args["source"], validate=True)
    if hashlib.sha256(source).hexdigest() != DIGEST:
        raise Stop("VPB_DIGEST")
    version = args.get("version")
    if version and (not re.fullmatch(r"v[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}", version)
                    or not source.endswith(("\n# VAG-VPB-1 " + version + "\n").encode())):
        raise Stop("VPB_RELEASE")
    if version:
        functions = {x.name for x in ast.parse(source).body if isinstance(x, ast.FunctionDef)}
        if not {"install", "download_binary", "run", "verify_listeners"} <= functions:
            raise Stop("VPB_RELEASE")
    upgrading = "expected" in args
    if upgrading and not version:
        raise Stop("VPB_RELEASE")
    if not upgrading:
        ip = ipaddress.IPv4Address(args["address"])
        if not ip.is_global or ip.is_multicast or ip.is_reserved or int(ip) >> 24 == 0:
            raise Stop("VPB_ADDRESS")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,47}", args["name"]):
            raise Stop("VPB_CONFIG")
        port = args["port"]
        if type(port) is not int or not 1 <= port <= 65535:
            raise Stop("VPB_PORT")
    if platform.machine() not in ("x86_64", "aarch64") or not all(
            shutil.which(cmd) for cmd in ("ss", "curl", "openssl")):
        raise Stop("VPB_PLATFORM")

    # Share VPB's lock. Never enter upstream's resume/activate branch.
    fd = os.open(LOCK, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "wb") as lock:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1:
            raise Stop("VPB_PARTIAL")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Stop("VPB_BUSY")
        exists = present()
        if exists and not upgrading:
            return "VPB_EXISTS"
        if upgrading and not exists:
            raise Stop("VPB_CHANGED")
        with tempfile.TemporaryDirectory(prefix="vag-vpb-") as directory:
            # The upstream manager copies __file__ into /usr/local/sbin.
            path = Path(directory) / "vps-proxy.py"
            path.write_bytes(source)
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                bundle = runpy.run_path(str(path))
            if version:
                compatible(bundle)
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    if upgrading:
                        return upgrade(bundle, path, args["expected"], version)
                    bundle["install"](SimpleNamespace(name=args["name"], address=ip,
                                                      port=port, download_mbps=0))
            except bundle["BundleError"] as error:
                message = str(error)
                if message == f"Port {port} is already in use.":
                    raise Stop("VPB_PORT")
                if "SHA-256" in message:
                    raise Stop("VPB_DIGEST")
                if message.startswith("curl failed"):
                    raise Stop("VPB_DOWNLOAD")
                raise Stop("VPB_INSTALL")
        return "VPB_INSTALLED"


def main(payload):
    os.umask(0o077)
    os.environ["PATH"] = "/usr/sbin:/usr/bin:/sbin:/bin"
    if os.geteuid() != 0:
        raise Stop("VPB_SUDO")
    if not Path("/run/systemd/system").is_dir() or not shutil.which("systemctl") or sys.version_info < (3, 8):
        raise Stop("VPB_PLATFORM")
    if payload == "status":
        return json.dumps(installed()) if present() else "VPB_MISSING"
    if payload:
        return deploy(payload)
    return profile(int(sys.argv[1])) if present() else "VPB_MISSING"


if __name__ == "__main__":
    payload = ""  # VAG_PAYLOAD
    try:
        print(main(payload))
    except Stop as error:
        print(str(error))
    except Exception:
        # Never return exception text, subprocess output, or server configuration.
        print("VPB_INSTALL" if payload else "VPB_CONFIG")
