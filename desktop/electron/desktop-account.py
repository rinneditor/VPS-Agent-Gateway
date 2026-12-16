"""Executed on the node via verified SSH, sudo -n and python3 -I -."""
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import stat
import subprocess
import sys

user = "vag-desktop"
home = Path("/home") / user
base = Path("/var/lib/vag-desktop")
record = base / "account.json"
os.umask(0o077)
os.environ["PATH"] = "/usr/sbin:/usr/bin:/sbin:/bin"


def run(*args, data=None):
    return subprocess.run(args, input=data, capture_output=True, check=True,
                          text=True, timeout=10).stdout


def require(condition):
    if not condition:
        raise ValueError("unsafe desktop account")


def inspect():
    try:
        return pwd.getpwnam(user)
    except KeyError:
        return None


def handle(action):
    require(action in ("read", "create", "verify", "rotate", "status", "ensure"))
    require(os.geteuid() == 0)
    # Serialize even the first creation without writing state during a read.
    lock = os.open("/var/lib", os.O_RDONLY | os.O_DIRECTORY)
    fcntl.flock(lock, fcntl.LOCK_EX)
    account = inspect()
    if not os.path.lexists(base):
        require(account is None and not os.path.lexists(home))
        if action in ("read", "status"):
            return "MISSING"
        require(action in ("create", "ensure"))
        policy = run("sshd", "-T", "-C", "user=vag-desktop,host=localhost,addr=127.0.0.1")
        require("passwordauthentication no" in policy.splitlines() and
                "kbdinteractiveauthentication no" in policy.splitlines())
        require(Path("/usr/bin/startxfce4").is_file())
        base.mkdir(0o700)
        run("useradd", "-M", "-U", "-d", str(home), "-s", "/bin/bash", user)
        account = inspect()
        require(account and account.pw_uid >= 1000)
        home.mkdir(0o700)
        session = home / ".xsession"
        session.write_text("#!/bin/sh\nunset SESSION_MANAGER DBUS_SESSION_BUS_ADDRESS\nexec startxfce4\n")
        session.chmod(0o700)
        for path in (session, home):
            os.chown(path, account.pw_uid, account.pw_gid)
        state = {"uid": account.pw_uid, "version": 1}
    else:
        for path, mode in ((base, stat.S_IFDIR | 0o700), (record, stat.S_IFREG | 0o600)):
            s = path.lstat()
            require(s.st_uid == 0 and s.st_mode == mode)
        state = json.loads(record.read_text())
        require(state["version"] == 1 and account and account.pw_uid == state["uid"])
        require(re.fullmatch("[A-Za-z0-9_-]{40}", state["password"]))
    require(account.pw_uid >= 1000 and account.pw_dir == str(home))
    require(home.lstat().st_uid == account.pw_uid and not home.is_symlink())
    require(run("id", "-Gn", user).strip() == user)
    if action == "verify":
        return "SESSION" if subprocess.call(["pgrep", "-u", user, "-x", "xfce4-session"],
                                           stdout=subprocess.DEVNULL) == 0 else "WAIT"
    if "password" not in state or action == "rotate":
        state["password"] = secrets.token_urlsafe(30)
        tmp = base / "pending"
        with tmp.open("x") as target:
            json.dump(state, target)
            target.flush()
            os.fsync(target.fileno())
        try:
            run("chpasswd", data=user + ":" + state["password"] + "\n")
            tmp.replace(record)
        finally:
            tmp.unlink(missing_ok=True)
    require(run("passwd", "-S", user).split()[1] == "P")
    if action in ("ensure", "status"):
        return "READY"
    return "ROTATED" if action == "rotate" else "VAG1 " + state["password"]


try:
    print(handle(sys.argv[1]))
except Exception:
    sys.exit(1)
