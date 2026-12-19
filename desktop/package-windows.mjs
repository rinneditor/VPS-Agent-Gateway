import { runtimeFiles } from "./payload.mjs";
import { mark } from "./electron/mark.js";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cp, readFile, writeFile, mkdtemp, stat, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { deflateSync, crc32 } from "node:zlib";

if (process.platform !== "win32" || process.arch !== "x64") throw Error("Windows x64 required");
const require = createRequire(import.meta.url);
const pkg = JSON.parse(await readFile("package.json", "utf8"));
const { name, productName, version } = pkg;
const output = resolve(process.env.VAG_RELEASE_DIR || "../release");
const app = await mkdtemp(join(process.env.VAG_TEST_TMP ?? "dist", "staging-"));
await writeFile(
  join(app, "package.json"),
  JSON.stringify({
    name,
    version,
    productName,
    author: "VAG",
    description: "VPS Agent Gateway Desktop",
    main: "main.cjs",
  }),
);
for (const file of runtimeFiles) await cp(join("dist", file), join(app, file), { recursive: true });
await cp("../LICENSE", join(app, "LICENSE"));

// Multi-resolution PNG icon matching the in-app monitor mark.
function be(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}
function chunk(type, data) {
  const b = Buffer.concat([Buffer.from(type), data]);
  return Buffer.concat([be(data.length), b, be(crc32(b))]);
}
function png(n) {
  const data = Buffer.alloc(n * (1 + 4 * n));
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const a = ((x + 0.5) * 32) / n,
        b = ((y + 0.5) * 32) / n;
      data.set(mark(a, b), y * (1 + 4 * n) + 1 + x * 4);
    }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([be(n), be(n), Buffer.from([8, 6, 0, 0, 0])])),
    chunk("IDAT", deflateSync(data)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const sizes = [16, 24, 32, 48, 64, 128, 256],
  images = sizes.map(png),
  header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
images.forEach((image, i) => {
  const at = 6 + i * 16;
  header[at] = header[at + 1] = sizes[i] % 256;
  header.writeUInt16LE(1, at + 4);
  header.writeUInt16LE(32, at + 6);
  header.writeUInt32LE(image.length, at + 8);
  header.writeUInt32LE(offset, at + 12);
  offset += image.length;
});
await writeFile("dist/icon.ico", Buffer.concat([header, ...images]));

const cli = require.resolve("electron-builder/cli.js");
process.env.ELECTRON_BUILDER_CACHE ||= resolve("node_modules/.cache");
// Use the official compiler directly. The bundled .cmd wrapper mangles quoted -X arguments.
const builder = createRequire(createRequire(cli).resolve("app-builder-lib/package.json"));
const { downloadBuilderToolset } = builder("./out/util/electronGet.js");
const { nsisChecksums } = builder("./out/toolsets/windows.js");
const nsis = "1.2.1";
const bundle = await downloadBuilderToolset({
  releaseName: "nsis@" + nsis,
  filenameWithExt: "nsis-bundle-3.12.tar.gz",
  checksums: nsisChecksums[nsis],
});
process.env.ELECTRON_BUILDER_NSIS_DIR = join(bundle, "windows");
process.env.ELECTRON_BUILDER_NSIS_RESOURCES_DIR = bundle;
const config = {
  appId: "com.vpsagentgateway.desktop",
  productName,
  directories: { app, output },
  electronVersion: pkg.devDependencies.electron,
  electronDist: resolve("node_modules/electron/dist"),
  files: [
    ...runtimeFiles.map((file) => (file === "ui" ? "ui/**/*" : file)),
    "LICENSE",
    "package.json",
    "!node_modules/**",
  ],
  npmRebuild: false,
  asar: false,
  afterPack: "./windows-resources.mjs",
  toolsets: { nsis },
  win: {
    icon: resolve("dist/icon.ico"),
    signAndEditExecutable: false,
    target: [
      { target: "nsis", arch: ["x64"] },
      { target: "dir", arch: ["x64"] },
    ],
  },
  nsis: {
    artifactName: productName + " Setup " + version + ".exe",
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    packElevateHelper: false,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: productName,
    uninstallDisplayName: productName,
  },
};
await writeFile("dist/builder.json", JSON.stringify(config));
execFileSync(
  process.execPath,
  [cli, "--config", "dist/builder.json", "--win", "--x64", "--publish", "never"],
  { stdio: "inherit" },
);
const filename = config.nsis.artifactName;
const setup = join(output, filename);
await stat(setup + ".blockmap");
const hash = createHash("sha256")
  .update(await readFile(setup))
  .digest("hex");
await writeFile(setup + ".sha256", hash + "  " + filename + "\n");

// Remove stale installer artifacts from previous versions while leaving logs and manual files intact.
const currentArtifacts = new Set([filename, filename + ".blockmap", filename + ".sha256"]);
const escapedProduct = productName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const installerPattern = new RegExp(`^${escapedProduct} Setup .+\\.exe(?:\\.blockmap|\\.sha256)?$`);
for (const entry of await readdir(output, { withFileTypes: true })) {
  if (entry.isFile() && installerPattern.test(entry.name) && !currentArtifacts.has(entry.name)) {
    await rm(join(output, entry.name), { force: true });
  }
}

console.log(filename, hash);
