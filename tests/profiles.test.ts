import assert from "node:assert/strict";
import { lstat, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ensureAntigravityState, ProfileStore, validateProfileId } from "../src/security/profiles.js";
import { scratch } from "./fixtures.js";

function linkDir(target: string, link: string) {
  return symlink(target, link, process.platform === "win32" ? "junction" : "dir");
}

test("profile IDs reject traversal, separators and reserved names", () => {
  for (const id of ["../x", "a/b", "a\\b", "con", "PrN", "COM1", "lpt9", "a".repeat(65), "-a", ""]) {
    assert.throws(() => validateProfileId(id), { code: "INVALID_PROFILE_ID" }, id);
  }
  assert.equal(validateProfileId("work_A-2"), "work_A-2");
});

test("profiles isolate credential homes and preserve existing credentials on retry", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  const a = await store.create("alpha", "codex");
  await store.create("beta", "codex");
  const alpha = await store.get("alpha");
  const beta = await store.get("beta");
  const auth = join(alpha.home, ".codex", "auth.json");
  await writeFile(auth, '{"test":"profile only"}', { mode: 0o600 });
  assert.deepEqual(await store.create("alpha", "codex"), a);
  assert.equal(await readFile(auth, "utf8"), '{"test":"profile only"}');
  await assert.rejects(readFile(join(beta.home, ".codex", "auth.json")), { code: "ENOENT" });
  await assert.rejects(store.create("alpha", "claude-code"), { code: "PROFILE_CLI_CONFLICT" });
  if (process.platform !== "win32") {
    assert.equal((await lstat(alpha.home)).mode & 0o777, 0o700);
    assert.equal((await lstat(join(alpha.root, "meta.json"))).mode & 0o777, 0o600);
  } else {
    await assert.rejects(store.get("ALPHA"), { code: "PROFILE_ID_CONFLICT" });
  }
  assert.deepEqual(await store.list(), ["alpha", "beta"]);
  await store.remove("alpha");
  await assert.rejects(store.get("alpha"), { code: "PROFILE_NOT_FOUND" });
  assert.equal((await store.get("beta")).id, "beta");
});

test("profile junctions or symlinks cannot alias another slot or redirect deletion", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("safe", "codex");
  const profile = await store.get("safe");
  await linkDir(profile.root, join(store.profilesRoot, "alias"));
  await assert.rejects(store.get("alias"), { code: "UNSAFE_PATH" });
  await assert.rejects(store.remove("alias"), { code: "UNSAFE_PATH" });
  assert.deepEqual(await store.list(), ["safe"]);
  assert.equal((await store.get("safe")).id, "safe");
});

test("workspaces resolve inside their root and only immediate real directories are listed", async (t) => {
  const root = await scratch(t);
  const store = await ProfileStore.open(root);
  const repo = join(store.workspacesRoot, "repo");
  await mkdir(join(repo, "sub"), { recursive: true });
  await writeFile(join(store.workspacesRoot, "notes.txt"), "test");
  await linkDir(root, join(store.workspacesRoot, "escape"));
  await linkDir(repo, join(store.workspacesRoot, "alias"));
  await linkDir(root, join(repo, "nested-link"));
  assert.deepEqual(await store.listWorkspaces(), ["repo"]);
  assert.equal(await store.resolveVpsWorkspace("repo/sub"), join(repo, "sub"));
  for (const name of ["../", "/tmp", "Z:\\repo", "repo/../repo", "escape", "alias", "repo/nested-link"]) {
    await assert.rejects(store.resolveVpsWorkspace(name), { code: "UNSAFE_PATH" }, name);
  }
});

test("the startup sweep removes only run and browser scratch directories of real profiles", async (t) => {
  const base = await scratch(t);
  const store = await ProfileStore.open(base);
  const record = await store.create("clean", "codex");
  const profile = await store.get(record.id);
  const foreign = join(base, "outside");
  await mkdir(foreign);
  const keep = join(foreign, "keep.txt");
  await writeFile(keep, "keep");
  await mkdir(join(profile.tmp, "run-orphan"));
  await mkdir(join(profile.tmp, "browser-orphan"));
  await mkdir(join(profile.tmp, "preserve"));
  await writeFile(join(profile.tmp, "run-note"), "keep");
  await linkDir(foreign, join(profile.tmp, "run-link"));
  await linkDir(foreign, join(profile.tmp, "browser-orphan", "nested-link"));
  const credential = join(profile.home, ".codex", "auth.json");
  await writeFile(credential, "fixture");
  await store.sweepStaleTemp();
  assert.deepEqual((await readdir(profile.tmp)).sort(), ["preserve", "run-link", "run-note"]);
  assert.equal(await readFile(keep, "utf8"), "keep");
  assert.equal(await readFile(credential, "utf8"), "fixture");
  assert.deepEqual(await store.create(record.id, record.cli), record);
});

test("profile logout is repeatable and only removes credentials of its CLI and the requested cache", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  for (const cli of ["claude-code", "codex", "antigravity"] as const) {
    const record = await store.create(cli, cli);
    const profile = await store.get(cli);
    const agy = cli === "antigravity" ? await ensureAntigravityState(profile) : undefined;
    const credentials = agy ? [join(agy, "antigravity-oauth-token"), join(agy, "antigravity-oauth-token.json.bak")]
      : cli === "claude-code" ? [join(profile.home, ".claude", ".credentials.json"), join(profile.home, ".claude.json")]
        : [join(profile.home, ".codex", "auth.json")];
    const state = agy ? join(agy, "settings.json") : join(profile.home, "session-history");
    for (const credential of credentials) await writeFile(credential, "fixture");
    await writeFile(state, "keep");
    await writeFile(join(profile.chrome, "cache-marker"), "fixture");
    await linkDir(profile.home, join(profile.chrome, "cache-link"));
    await store.logout(cli, false);
    for (const credential of credentials) await assert.rejects(lstat(credential), { code: "ENOENT" });
    assert.equal((await store.listWithBrowserCache()).find(slot => slot.id === cli)?.hasBrowserCache, true);
    await store.logout(cli, true);
    assert.deepEqual(await readdir(profile.chrome), []);
    assert.equal(await readFile(state, "utf8"), "keep");
    assert.deepEqual(await store.create(cli, cli), record);
    if (process.platform !== "win32") assert.equal((await lstat(profile.chrome)).mode & 0o777, 0o700);
  }
});
