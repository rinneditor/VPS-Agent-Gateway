import { createHash } from "node:crypto";
import { chmod, readFile } from "node:fs/promises";
import { build } from "esbuild";

const { version } = JSON.parse(await readFile("package.json", "utf8"));
const base = {
  entryPoints: ["src/cli/main.ts"],
  outfile: "dist/vag.mjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: true,
  banner: { js: "#!/usr/bin/env node" },
};
const snapshot = await build({ ...base, write: false });
const id = createHash("sha256").update(snapshot.outputFiles[0].contents).update(version).digest("hex").slice(0, 16);
await build({ ...base, define: { __VAG_VERSION__: JSON.stringify(version), __VAG_BUILD__: JSON.stringify(id) } });
await chmod("dist/vag.mjs", 0o755);
