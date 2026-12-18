"""Agent CLI management for the selected SSH user. Loaded by initialize.py."""
import concurrent.futures
import re
import urllib.request

TOOLS = {"codex": "codex", "claude-code": "claude", "antigravity": "agy"}
LOCAL = HOME / ".local/bin"
SYSTEM = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"]
SEARCH = os.pathsep.join(SYSTEM + [str(HOME / p) for p in (".local/bin", ".opencode/bin", ".npm-global/bin", "bin")])
VERSION = re.compile(r"[0-9]{1,8}\.[0-9]{1,8}\.[0-9]{1,8}")


def release_version(cli):
    try:
        if cli == "antigravity":
            arch = {"x86_64": "amd64", "aarch64": "arm64"}[os.uname().machine]
            url = ("https://antigravity-cli-auto-updater-974169037036.us-central1.run.app"
                   "/manifests/linux_" + arch + ".json")
        else:
            package = "@openai%2fcodex" if cli == "codex" else "@anthropic-ai%2fclaude-code"
            url = "https://registry.npmjs.org/" + package + "/latest"
        with urllib.request.urlopen(url, timeout=8) as res:
            version = json.loads(res.read(1048576))["version"].removeprefix("v")
            if VERSION.fullmatch(version):
                return version
    except Exception:
        pass
    return ""


def installed_version(path):
    try:
        result = run(str(path), "--version")
        match = re.search(rb"(?<![0-9])([0-9]{1,8}\.[0-9]{1,8}\.[0-9]{1,8})(?![0-9.-])",
                          result.stdout + result.stderr)
        if not result.returncode and match:
            return match[1].decode()
    except Exception:
        pass
    return "unknown"


def codex_link():
    entry, real = LOCAL / "codex", LOCAL / "codex-real"
    if (entry.is_symlink() and real.is_symlink() and entry.is_file()
            and entry.stat().st_uid == os.geteuid() and entry.stat().st_size < 65536
            and b"codex-real" in entry.read_bytes()):
        return real
    return entry


def cli_status(cli):
    name = TOOLS[cli]
    path = shutil.which(name, path=SEARCH)
    target = LOCAL / name
    current = installed_version(path) if path else ""
    managed = not os.path.lexists(target) and not path
    if path and Path(path) == target:
        resolved = target.resolve()
        if cli == "codex":
            link = codex_link()
            resolved = link.resolve()
            managed = link.is_symlink() and (resolved.is_relative_to(HOME / ".local/share/vag-cli/codex")
                or resolved == HOME / ".local/lib/node_modules/@openai/codex/bin/codex.js")
        elif cli == "claude-code":
            managed = resolved.is_relative_to(HOME / ".local/share/claude/versions")
        else:
            managed = regular(target) and target.stat().st_uid == os.geteuid()
    return dict(cli=cli, current=current, latest=release_version(cli), managed=managed and current != "unknown",
                wrapped=cli == "codex" and codex_link() != target)


def install_cli(cli, version):
    LOCAL.mkdir(parents=True, exist_ok=True)
    if LOCAL.resolve() != LOCAL or LOCAL.stat().st_uid != os.geteuid():
        return False
    if cli == "codex":
        root = HOME / ".local/share/vag-cli/codex"
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        if root.resolve() != root or not shutil.which("npm"):
            return False
        folder = Path(tempfile.mkdtemp(dir=root, prefix=version + "-"))
        try:
            if not install("npm", "install", "--prefix", str(folder), "--no-audit", "--no-fund",
                           "--registry=https://registry.npmjs.org", "--ignore-scripts", "@openai/codex@" + version):
                return False
            exe = folder / "node_modules/.bin/codex"
            if installed_version(exe) != version:
                return False
            link = folder / "codex"
            link.symlink_to(exe)
            dest = codex_link()
            prior = os.readlink(dest) if dest.is_symlink() else None
            if prior is None and os.path.lexists(dest):
                return False
            os.replace(link, dest)
            if installed_version(LOCAL / "codex") != version:
                if prior is None:
                    dest.unlink()
                else:
                    link.symlink_to(prior)
                    os.replace(link, dest)
                return False
            return True
        finally:
            if not (LOCAL / "codex").resolve().is_relative_to(folder):
                shutil.rmtree(folder, ignore_errors=True)
    url = "https://claude.ai/install.sh" if cli == "claude-code" else "https://antigravity.google/cli/install.sh"
    with tempfile.TemporaryDirectory(prefix="vag-cli-") as tmp:
        script = str(Path(tmp) / "install.sh")
        if not install("/usr/bin/curl", "-q", "-fsSL", "--proto", "=https", "--proto-redir", "=https",
                       "--max-time", "60", "-o", script, url):
            return False
        args = [version] if cli == "claude-code" else ["--dir", str(LOCAL)]
        return install("/bin/bash", script, *args)


def cli_main(action, cli, expected, target):
    os.environ.update(PATH=os.pathsep.join(SYSTEM), AGY_CLI_DISABLE_AUTO_UPDATE="true",
                      DISABLE_AUTOUPDATER="1", CI="1")
    if action == "cliStatus":
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            return json.dumps(list(pool.map(cli_status, TOOLS)))
    if cli not in TOOLS or not VERSION.fullmatch(target) or os.geteuid() == 0:
        return "CLI_EXTERNAL"
    before = cli_status(cli)
    if not before["managed"] or before["current"] != expected or before["latest"] != target:
        return "CLI_CHANGED"
    if expected and tuple(map(int, expected.split("."))) >= tuple(map(int, target.split("."))):
        return "CLI_CHANGED"
    if gateway_state() == "ready" and not idle_gateway():
        return "GATEWAY_BUSY"
    if cli == "codex" and not shutil.which("npm"):
        return "CLI_NPM"
    if not install_cli(cli, target):
        return "CLI_INSTALL"
    path = shutil.which(TOOLS[cli], path=SEARCH)
    if not path or installed_version(path) != target:
        return "CLI_CHANGED"
    return "OK"
