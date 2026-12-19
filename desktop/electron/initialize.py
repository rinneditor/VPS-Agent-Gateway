"""VAG Desktop bootstrap. The read path never installs or starts a service."""
import base64
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import stat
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


DESKTOP_PACKAGES = ("xrdp", "xorgxrdp", "xfce4-session", "xfwm4", "xfce4-panel", "xfdesktop4",
                    "xfce4-settings", "xfce4-terminal", "thunar", "dbus-x11", "xauth", "x11-utils",
                    "x11-xserver-utils", "xinput", "xdg-user-dirs", "fonts-noto-cjk")


def desktop_packages_installed():
    result = run("/usr/bin/dpkg-query", "-W", "-f=${Package}\t${db:Status-Status}\n", *DESKTOP_PACKAGES)
    # dpkg-query returns 1 when some or all of the requested packages are absent.
    if result.returncode not in (0, 1):
        return None
    return {line.partition("\t")[0] for line in result.stdout.decode().splitlines()
            if line.endswith("\tinstalled")}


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


def desktop_inspection(gateway, evidence=None):
    packages = desktop_packages_installed()
    if packages is None:
        return "blocked", "unknown"
    if not set(DESKTOP_PACKAGES).issubset(packages):
        # Never treat an unowned listener or unmanaged xrdp configuration as a blank machine.
        if "xrdp" not in packages and (not available(3389) or os.path.lexists("/etc/xrdp") or
                any(unit(name, "LoadState") != "not-found" for name in ("xrdp.service", "xrdp-sesman.service"))):
            return "blocked", "conflict"
        return "missing", "missing"
    if gateway == "ready":
        result = run("/usr/bin/node", str(CLI), "desktop", "status", "--json")
        try:
            status = json.loads(result.stdout)
            if (result.returncode == 0 and isinstance(status, dict) and status.get("installed") is True
                    and status.get("ready") is True and status.get("status") == "ready"
                    and status.get("protocol") == "rdp" and status.get("listenHost") == "127.0.0.1"
                    and status.get("port") == 3389 and isinstance(status.get("certificateFingerprint"), str)
                    and re.fullmatch("[0-9a-f]{64}", status["certificateFingerprint"])):
                if evidence is not None:
                    evidence["desktopFingerprint"] = status["certificateFingerprint"]
                return "ready", "installed"
        except (ValueError, UnicodeError):
            pass
    return "blocked", "installed"


def desktop_state(gateway):
    return desktop_inspection(gateway)[0]


