"""Create the VPB v1 compatibility asset locally. Publishing is a separate action."""
import argparse
import ast
import hashlib
from pathlib import Path
import re


def prepare(source, tag):
    if not re.fullmatch(r"v(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}", tag):
        raise ValueError("Expected vMAJOR.MINOR.PATCH")
    tree = ast.parse(source)
    functions = {item.name for item in tree.body if isinstance(item, ast.FunctionDef)}
    required = {"install", "download_binary", "verify_listeners", "run"}
    if not required <= functions or "# VAG-VPB-1 " in source:
        raise ValueError("Expected unmodified VPB source with installer API v1")
    for token in ("vps-proxy.service", "/etc/vps-proxy", "deployment.json", "config.json",
                  "/usr/local/bin/sing-box-vps-proxy", "/usr/local/sbin/vps-proxy",
                  "hysteria2", "anytls", "UNIT_CONTENT", "sha256", "BundleError"):
        if token not in source:
            raise ValueError("Missing API v1 requirement: " + token)
    return (source.rstrip() + "\n\n# VAG-VPB-1 " + tag + "\n").encode()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("tag")
    parser.add_argument("--out", type=Path, default=Path.cwd())
    args = parser.parse_args()
    data = prepare(args.source.read_text(encoding="utf-8"), args.tag)
    if len(data) > 131072:
        parser.error("Release exceeds 128 KiB")
    target = args.out / "vpb-vag-v1.py"
    with target.open("xb") as file:
        file.write(data)
    print(hashlib.sha256(data).hexdigest(), target)
