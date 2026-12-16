import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rmdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { check, Fault, privateRoot } from "./store";

const run = promisify(execFile);
export function keyLabel(value: unknown): asserts value is string {
  check(typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(value), "KEY_NAME");
}
export async function generateKey(name: string, root = join(homedir(), ".ssh")) {
  keyLabel(name);
  const path = join(root, "id_ed25519_" + name);
  let temp: string | undefined;
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const dir = await lstat(root);
    check(
      dir.isDirectory() &&
        !dir.isSymbolicLink() &&
        (await realpath(root)).toLowerCase() === resolve(root).toLowerCase(),
      "KEY_DIR",
    );
    for (const file of [path, path + ".pub"]) {
      const entry = await lstat(file).catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
      check(!entry, "KEY_EXISTS");
    }
    temp = await mkdtemp(join(root, ".vag-key-"));
    privateRoot(temp);
    const key = join(temp, "identity");
    const win = process.platform === "win32";
    const tool = win
      ? join(process.env.SystemRoot!, "System32/OpenSSH/ssh-keygen.exe")
      : "/usr/bin/ssh-keygen";
    const options = { windowsHide: true, timeout: 15000, maxBuffer: 4096 };
    await run(tool, ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", key], options);
    if (win) {
      await run(
        join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          [
            "$ErrorActionPreference='Stop'",
            "$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User",
            "$path=$env:VAG_NEW_IDENTITY",
            "$acl=[Security.AccessControl.FileSecurity]::new()",
            "$acl.SetAccessRuleProtection($true,$false)",
            "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow'))",
            "[IO.File]::SetAccessControl($path,$acl)",
            "$a=[IO.File]::GetAccessControl($path)",
            "$rules=$a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])",
            "if(!$a.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid){exit 1}",
          ].join(";"),
        ],
        { ...options, env: { ...process.env, VAG_NEW_IDENTITY: key } },
      );
    } else check(((await lstat(key)).mode & 0o077) === 0, "KEY_DIR");
    const publicKey = (await readFile(key + ".pub", "utf8")).trim();
    const [algorithm, encoded, comment, ...extra] = publicKey.split(/\s+/);
    check(
      algorithm === "ssh-ed25519" &&
        comment === name &&
        !extra.length &&
        Buffer.from(encoded, "base64").length === 51,
      "KEY_GENERATE",
    );
    const fingerprint =
      "SHA256:" +
      createHash("sha256").update(Buffer.from(encoded, "base64")).digest("base64").replace(/=+$/, "");
    // Hard links preserve the private ACL and fail atomically if a destination exists.
    await link(key + ".pub", path + ".pub");
    try {
      await link(key, path);
    } catch (e) {
      const staged = await lstat(key + ".pub", { bigint: true }),
        published = await lstat(path + ".pub", { bigint: true });
      if (staged.dev === published.dev && staged.ino === published.ino) await unlink(path + ".pub");
      throw e;
    }
    return { path, publicKey, fingerprint };
  } catch (e) {
    if (e instanceof Fault) throw e;
    throw new Fault((e as NodeJS.ErrnoException).code === "EEXIST" ? "KEY_EXISTS" : "KEY_GENERATE");
  } finally {
    if (temp) {
      for (const item of ["identity", "identity.pub"]) await unlink(join(temp, item)).catch(() => {});
      await rmdir(temp).catch(() => {});
    }
  }
}