def install_desktop():
    # Only fixed milestones leave this process. Never forward raw CLI output.
    result = subprocess.run(("/usr/bin/node", str(CLI), "desktop", "setup", "--non-interactive"),
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    lines = result.stdout.splitlines()
    started = b"Installing the XFCE and xrdp packages." in lines
    updated = b"VAG_DESKTOP_APT_UPDATED" in lines
    installed = b"VAG_DESKTOP_APT_INSTALLED" in lines
    if not started:
        return "DEPLOY_DESKTOP_NOT_RUN"
    if updated != installed and not result.returncode:
        return "DEPLOY_DESKTOP_NOT_RUN"
    state, packages = desktop_inspection("ready")
    if packages == "missing":
        return "DESKTOP_APT" if result.returncode and not installed else "DEPLOY_DESKTOP_DEPS"
    if packages != "installed":
        return "DEPLOY_CHECK"
    if result.returncode or state != "ready":
        return "DEPLOY_DESKTOP"
    # Older setup versions report the start only. Require a successful exit and fresh dpkg + status checks.
    return "APT_OK" if installed else "APT_LEGACY_OK"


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
    evidence = {}
    desktop, dependencies = desktop_inspection(gateway, evidence)
    return dict(gateway=gateway, desktop=desktop, desktopPackages=dependencies, **evidence,
                account=account_state() if sudo else "blocked",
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
    if step != "gateway" and state["gateway"] != "ready":
        return "DEPLOY_CONFLICT"
    if step == "account" and state["desktop"] != "ready":
        return "DEPLOY_DESKTOP_DEPS" if state["desktop"] == "missing" else "DEPLOY_DESKTOP"
    if state[step] == "ready":
        return "DEPLOY_CONFLICT" if step == "desktop" else "OK"
    if step == "desktop" and state["desktop"] == "blocked" and state.get("desktopPackages") == "installed":
        return "DEPLOY_DESKTOP"
    if state[step] != "missing":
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
        return install_desktop()
    if step == "account" and state["desktop"] == "ready":
        return "OK" if account("ensure") else "RDP_ACCOUNT"
    return "DEPLOY_CONFLICT"


def api(path, optional=False):
    import http.client
    token = next(line.split("=", 1)[1] for line in (VAG / "env").read_text().splitlines()
                 if line.startswith("VAG_TOKEN="))
    conn = http.client.HTTPConnection("127.0.0.1", 8000, timeout=8)
    try:
        conn.request("GET", "/v1/" + path, headers={"Authorization": "Bearer " + token})
        response = conn.getresponse()
        if optional and response.status == 404:
            return None
        if response.status != 200:
            raise ValueError()
        return json.loads(response.read(4194304))
    finally:
        conn.close()


def gateway_version():
    import re
    version = api("info")["gatewayVersion"]
    if not re.fullmatch(r"(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}", version):
        raise ValueError()
    return version


def idle_gateway():
    info = api("info")
    if info["browser"]["status"] != "stopped":
        return False
    profiles = api("profiles", optional=True)
    runs = api("runs", optional=True)
    if profiles is None or runs is None:
        # Legacy servers have no list endpoints. Require an idle service process.
        pid = unit("vag.service", "MainPID", True)
        if not pid.isdigit() or int(pid) < 2:
            return False
        tasks = list(Path("/proc", pid, "task").glob("*/children"))
        return bool(tasks) and not any(p.read_text().strip() for p in tasks)
    return not runs["runs"] and not any(p["busy"] or p["activeRunIds"] for p in profiles["profiles"])


def restart_and_verify(version, full):
    if run("systemctl", "--user", "restart", "vag.service").returncode:
        return False
    for _ in range(12):
        try:
            if gateway_version() == version and (not full or (
                    isinstance(api("profiles")["profiles"], list) and isinstance(api("runs")["runs"], list))):
                return True
        except Exception:
            pass
        time.sleep(0.5)
    return False


def upgrade_gateway(expected, target):
    if gateway_state() != "ready" or gateway_version() != expected:
        return "DEPLOY_CONFLICT"
    if tuple(map(int, expected.split("."))) >= tuple(map(int, target.split("."))):
        return "DEPLOY_CONFLICT"
    if not idle_gateway():
        return "GATEWAY_BUSY"
    with tempfile.TemporaryDirectory(dir=CLI.parent, prefix=".upgrade-") as folder:
        stage(Path(folder))
        new = Path(folder) / "dist/vag.mjs"
        if run("/usr/bin/node", "--check", str(new)).returncode:
            return "DEPLOY_GATEWAY"
        new.chmod(0o755)
        if not idle_gateway() or gateway_version() != expected:
            return "GATEWAY_BUSY"
        backup = CLI.with_name("vag.mjs.previous")
        previous = Path(folder) / "previous"
        shutil.copy2(CLI, previous)
        os.replace(previous, backup)
        os.replace(new, CLI)
        try:
            if restart_and_verify(target, True):
                return "OK"
        except Exception:
            pass
        try:
            shutil.copy2(backup, previous)
            os.replace(previous, CLI)
            if restart_and_verify(expected, False):
                return "GATEWAY_RESTORED"
        except Exception:
            pass
        return "GATEWAY_RECOVERY"



DESKTOP_COMPONENTS = ("xrdp", "xorgxrdp", "xfce4-session", "xfwm4", "xfce4-panel",
                      "xfdesktop4", "xfce4-settings", "xfce4-terminal", "thunar")


def desktop_versions():
    import re
    result = run("apt-cache", "policy", *DESKTOP_COMPONENTS)
    if result.returncode:
        raise ValueError()
    packages = {}
    for section in re.split(r"(?m)^(?=\S)", result.stdout.decode()):
        name = section.partition(":")[0]
        if name not in DESKTOP_COMPONENTS:
            continue
        match = re.search(r"Installed: (\S+)\s+Candidate: (\S+)", section)
        if not match or match[1] == "(none)":
            continue
        old, new = match.groups()
        if not all(re.fullmatch(r"[0-9A-Za-z.+:~-]{1,96}", v) for v in (old, new)):
            raise ValueError()
        if old != new and run("dpkg", "--compare-versions", new, "gt", old).returncode:
            new = old
        packages[name] = [old, new]
    return packages


def desktop_update(expected=None):
    os.environ["LC_ALL"] = "C"
    state = desktop_state(gateway_state())
    if state == "missing":
        return "DESKTOP_MISSING"
    if state != "ready":
        return "DEPLOY_DESKTOP"
    packages = desktop_versions()
    if not all(k in packages for k in ("xrdp", "xorgxrdp", "xfce4-session")):
        return "DEPLOY_DESKTOP"
    digest = hashlib.sha256(json.dumps(packages, sort_keys=True).encode()).hexdigest()
    changes = [name + "=" + new for name, (old, new) in packages.items() if old != new]
    if expected is None:
        return json.dumps(dict(packages=packages, digest=digest))
    if digest != expected or not changes:
        return "DEPLOY_CONFLICT"
    connections = run("ss", "-Htn", "state", "established", "sport = :3389")
    if connections.returncode or connections.stdout.strip():
        return "RDP_BUSY"
    if run("sudo", "-n", "true").returncode:
        return "DESKTOP_SUDO"
    args = ["--only-upgrade", "--no-remove", "--no-install-recommends", "-y",
            "-o", "Dpkg::Options::=--force-confold", "install", *changes]
    preview = run("apt-get", "-s", *args)
    allowed = {c.split("=")[0] for c in changes}
    planned = {line.split()[1].split(":")[0] for line in preview.stdout.decode().splitlines()
               if line.startswith("Inst ")}
    if preview.returncode or planned != allowed:
        return "DESKTOP_PLAN"
    if not install("sudo", "-n", "/usr/bin/env", "DEBIAN_FRONTEND=noninteractive",
                   "/usr/bin/apt-get", *args):
        return "DESKTOP_APT"
    after = desktop_versions()
    if any(after.get(k, [None])[0] != packages[k][1] for k in allowed):
        return "DESKTOP_APT"
    if desktop_state("ready") != "ready":
        return "DEPLOY_DESKTOP"
    return "OK"



# AGENT_CLI_SOURCE

def main(step):
    os.umask(0o077)
    os.environ.update(PATH="/usr/sbin:/usr/bin:/sbin:/bin", DEBIAN_FRONTEND="noninteractive")
    if step == "cliStatus":
        return cli_main(step, "", "", "")
    if step == "inspect":
        return json.dumps(inspect())
    if step == "desktopVersions":
        return desktop_update()
    if step == "version":
        if gateway_state() != "ready":
            return "GATEWAY_MISSING"
        return gateway_version()
    if step not in ("gateway", "desktop", "account", "upgrade", "desktopUpgrade", "cliInstall"):
        return "DEPLOY_CONFLICT"
    # The Node desktop installer takes flock(HOME) itself. Locking HOME here would
    # cause the child to fail before reaching APT, even on a brand-new node.
    fd = os.open(HOME / ".vag-initialize.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        lock = os.fstat(fd)
        if not stat.S_ISREG(lock.st_mode) or lock.st_uid != os.geteuid() or lock.st_nlink != 1:
            return "DEPLOY_CONFLICT"
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if step == "cliInstall":
            return cli_main(step, "CLI_NAME", "CLI_BEFORE", "CLI_TARGET")
        if step == "desktopUpgrade":
            return desktop_update("DESKTOP_DIGEST")
        if step == "upgrade":
            return upgrade_gateway("EXPECTED_VERSION", "TARGET_VERSION")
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
