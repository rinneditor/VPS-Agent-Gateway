import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { GatewayError } from "../security/guard.js";
import { isMissing, profileKey } from "../security/profiles.js";

function unsafeEnvFile(): GatewayError {
  return new GatewayError(400, "UNSAFE_ENV_FILE", "Use a regular environment file in a directory without symbolic links.");
}

async function envFileStat(path: string): Promise<Stats | undefined> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw unsafeEnvFile();
    return stat;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function sameVersion(first: Stats | undefined, current: Stats | undefined): boolean {
  if (!first || !current) return first === current;
  return first.dev === current.dev && first.ino === current.ino && first.nlink === current.nlink &&
    first.size === current.size && first.mtimeMs === current.mtimeMs && first.ctimeMs === current.ctimeMs;
}

function replaceToken(contents: string, token: string): string {
  const hasBom = contents.startsWith("\uFEFF");
  const body = hasBom ? contents.slice(1) : contents;
  const line = "VAG_TOKEN=" + token;
  let found = false;
  const updated = body.replace(/^[ \t]*VAG_TOKEN[ \t]*=[^\r\n]*(\r\n|\n|\r|$)/gm, (_, ending: string) => {
    if (found) return "";
    found = true;
    return line + ending;
  });
  const newline = /\r\n|\n|\r/.exec(body)?.[0] ?? "\n";
  const prefix = hasBom ? "\uFEFF" : "";
  if (found) return prefix + updated;
  return prefix + body + (body && !/[\r\n]$/.test(body) ? newline : "") + line + newline;
}

export async function rotateToken(envFile: string): Promise<void> {
  const path = resolve(envFile);
  const parent = dirname(path);
  if (profileKey(await realpath(parent)) !== profileKey(parent)) throw unsafeEnvFile();
  const original = await envFileStat(path);
  const changed = () => new GatewayError(409, "ENV_FILE_CHANGED", "The environment file changed during rotation. Try again.");
  let contents = "";
  if (original) {
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!sameVersion(original, await file.stat())) throw changed();
      contents = await file.readFile("utf8");
    } finally { await file.close(); }
  }
  const tmp = join(parent, ".vag-env-" + randomBytes(12).toString("hex"));
  const file = await open(tmp, "wx", 0o600);
  try {
    try {
      if (process.platform !== "win32") await file.chmod(0o600);
      await file.writeFile(replaceToken(contents, randomBytes(32).toString("base64url")), "utf8");
      await file.sync();
    } finally { await file.close(); }
    if (profileKey(await realpath(parent)) !== profileKey(parent) || !sameVersion(original, await envFileStat(path))) {
      throw changed();
    }
    await rename(tmp, path);
  } finally {
    await unlink(tmp).catch((error: unknown) => { if (!isMissing(error)) throw error; });
  }
}
