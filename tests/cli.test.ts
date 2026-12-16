import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { scratch } from "./fixtures.js";

const cli = fileURLToPath(new URL("./vag-test-cli.mjs", import.meta.url));
const exec = promisify(execFile);
const rotate = (args: string[]) => exec(process.execPath, [cli, "token", "rotate", ...args]);

test("vag desktop status returns a single JSON object without values from credential variables", async () => {
  const sensitive = { VAG_TOKEN: "fixture-server-secret", CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth-secret",
    PASSWORD: "fixture-password", EMAIL: "fixture-only@example.invalid", COOKIE: "fixture-cookie" };
  const { stdout, stderr } = await exec(process.execPath, [cli, "desktop", "status", "--json"],
    { env: { ...process.env, ...sensitive } });
  assert.equal(stderr, "");
  assert.equal(stdout.trim().split("\n").length, 1);
  const decoded = JSON.parse(stdout);
  assert.equal(decoded.protocol, "rdp");
  assert.equal(decoded.listenHost, "127.0.0.1");
  assert.equal(decoded.port, 3389);
  assert.equal(decoded.ready, decoded.status === "ready");
  if (process.platform !== "linux") assert.equal(decoded.status, "unconfigured");
  assert.ok(Object.values(sensitive).every(value => !stdout.includes(value)));
});

test("vag token rotate preserves env settings and changes credentials without printing them", async (t) => {
  const home = await scratch(t);
  const env = join(home, "custom.env");
  const original = "fixture-old-value";
  const prefix = "# fixture\r\nVAG_TZ=UTC\r\n";
  const suffix = "VAG_MAX_GLOBAL_RUNS=2\r\n# keep this final line";
  await writeFile(env, prefix + "VAG_TOKEN=" + original + "\r\n" + suffix, { mode: 0o644 });
  const result = await rotate(["--home", home, "--env-file", env]);
  const text = await readFile(env, "utf8");
  const match = /^VAG_TOKEN=([A-Za-z0-9_-]{43})\r$/m.exec(text);
  assert.ok(match?.[1], "expected a 32-byte base64url token");
  const token = match[1];
  assert.ok(text === prefix + "VAG_TOKEN=" + token + "\r\n" + suffix, "other env lines and endings were preserved");
  assert.ok(!result.stdout.includes(original) && !result.stdout.includes(token));
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /Restart vag\.service/);
  assert.deepEqual(await readdir(home), ["custom.env"]);
  if (process.platform !== "win32") assert.equal((await lstat(env)).mode & 0o777, 0o600);

  const defaultEnv = join(home, "env");
  await writeFile(defaultEnv, "VAG_TZ=UTC");
  await rotate(["--home", home]);
  assert.ok(/^VAG_TZ=UTC\nVAG_TOKEN=[A-Za-z0-9_-]{43}\n$/.test(await readFile(defaultEnv, "utf8")));
  const appended = await readFile(defaultEnv, "utf8");
  await rotate(["--home", home]);
  assert.ok(await readFile(defaultEnv, "utf8") !== appended, "rerunning rotate generates a different token");
});

test("vag token rotate fails closed on symlink files and parents", async (t) => {
  const home = await scratch(t);
  const directory = join(home, "other-directory");
  await mkdir(directory);
  const real = join(directory, "actual");
  const link = join(home, "env");
  await writeFile(real, "VAG_TZ=UTC\n");
  if (process.platform === "win32") await symlink(directory, link, "junction");
  else await symlink(real, link, "file");
  await assert.rejects(rotate(["--home", home]), { code: 1, stderr: /regular environment file/ });
  assert.ok((await lstat(link)).isSymbolicLink());
  const aliased = join(home, "aliased");
  await symlink(directory, aliased, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(rotate(["--env-file", join(aliased, "actual")]), { code: 1, stderr: /without symbolic links/ });
  assert.equal(await readFile(real, "utf8"), "VAG_TZ=UTC\n");
});
