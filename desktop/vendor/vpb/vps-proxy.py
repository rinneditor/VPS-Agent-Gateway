#!/usr/bin/env python3
import argparse
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import platform
import re
import secrets
import shutil
import ssl
import subprocess
import sys
import tarfile
import tempfile
import time


VERSION = "1.14.7"
RELEASE = f"https://github.com/SagerNet/sing-box/releases/download/v{VERSION}"
ASSETS = {
    "x86_64": ("amd64", "f75e976ec0159c7d4734708d66247303a3f5c923614aa37c5764bfd82e57b97a"),
    "aarch64": ("arm64", "281d1ac13395622b14c79db146403fdae6d16b1eb7ac421dfbc29e55a6e0d54a"),
}
SERVICE = "vps-proxy.service"
CONF_DIR = Path("/etc/vps-proxy")
CONFIG = CONF_DIR / "config.json"
STATE = CONF_DIR / "deployment.json"
BINARY = Path("/usr/local/bin/sing-box-vps-proxy")
MANAGER = Path("/usr/local/sbin/vps-proxy")
UNIT = Path("/etc/systemd/system") / SERVICE

UNIT_CONTENT = f"""[Unit]
Description=VPS proxy (Hysteria2 and AnyTLS)
Wants=network-online.target
After=network-online.target

[Service]
Type=exec
DynamicUser=yes
LoadCredential=config.json:{CONFIG}
ExecStart={BINARY} run -c /run/credentials/{SERVICE}/config.json
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
Restart=on-failure
RestartSec=2
TimeoutStopSec=10

[Install]
WantedBy=multi-user.target
"""


class BundleError(Exception):
    pass


def run(*args, check=True):
    result = subprocess.run(args, capture_output=True, text=True, timeout=120)
    if check and result.returncode:
        raise BundleError(f"{Path(args[0]).name} failed ({args[1]}).")
    return result


def unit_state(service, key):
    return run("systemctl", "show", "-p", key, "--value", service).stdout.strip()


def listeners(port):
    return run("ss", "-H", "-lntup", f"sport = :{port}").stdout.splitlines()


def verify_listeners(service, port, protocols):
    for _ in range(24):
        pid = unit_state(service, "MainPID")
        if pid != "0" and unit_state(service, "ActiveState") == "active":
            bound = {
                line.split()[0] for line in listeners(port) if f"pid={pid}," in line
            }
            if protocols <= bound:
                return
        time.sleep(0.25)
    raise BundleError(f"{service} didn't bind {', '.join(sorted(protocols))} on port {port}.")


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def tls_config(cert, key):
    return {"enabled": True, "certificate": cert.splitlines(), "key": key.splitlines()}


def inbound(kind, port, password, tls):
    return {
        "type": kind,
        "tag": f"{kind}-in",
        "listen": "0.0.0.0",
        "listen_port": port,
        "users": [{"name": "owner", "password": password}],
        "tls": tls,
    }


def fresh_config(name, address, port, work):
    cert = work / "server.crt"
    key = work / "server.key"
    run(
        "openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-nodes", "-days", "825", "-subj", f"/CN={name}", "-addext", f"subjectAltName=IP:{address}",
        "-keyout", str(key), "-out", str(cert),
    )
    tls = tls_config(cert.read_text(), key.read_text())
    return {
        "log": {"level": "warn", "timestamp": True},
        "dns": {"servers": [{"type": "local", "tag": "system"}]},
        "inbounds": [inbound(kind, port, secrets.token_urlsafe(36), tls) for kind in ("hysteria2", "anytls")],
        "outbounds": [{"type": "direct", "tag": "direct"}],
        "route": {"default_domain_resolver": "system", "final": "direct"},
    }


def download_binary(work):
    arch, digest = ASSETS[platform.machine()]
    package = f"sing-box-{VERSION}-linux-{arch}"
    archive = work / f"{package}.tar.gz"
    run("curl", "-fsSL", "--noproxy", "*", "--proto", "=https", "--connect-timeout", "8",
        "--max-time", "80", "-o", str(archive), f"{RELEASE}/{archive.name}")
    sha256 = hashlib.sha256()
    with archive.open("rb") as file:
        for block in iter(lambda: file.read(1024 * 1024), b""):
            sha256.update(block)
    if sha256.hexdigest() != digest:
        raise BundleError("The official sing-box archive failed SHA-256 verification.")
    output = work / "sing-box"
    with tarfile.open(archive, "r:gz") as tar:
        member = tar.getmember(f"{package}/sing-box")
        if not member.isfile():
            raise BundleError("Unexpected binary in the sing-box archive.")
        with tar.extractfile(member) as source, output.open("wb") as dest:
            shutil.copyfileobj(source, dest)
    output.chmod(0o755)
    return output


def preflight_port(port):
    if listeners(port):
        raise BundleError(f"Port {port} is already in use.")


def activate(state):
    port = state["port"]
    if unit_state(SERVICE, "ActiveState") == "active":
        verify_listeners(SERVICE, port, {"tcp", "udp"})
        run("systemctl", "enable", SERVICE)
        return
    preflight_port(port)
    try:
        run("systemctl", "start", SERVICE)
        verify_listeners(SERVICE, port, {"tcp", "udp"})
        run("systemctl", "enable", SERVICE)
    except (BundleError, KeyboardInterrupt, OSError, subprocess.SubprocessError):
        run("systemctl", "disable", "--now", SERVICE, check=False)
        raise


def reserve_file(path, mode, created):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    created.append(path)
    return os.fdopen(fd, "wb")


