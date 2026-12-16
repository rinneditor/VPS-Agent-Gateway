import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, mkdirSync, copyFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
const version = "1.14.9";
const name = "sing-box-" + version + "-windows-amd64";
const digest = "51fe912f6b357aca1863a747e9e521603c922fdc1557eecbef5f1271186c76f1";
const dir = resolve("node_modules/.cache/vag-core");
mkdirSync(dir, { recursive: true });
const zip = join(dir, name + ".zip");
const url = "https://github.com/SagerNet/sing-box/releases/download/v" + version + "/" + name + ".zip";
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
if (!existsSync(zip) || hash(zip) !== digest) {
  execFileSync(
    join(process.env.SystemRoot, "System32/curl.exe"),
    [
      "--fail",
      "--silent",
      "--show-error",
      "--proto",
      "=https",
      "--proto-redir",
      "=https",
      "-L",
      "--max-time",
      "120",
      "-o",
      zip,
      url,
    ],
    { windowsHide: true },
  );
}
if (hash(zip) !== digest) throw Error("Invalid sing-box archive");
execFileSync(
  join(process.env.SystemRoot, "System32/tar.exe"),
  ["-xf", zip, "-C", dir, name + "/sing-box.exe", name + "/LICENSE"],
  { windowsHide: true },
);
const core = join(dir, name, "sing-box.exe");
if (!readFileSync("native/ProxyHost.cs", "utf8").includes(hash(core).toUpperCase()))
  throw Error("Unexpected sing-box binary");
copyFileSync(core, "dist/sing-box.exe");
copyFileSync(join(dir, name, "LICENSE"), "dist/sing-box.LICENSE");
writeFileSync(
  "dist/sing-box.NOTICE.txt",
  [
    "sing-box " + version + " (unmodified upstream binary, separate process)",
    "Copyright (C) 2022 nekohasekai. GNU GPL v3 or later. See sing-box.LICENSE and GPL-3.0.txt.",
    "Official distribution: " + url,
    "Corresponding source: https://github.com/SagerNet/sing-box/tree/v" + version,
    "Download source: https://github.com/SagerNet/sing-box/archive/refs/tags/v" + version + ".tar.gz",
    "Archive SHA-256: " + digest,
  ].join("\r\n"),
);
copyFileSync("native/GPL-3.0.txt", "dist/GPL-3.0.txt");
