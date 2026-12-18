import { constants } from "node:fs";
import { access, lstat, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, relative, sep } from "node:path";

// Match the paired links preserved by Desktop's agent-cli.py. Never restore
// the SSH user's HOME or source the wrapper in a slot.
export async function codexEntry(path: string, home = homedir()): Promise<string> {
  const local = join(home, ".local");
  const entry = join(local, "bin", "codex");
  const real = join(local, "bin", "codex-real");
  const dirs = path.split(delimiter);
  const index = dirs.indexOf(join(local, "bin"));
  if (index < 0) return "codex";
  try {
    if (!(await lstat(entry)).isSymbolicLink() || !(await lstat(real)).isSymbolicLink()) return "codex";
    for (const dir of dirs.slice(0, index)) {
      const file = join(dir, "codex");
      if (await access(file, constants.X_OK).then(() => true, () => false)) return "codex";
    }
    await access(entry, constants.X_OK);
    const wrapper = await stat(entry);
    if (!wrapper.isFile() || wrapper.uid !== process.getuid?.() || wrapper.size >= 65536 ||
        !(await readFile(entry, "utf8")).match(/\$(?:HOME|\{HOME\})\/\.local\/bin\/codex-real\b/)) return "codex";
    const target = await realpath(real);
    const npm = join("node_modules", "@openai", "codex", "bin", "codex.js");
    const managed = relative(join(local, "share", "vag-cli", "codex"), target).split(sep);
    if (target !== join(local, "lib", npm) &&
        !(managed.length === 6 && managed[0] !== ".." && managed.slice(1).join(sep) === npm)) return "codex";
    if (!(await stat(target)).isFile()) return "codex";
    await access(target, constants.X_OK);
    return target;
  } catch {
    return "codex";
  }
}
