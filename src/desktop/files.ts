import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { dirname, join, parse, relative, resolve, sep } from "node:path";
import { GatewayError } from "../security/guard.js";
import { isMissing, profileKey } from "../security/profiles.js";

function unsafePath(): GatewayError {
  return new GatewayError(400, "UNSAFE_DESKTOP_FILE", "Use regular desktop files and directories without symbolic links.");
}

function changedFile(): GatewayError {
  return new GatewayError(409, "DESKTOP_FILE_CHANGED", "A desktop configuration file changed during setup. Try again.");
}

export async function desktopDirectory(path: string, create = false): Promise<void> {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let current = root;
  for (const segment of relative(root, absolute).split(sep).filter(Boolean)) {
    current = join(current, segment);
    if (create) {
      await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink() || profileKey(await realpath(current)) !== profileKey(current)) {
      throw unsafePath();
    }
  }
}

async function fileStat(path: string): Promise<Stats | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw unsafePath();
    return info;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function sameVersion(a?: Stats, b?: Stats): boolean {
  if (!a || !b) return a === b;
  return a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

interface DesktopFile { path: string; contents?: Buffer; stat?: Stats }

export async function readDesktopFile(path: string): Promise<DesktopFile> {
  await desktopDirectory(dirname(path));
  const info = await fileStat(path);
  if (!info) return { path };
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameVersion(info, await handle.stat())) throw changedFile();
    const contents = await handle.readFile();
    if (!sameVersion(info, await handle.stat())) throw changedFile();
    return { path, contents, stat: info };
  } finally { await handle.close(); }
}

export async function writeDesktopFile(file: DesktopFile, contents: Buffer | string, mode: number,
  firstBackup = false): Promise<void> {
  const parent = dirname(file.path);
  await desktopDirectory(parent);
  const tmp = join(parent, ".vag-desktop-" + randomBytes(12).toString("hex"));
  const handle = await open(tmp, "wx", mode);
  try {
    try {
      if (process.platform !== "win32") await handle.chmod(mode);
      await handle.writeFile(contents);
      await handle.sync();
    } finally { await handle.close(); }
    await desktopDirectory(parent);
    if (!sameVersion(file.stat, await fileStat(file.path))) throw changedFile();
    if (firstBackup) await link(tmp, file.path);
    else await rename(tmp, file.path);
  } finally {
    await unlink(tmp).catch((error: unknown) => { if (!isMissing(error)) throw error; });
  }
}
