import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const scratch = await mkdtemp(join(process.env.VAG_TEST_TMP ?? tmpdir(), "vag-tests-"));
try {
  const tests = (await readdir("tests")).filter((name) => name.endsWith(".test.ts"));
  if (tests.length === 0) throw new Error("No test files found");
  await build({
    entryPoints: {
      ...Object.fromEntries(tests.map(name => [name.replace(/\.ts$/, ""), join("tests", name)])),
      "vag-test-cli": "src/cli/main.ts",
    },
    outdir: scratch,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
  });
  process.exitCode = await new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ["--test", ...tests.map((name) =>
      join(scratch, name.replace(/\.ts$/, ".mjs")))], {
      env: { ...process.env, VAG_TEST_TMP: scratch },
      stdio: "inherit",
    });
    proc.once("error", reject);
    proc.once("exit", (code) => resolve(code ?? 1));
  });
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
