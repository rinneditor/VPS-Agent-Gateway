import assert from "node:assert/strict";
import { mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { codexEntry } from "../src/runners/codex-entry.js";
import { detect } from "../src/runners/common.js";
import { scratch } from "./fixtures.js";

test("Codex follows only the recognized user wrapper and current npm link", {
  skip: process.platform !== "linux",
}, async t => {
  const home = await scratch(t);
  const local = join(home, ".local"), bin = join(local, "bin");
  const npm = "node_modules/@openai/codex/bin/codex.js";
  const real = join(bin, "codex-real");
  const exe = async (path: string, body = "exit 0") => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "#!/bin/sh\n" + body, { mode: 0o700 });
    return path;
  };
  await mkdir(bin, { recursive: true });
  assert.equal(await codexEntry(bin, home), "codex");
  const wrapper = await exe(join(home, "wrapper"), 'exec "$HOME/.local/bin/codex-real" "$@"');
  await symlink(wrapper, join(bin, "codex"));
  await symlink(wrapper, real);
  assert.equal(await codexEntry(bin, home), "codex");
  for (const dir of ["lib", "share/vag-cli/codex/1.2.3-temp"]) {
    const target = await exe(join(local, dir, npm));
    await unlink(real);
    await symlink(target, real);
    assert.equal(await codexEntry(bin, home), target);
  }
  await exe(join(home, "codex"));
  assert.equal(await codexEntry(home + delimiter + bin, home), "codex");
  await exe(wrapper, "exit 0");
  assert.equal(await codexEntry(bin, home), "codex");
});

test("probe distinguishes missing executable from wrapper exit 127", async t => {
  const probeHome = await scratch(t);
  for (const missing of [true, false]) {
    const result = await detect({ probeHome, execute(command) {
      assert.equal(command.env.HOME, probeHome);
      assert.equal(command.env.CODEX_HOME, join(probeHome, ".codex"));
      if (missing) throw Object.assign(new Error(), { code: "ENOENT" });
      return { done: Promise.resolve({ code: 127, signal: null }), stop: async () => {} };
    } }, "codex", "codex", true);
    assert.equal(result.unavailableReason, missing ? "not-found" : "probe-failed");
  }
});
