import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { copyFile, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { build as frontend } from "vite";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const mode = process.argv[2];
execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: "..", stdio: "inherit" });
const files = {};
for (const file of ["scripts/install.sh", "dist/vag.mjs"]) {
  const data = Buffer.from((await readFile("../" + file, "utf8")).replace(/\r\n/g, "\n"));
  files[file] = [gzipSync(data).toString("base64"), createHash("sha256").update(data).digest("hex")];
}
const gatewayVersion = JSON.parse(await readFile("../package.json", "utf8")).version;
const bundle = {
  define: { __GATEWAY_VERSION__: JSON.stringify(gatewayVersion), __VAG_PAYLOAD__: JSON.stringify(Buffer.from(JSON.stringify(files)).toString("base64")) },
  loader: { ".py": "text" },
  bundle: true,
  target: "node22",
  platform: "node",
  format: "cjs",
  external: ["electron"],
};
if (mode === "test") {
  const outfile = join(process.env.VAG_TEST_TMP ?? "dist", "desktop.test.cjs");
  await build({ ...bundle, entryPoints: ["tests/desktop.test.ts"], outfile });
  execFileSync(process.execPath, ["--test", outfile], { stdio: "inherit" });
} else {
  await build({
    ...bundle,
    entryPoints: ["electron/main.ts", "electron/preload.ts", "electron/bridge.ts"],
    outdir: "dist",
    outExtension: { ".js": ".cjs" },
  });
  await copyFile("vendor/vpb/LICENSE", "dist/VPB.LICENSE");
  if (process.platform === "win32") {
    await import("./prepare-core.mjs");
    execFileSync(
      join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"),
      [
        "/nologo",
        "/target:exe",
        "/platform:x64",
        "/optimize+",
        "/out:" + join("dist", "VagProxyHost.exe"),
        join("native", "ProxyHost.cs"),
      ],
      { stdio: "inherit" },
    );
    execFileSync(
      join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"),
      [
        "/nologo",
        "/target:winexe",
        "/platform:x64",
        "/optimize+",
        "/win32manifest:" + join("native", "host.manifest"),
        "/out:" + join("dist", "VagRdpHost.exe"),
        join("native", "RdpHost.cs"),
      ],
      { stdio: "inherit" },
    );
  }
  await frontend({ root: "renderer", base: "./", build: { outDir: "../dist/ui", emptyOutDir: true } });
  if (mode === "package") await import("./package-windows.mjs");
}
