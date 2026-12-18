import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GatewayError } from "./guard.js";
import { pairId, validPairRequest, CLIENT_SCOPES } from "../sdk/protocol.js";
import type { ClientScope, PairResponse, ActiveGrant, RevokedGrant } from "../sdk/protocol.js";

export interface Grant extends Omit<PairResponse, "token"> {
  digest: string; label: string; issuedAt: number; state: "pending" | "active" | "revoked";
}
interface Ledger { version: 1; nodeId: string; grants: Grant[] }
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export function fail(code: string, retry?: number): never {
  throw new GatewayError(retry ? 429 : 403, code, "Client authorization could not be completed.", retry);
}
export function privatePath(path: string, type: "dir" | "file" | "socket") {
  const st = lstatSync(path);
  if (type === "dir" ? !st.isDirectory() : type === "socket" ? !st.isSocket() : !st.isFile() || st.nlink !== 1)
    fail("PAIR_FORBIDDEN");
  if (process.platform !== "win32" && (st.uid !== process.getuid!() ||
      (st.mode & 0o777) !== (type === "dir" ? 0o700 : 0o600) || realpathSync(path) !== path)) fail("PAIR_FORBIDDEN");
}
function read(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  privatePath(path, "file");
  return readFileSync(path, "utf8");
}
function atomic(path: string, text: string) {
  const temp = path + "." + randomUUID();
  const fd = openSync(temp, "wx", 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
  if (process.platform !== "win32") {
    const parent = openSync(dirname(path), "r");
    try { fsyncSync(parent); } finally { closeSync(parent); }
  }
}
export function ensurePrivate(dir: string) {
  if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
  privatePath(dir, "dir");
}
function validLedger(data: Ledger) {
  return data.version === 1 && pairId(data.nodeId) && Array.isArray(data.grants) &&
    new Set(data.grants.map(g => g.grantId)).size === data.grants.length &&
    data.grants.every(g => g.version === 1 && g.nodeId === data.nodeId && pairId(g.grantId) &&
      pairId(g.clientId) && pairId(g.requestId) && /^[a-f0-9]{64}$/.test(g.digest) &&
      typeof g.label === "string" && ["pending", "active", "revoked"].includes(g.state) &&
      [g.issuedAt, g.activateBy, g.expiresAt].every(Number.isSafeInteger) && g.issuedAt < g.activateBy &&
      g.activateBy <= g.expiresAt && Array.isArray(g.scopes) && g.scopes.length &&
      g.scopes.every(s => CLIENT_SCOPES.includes(s)));
}

// All transitions are synchronous, serialized by the serving event loop. A separate
// checkpoint makes a restored data directory fail closed instead of reviving grants.
export class Grants {
  #data: Ledger;
  #broken = false;
  #attempts: number[] = [];
  #watch = new Map<string, Set<AbortController>>();
  readonly file: string;
  constructor(dir: string, readonly checkpoint: string, readonly scopes: readonly ClientScope[] = ["node:read"],
      readonly now = Date.now) {
    ensurePrivate(dir);
    ensurePrivate(dirname(checkpoint));
    this.file = join(dir, "grants.json");
    const text = read(this.file), anchor = read(checkpoint);
    if (text === undefined && anchor === undefined) {
      this.#data = { version: 1, nodeId: randomUUID(), grants: [] };
      this.#save([]);
    } else {
      if (!text || hash(text) !== anchor) fail("PAIR_STORAGE");
      this.#data = JSON.parse(text);
      if (!validLedger(this.#data)) fail("PAIR_STORAGE");
      this.#attempts = this.#data.grants.map(g => g.issuedAt).filter(t => t > now() - 60000);
    }
  }
  get nodeId() { return this.#data.nodeId; }
  #save(grants: Grant[]) {
    if (this.#broken) fail("PAIR_STORAGE");
    const next = { ...this.#data, grants };
    const text = JSON.stringify(next);
    try {
      privatePath(dirname(this.file), "dir");
      privatePath(dirname(this.checkpoint), "dir");
      if (lstatSync(this.file, { throwIfNoEntry: false }) || lstatSync(this.checkpoint, { throwIfNoEntry: false })) {
        const previous = read(this.file);
        if (!previous || previous !== JSON.stringify(this.#data) || hash(previous) !== read(this.checkpoint)) fail("PAIR_STORAGE");
      } else if (this.#data.grants.length) fail("PAIR_STORAGE");
      atomic(this.file, text);
      atomic(this.checkpoint, hash(text));
      this.#data = next;
    } catch {
      this.#broken = true;
      for (const id of this.#watch.keys()) this.#stop(id);
      fail("PAIR_STORAGE");
    }
  }
  #expired(g: Grant) {
    return this.now() >= (g.state === "pending" ? g.activateBy : g.expiresAt);
  }
  pair(input: unknown): PairResponse {
    if (!validPairRequest(input)) fail("PAIR_INVALID");
    if (!this.scopes.length) fail("PAIR_DISABLED");
    if (input.expectedNodeId && input.expectedNodeId !== this.nodeId) fail("PAIR_NODE_CHANGED");
    const now = this.now();
    const previous = this.#data.grants.find(g => g.clientId === input.clientId && g.requestId === input.requestId);
    if (previous) {
      if (previous.state === "pending" && !this.#expired(previous))
        fail("PAIR_PENDING", Math.ceil((previous.activateBy - now) / 1000));
      fail("PAIR_EXPIRED");
    }
    const scopes = input.scopes.filter(s => this.scopes.includes(s));
    if (!scopes.length) fail("PAIR_FORBIDDEN");
    this.#attempts = this.#attempts.filter(t => t > now - 60000);
    if (this.#attempts.length >= 10) fail("PAIR_RATE_LIMIT", Math.ceil((this.#attempts[0]! + 60000 - now) / 1000));
    this.#attempts.push(now);
    const token = randomBytes(32).toString("base64url");
    const fields = { version: 1 as const, nodeId: this.nodeId, grantId: randomUUID(), requestId: input.requestId,
      clientId: input.clientId, scopes, activateBy: now + 120000, expiresAt: now + 90 * 86400000 };
    this.#save([...this.#data.grants, { ...fields, label: input.label, issuedAt: now, digest: hash(token), state: "pending" }]);
    return { ...fields, token };
  }
  usable(g: Grant) {
    return !this.#broken && this.#data.grants.includes(g) && g.state !== "revoked" && !this.#expired(g);
  }
  authenticate(digest: Buffer) {
    if (this.#broken) return;
    let match: Grant | undefined;
    for (const g of this.#data.grants) {
      if (timingSafeEqual(Buffer.from(g.digest, "hex"), digest) && g.state !== "revoked" && !this.#expired(g) &&
          g.scopes.every(s => this.scopes.includes(s))) match = g;
    }
    return match;
  }
  activate(grant: Grant, body: unknown): ActiveGrant {
    const g = this.#data.grants.find(x => x.grantId === grant.grantId);
    if (this.#broken || !g || g.state === "revoked" || this.#expired(g)) fail("PAIR_EXPIRED");
    const b = body as Record<string, unknown>;
    if (!b || b.nodeId !== this.nodeId) fail("PAIR_NODE_CHANGED");
    if (b.requestId !== g.requestId || b.grantId !== g.grantId || Object.keys(b).length !== 3) fail("PAIR_FORBIDDEN");
    if (g.state !== "active") this.#save(this.#data.grants.map(x => x === g ? { ...g, state: "active" } : x));
    return { nodeId: this.nodeId, grantId: g.grantId, scopes: g.scopes, expiresAt: g.expiresAt, state: "active" };
  }
  list() {
    return this.#data.grants.map(g => {
      const { grantId, label, scopes, state, issuedAt, expiresAt, activateBy } = g;
      return { grantId, label, scopes, state: state !== "revoked" && this.#expired(g) ? "expired" : state,
        issuedAt, expiresAt, activateBy };
    });
  }
  watch(g: Grant, controller: AbortController) {
    const set = this.#watch.get(g.grantId) ?? new Set<AbortController>();
    this.#watch.set(g.grantId, set);
    set.add(controller);
    let timer: NodeJS.Timeout;
    const tick = () => {
      if (this.#expired(g)) controller.abort("expired");
      else timer = setTimeout(tick, Math.min(86400000, g.expiresAt - this.now())).unref();
    };
    tick();
    return () => {
      clearTimeout(timer);
      set.delete(controller);
      if (!set.size) this.#watch.delete(g.grantId);
    };
  }
  #stop(id: string) {
    for (const controller of this.#watch.get(id) ?? []) controller.abort("revoked");
  }
  revoke(grantId: string): RevokedGrant {
    const g = this.#data.grants.find(x => x.grantId === grantId);
    if (!g) fail("PAIR_FORBIDDEN");
    if (g.state !== "revoked") this.#save(this.#data.grants.map(x => x === g ? { ...x, state: "revoked" } : x));
    this.#stop(grantId);
    return { grantId, state: "revoked" };
  }
  revokeAll() {
    this.#save(this.#data.grants.map(g => ({ ...g, state: "revoked" })));
    for (const id of this.#watch.keys()) this.#stop(id);
    return { state: "revoked" };
  }
}
