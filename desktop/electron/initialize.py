"""VAG Desktop bootstrap. The read path never installs or starts a service."""
import base64
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import sys
import tempfile
import time

HOME = Path.home()
VAG = HOME / ".vag"
CLI = VAG / "bin/vag.mjs"
UNIT = HOME / ".config/systemd/user/vag.service"
ACCOUNT = "ACCOUNT_SOURCE"
PAYLOAD = "SERVER_PAYLOAD"


def run(*args, data=None):
    return subprocess.run(args, input=data, capture_output=True, timeout=15)


def unit(name, prop, user=False):
    result = run("systemctl", *(["--user"] if user else []), "show", name, "-p", prop, "--value")
    value = result.stdout.decode().strip()
    if result.returncode and not (result.returncode == 4 and value == "not-found"):
        return "unknown"
    return value


def available(port):
    result = run("ss", "-H", "-ltn", "sport = :" + str(port))
    return result.returncode == 0 and not result.stdout.strip()


def regular(path):
    return path.is_file() and not path.is_symlink()


def gateway_state():
    load = unit("vag.service", "LoadState", True)
    if (load == "not-found" and not any(os.path.lexists(p) for p in (VAG, UNIT))
            and available(8000) and not (HOME / ".config").is_symlink()
            and not UNIT.parent.is_symlink() and not UNIT.parent.parent.is_symlink()):
        return "missing"
    if (load == "loaded" and not VAG.is_symlink() and not (VAG / "bin").is_symlink()
            and all(regular(p) for p in (CLI, VAG / "env", UNIT))
            and unit("vag.service", "ActiveState", True) == "active"):
        return "ready"
    return "blocked"


def desktop_state(gateway):
    if (unit("xrdp.service", "LoadState") == "not-found"
            and unit("xrdp-sesman.service", "LoadState") == "not-found"
            and not os.path.lexists("/etc/xrdp") and available(3389)):
        return "missing"
    if gateway == "ready":
        result = run("/usr/bin/node", str(CLI), "desktop", "status", "--json")
        if result.returncode == 0 and json.loads(result.stdout).get("ready") is True:
            return "ready"
    return "blocked"


def account_state():
    try:
        pwd.getpwnam("vag-desktop")
    except KeyError:
        if not any(os.path.lexists(p) for p in ("/var/lib/vag-desktop", "/home/vag-desktop")):
            policy = run("sudo", "-n", "/usr/sbin/sshd", "-T", "-C",
                         "user=vag-desktop,host=localhost,addr=127.0.0.1")
            lines = policy.stdout.splitlines()
            if policy.returncode or b"passwordauthentication no" not in lines or b"kbdinteractiveauthentication no" not in lines:
                return "blocked"
            return "missing"
    return "ready" if account("status") else "blocked"


def account(action):
    result = run("sudo", "-n", "/usr/bin/python3", "-I", "-", action, data=base64.b64decode(ACCOUNT))
    return result.returncode == 0 and result.stdout.strip() == b"READY"


def inspect():
    release = dict(line.split("=", 1) for line in Path("/etc/os-release").read_text().splitlines() if "=" in line)
    version = release.get("VERSION_ID", "").strip('"')
    ubuntu = version if release.get("ID", "").strip('"') == "ubuntu" and version in ("22.04", "24.04", "26.04") else ""
    memory = dict(line.split(":", 1) for line in Path("/proc/meminfo").read_text().splitlines())
    sudo = bool(shutil.which("sudo") and run("sudo", "-n", "true").returncode == 0)
    gateway = gateway_state()
    vpb = unit("vps-proxy.service", "LoadState")
    if vpb == "not-found" and not any(os.path.lexists(p) for p in
            ("/etc/vps-proxy", "/usr/local/sbin/vps-proxy", "/usr/local/bin/sing-box-vps-proxy",
             "/etc/systemd/system/vps-proxy.service")):
        vpb = "missing"
    else:
        vpb = "ready" if vpb == "loaded" and unit("vps-proxy.service", "ActiveState") == "active" else "blocked"
    return dict(gateway=gateway, desktop=desktop_state(gateway), account=account_state() if sudo else "blocked",
                vpb=vpb, sudo=sudo, ubuntu=ubuntu,
                supported=bool(ubuntu and os.geteuid() != 0 and os.uname().machine == "x86_64"
                               and Path("/run/systemd/system").is_dir()),
                memory=int(memory["MemTotal"].split()[0]) // 1024,
                swap=int(memory["SwapTotal"].split()[0]) > 0,
                disk=min(shutil.disk_usage(p).free for p in ("/", HOME, "/tmp")) // 1048576)


def stage(root):
    files = json.loads(base64.b64decode(PAYLOAD, validate=True))
    for name in ("scripts/install.sh", "dist/vag.mjs"):
        encoded, digest = files[name]
        data = gzip.decompress(base64.b64decode(encoded, validate=True))
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError()
        path = root / name
        path.parent.mkdir()
        path.write_bytes(data)


def install(*args):
    return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL).returncode == 0


def apply(step, state):
    if not state["supported"] or not state["sudo"]:
        return "DEPLOY_PLATFORM"
    if state[step] == "ready":
        return "OK"
    if state[step] != "missing" or (step != "gateway" and state["gateway"] != "ready"):
        return "DEPLOY_CONFLICT"
    if step == "gateway":
        if state["desktop"] == "blocked":
            return "DEPLOY_CONFLICT"
        if state["disk"] < (1024 if state["swap"] else 3074):
            return "DEPLOY_DISK"
        if not state["swap"] and os.path.lexists("/swapfile"):
            return "DEPLOY_SWAP"
        with tempfile.TemporaryDirectory(prefix="vag-init-") as folder:
            root = Path(folder)
            stage(root)
            if not install("/bin/bash", str(root / "scripts/install.sh")):
                return "DEPLOY_GATEWAY"
        for _ in range(10):
            if gateway_state() == "ready":
                return "OK"
            time.sleep(1)
        return "DEPLOY_GATEWAY"
    if step == "desktop":
        if state["disk"] < 1024:
            return "DEPLOY_DISK"
        ok = install("/usr/bin/node", str(CLI), "desktop", "setup", "--non-interactive")
        return "OK" if ok and desktop_state("ready") == "ready" else "DEPLOY_DESKTOP"
    if step == "account" and state["desktop"] == "ready":
        return "OK" if account("ensure") else "RDP_ACCOUNT"
    return "DEPLOY_CONFLICT"


def main(step):
    os.umask(0o077)
    os.environ.update(PATH="/usr/sbin:/usr/bin:/sbin:/bin", DEBIAN_FRONTEND="noninteractive")
    if step == "inspect":
        return json.dumps(inspect())
    if step not in ("gateway", "desktop", "account"):
        return "DEPLOY_CONFLICT"
    fd = os.open(HOME, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return apply(step, inspect())
    except BlockingIOError:
        return "DEPLOY_BUSY"
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        print(main(sys.argv[1]))
    except Exception:
        print("DEPLOY_CHECK" if sys.argv[1] == "inspect" else "DEPLOY_FAILED")