def install(args):
    state = {"name": args.name, "address": str(args.address), "port": args.port, "download_mbps": args.download_mbps}
    if STATE.is_file():
        current = read_json(STATE)
        if any(current.get(key) != value for key, value in state.items()):
            raise BundleError("The installed profile has a different name, address, port, or rate.")
        run(str(BINARY), "check", "-c", str(CONFIG))
        activate(current)
        print(f"{current['name']} is running on TCP and UDP {current['port']}.")
        return
    if any(os.path.lexists(path) for path in (CONF_DIR, BINARY, MANAGER, UNIT)):
        raise BundleError("A deployment path already exists. Inspect it before installing.")
    if platform.machine() not in ASSETS or not all(shutil.which(tool) for tool in ("systemctl", "ss", "curl", "openssl")):
        raise BundleError("Requires systemd Linux on x86_64 or ARM64, with ss, curl and openssl.")
    preflight_port(args.port)

    with tempfile.TemporaryDirectory(prefix="vps-proxy-install-") as directory:
        work = Path(directory)
        config = fresh_config(args.name, args.address, args.port, work)
        config_data = (json.dumps(config, indent=2) + "\n").encode()
        parsed = work / "config.json"
        parsed.write_bytes(config_data)
        binary = download_binary(work)
        run(str(binary), "check", "-c", str(parsed))

        created = []
        CONF_DIR.mkdir(mode=0o700)
        try:
            for path, source in ((BINARY, binary), (MANAGER, Path(__file__).resolve())):
                with source.open("rb") as src, reserve_file(path, 0o755, created) as dst:
                    shutil.copyfileobj(src, dst)
                    os.fchmod(dst.fileno(), 0o755)
            for path, data, mode in (
                (CONFIG, config_data, 0o600),
                (STATE, (json.dumps(state, indent=2) + "\n").encode(), 0o600),
                (UNIT, UNIT_CONTENT.encode(), 0o644),
            ):
                with reserve_file(path, mode, created) as file:
                    file.write(data)
                    os.fchmod(file.fileno(), mode)
            run("systemctl", "daemon-reload")
            activate(state)
        except (BundleError, KeyboardInterrupt, OSError, subprocess.SubprocessError):
            for path in reversed(created):
                path.unlink(missing_ok=True)
            CONF_DIR.rmdir()
            run("systemctl", "daemon-reload", check=False)
            raise
    print(f"{args.name} is running on UDP {args.port} (Hysteria2) and TCP {args.port} (AnyTLS).")


def clash_profile(state, config):
    name = state["name"]
    group = f"{name} Egress"
    node_names = (name, f"{name} AnyTLS")
    quote = json.dumps
    lines = ["mode: rule", "proxies:"]
    for node_name, node in zip(node_names, config["inbounds"]):
        cert = "\n".join(node["tls"]["certificate"]) + "\n"
        pin = hashlib.sha256(ssl.PEM_cert_to_DER_cert(cert)).hexdigest()
        lines += [
            f"- name: {quote(node_name)}", f"  type: {node['type']}",
            f"  server: {quote(state['address'])}", f"  port: {node['listen_port']}",
            f"  password: {quote(node['users'][0]['password'])}", f"  fingerprint: {quote(pin)}",
            "  udp: true",
        ]
        if node["type"] == "hysteria2" and state["download_mbps"]:
            lines.append(f"  down: {quote(str(state['download_mbps']) + ' Mbps')}")
        lines.append(f"  name-cert-verify: {quote(state['address'])}")
    lines += [
        "proxy-groups:", f"- name: {quote(group)}", "  type: select", "  proxies:",
        *(f"  - {quote(node_name)}" for node_name in node_names),
        "rules:", "- GEOIP,LAN,DIRECT,no-resolve", "- DOMAIN-SUFFIX,cn,DIRECT", "- GEOIP,CN,DIRECT",
        f"- MATCH,{group}",
    ]
    return "\n".join(lines) + "\n"


def parse_args():
    parser = argparse.ArgumentParser(description="Deploy Hysteria2 and AnyTLS together on a VPS.")
    commands = parser.add_subparsers(dest="command", required=True)
    setup = commands.add_parser("install", help="Install or resume the same deployment")
    setup.add_argument("--name", required=True)
    setup.add_argument("--address", type=ipaddress.IPv4Address, required=True)
    setup.add_argument("--port", type=int, default=443, metavar="PORT")
    setup.add_argument("--download-mbps", type=int, default=0, metavar="MBPS")
    commands.add_parser("export", help="Write the private Clash YAML to stdout")
    commands.add_parser("status", help="Show the proxy's systemd status and resource usage")
    args = parser.parse_args()
    if args.command == "install":
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,47}", args.name):
            parser.error("--name must use 1–48 letters, digits, hyphens or underscores.")
        if not 1 <= args.port <= 65535:
            parser.error("--port must be between 1 and 65535.")
        if args.download_mbps < 0:
            parser.error("--download-mbps must be zero or positive.")
    return args


def main():
    args = parse_args()
    if os.geteuid() != 0:
        raise BundleError("Run this command with sudo.")
    os.umask(0o077)
    with open("/run/lock/vps-proxy.lock", "a", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if args.command == "install":
            install(args)
            return
        state = read_json(STATE)
        if args.command == "export":
            sys.stdout.write(clash_profile(state, read_json(CONFIG)))
        elif args.command == "status":
            print(f"{state['name']} · {state['address']} · TCP/UDP {state['port']}")
            print(run("systemctl", "show", SERVICE, "-p", "ActiveState", "-p", "UnitFileState",
                      "-p", "MainPID", "-p", "MemoryCurrent", "-p", "TasksCurrent").stdout, end="")


if __name__ == "__main__":
    try:
        main()
    except (BundleError, OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        # A config parser's raw exception can contain credential material.
        message = str(error) if isinstance(error, BundleError) else f"{type(error).__name__} while processing VPS proxy configuration."
        sys.exit(message)
