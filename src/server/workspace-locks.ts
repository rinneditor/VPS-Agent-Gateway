import { dirname, isAbsolute, relative, sep } from "node:path";
import { workspaceIdentity } from "./native-request.js";
import { unavailable } from "../runners/native.js";

interface Tree { root: string; ids: string[] }
function within(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}
function overlaps(a: Tree, b: Tree) {
  return within(a.root, b.root) || within(b.root, a.root) ||
    a.ids.includes(b.ids[0]!) || b.ids.includes(a.ids[0]!);
}

export class WorkspaceLocks {
  readonly #held = new Set<Tree>();
  constructor(readonly boundary: string) {}
  async identify(root: string): Promise<Tree> {
    if (!within(this.boundary, root) || root === this.boundary) throw unavailable("BINDING_CHANGED");
    const ids: string[] = [];
    for (let dir = root; dir !== this.boundary; dir = dirname(dir)) {
      if (dir === dirname(dir)) throw unavailable("BINDING_CHANGED");
      ids.push(await workspaceIdentity(dir));
    }
    return { root, ids };
  }
  acquire(tree: Tree) {
    for (const other of this.#held) if (overlaps(tree, other)) throw unavailable("WORKSPACE_BUSY");
    this.#held.add(tree);
    return () => { this.#held.delete(tree); };
  }
  async recheck(tree: Tree, root: string) {
    const current = await this.identify(root);
    if (root !== tree.root || current.ids.join("/") !== tree.ids.join("/")) throw unavailable("BINDING_CHANGED");
  }
}
