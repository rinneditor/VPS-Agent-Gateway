import { codexTurn } from "../runners/native-codex.js";
import { codexControl } from "../runners/codex-control.js";
import { ReapedLaunchError } from "../runners/isolated-native.js";
import { accountRelay } from "../runners/isolated-account.js";
import type { RelayTarget } from "../runners/api-relay.js";
import { accountPermitted, requireAccount, type AccountHost } from "./account-roles.js";
import { apiPermitted, checkApiBinding, checkApiTarget, ownedApi, type ApiHost } from "./api-roles.js";
import { claudeChannel } from "../runners/native-claude.js";
import { randomUUID, createHash } from "node:crypto";
import type { Duplex } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { NATIVE_CHANNEL, type NativeCreate, type NativeLease, type NativeReply, type NativeStart,
  type GuardPolicySummary, type NativeCapabilities } from "../sdk/protocol.js";
import type { Grant, Grants } from "../security/grants.js";
import { GatewayError, ProfileConcurrencyGuard, redactSecrets } from "../security/guard.js";
import { profileKey, readCodexApi, type ProfileStore } from "../security/profiles.js";
import { capabilities, unavailable, nativeArgs, verifyNative, type ManagedNative, type NativeContext,
  type NativeHost, type NativeTarget } from "../runners/native.js";
import { WorkspaceLocks } from "./workspace-locks.js";
import { fields, parseNative, parseStart, targetFor } from "./native-request.js";

type Result = "failed" | "aborted" | "completed" | "released";
interface Pending {
  type: "approval" | "question"; options: string[]; expiresAt: number;
  resolve(value: NativeReply): void; reject(error: Error): void; timer: NodeJS.Timeout;
}
interface Entry {
  control?: ReturnType<typeof codexControl>;
  recheck(): Promise<void>; grant: Grant; view: NativeLease; signature: string; input: NativeCreate; target: NativeTarget; hard: number;
  filters?: ReturnType<typeof claudeChannel>; stop: AbortController; detach: () => void; free: () => void;
  resume?: () => void; socket?: Duplex; response?: ServerResponse; opening?: Promise<ManagedNative>; child?: ManagedNative;
  cleanup?: Promise<void>; timer?: NodeJS.Timeout; pending: Map<string, Pending>;
  authDigest?: string; binding: string; features: string[]; toolFailed?: boolean;
}
export interface NativeOptions {
  standard?: boolean; accountHost?: AccountHost; apiHost?: ApiHost; hasWorkspaces?: boolean;
  grants: Grants; host: NativeHost; profiles: ProfileStore; guard: ProfileConcurrencyGuard;
  policy: GuardPolicySummary; allowedProfile(id: string): boolean; allowedWorkspace(id: string): boolean;
  busy(key: string): boolean; now?: () => number;
}
function denied(): never { throw unavailable("PAIR_FORBIDDEN", 403); }
function stale(): never { throw unavailable("INTERACTION_STALE"); }
function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(unavailable("CLEANUP_UNCONFIRMED")), ms).unref();
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

export class NativeLeases {
  readonly bootId = randomUUID();
  readonly #entries = new Map<string, Entry>();
  readonly #authDigests = new Set<string>();
  readonly #roles = new Set<string>();
  readonly #workspaces: WorkspaceLocks;
  readonly #now: () => number;
  #closed = false;
  constructor(readonly options: NativeOptions) {
    this.#now = options.now ?? Date.now;
    this.#workspaces = new WorkspaceLocks(options.profiles.workspacesRoot);
  }
  permitted(g?: Grant): g is Grant {
    return !!g && g.state === "active" && this.options.grants.usable(g) &&
      g.scopes.includes("node:read") && g.scopes.includes("native:use") &&
      (!this.options.standard || !!this.options.hasWorkspaces || this.#canUseRole(g));
  }
  #canUseRole(g: Grant) {
    return g.scopes.includes("runs:use") && (!this.options.standard ||
      accountPermitted(this.options.accountHost, g, "runs:use") || apiPermitted(this.options.apiHost, g));
  }
  async capabilities(g: Grant): Promise<NativeCapabilities> {
    if (!this.permitted(g)) denied();
    const adapters = await bounded(capabilities(this.options.host, this.#canUseRole(g)), 5000)
      .catch(() => { throw unavailable(); });
    for (const a of adapters) {
      if (!this.options.standard || !a.available || a.cli !== "codex") continue;
      if (a.remotePart === "role") {
        a.features.push("workspace-root-sha256");
        if (accountPermitted(this.options.accountHost, g, "runs:use")) a.features.push("account-revision");
        if (apiPermitted(this.options.apiHost, g)) a.features.push("api-revision");
      } else a.features.push("workspace-mount-v1");
    }
    return { nodeId: g.nodeId, bootId: this.bootId, version: 1, adapters };
  }
  async #role(g: Grant, r: NativeCreate, signal: AbortSignal, launch = false): Promise<RelayTarget | undefined> {
    if (r.remotePart !== "role") return;
    if (!this.#canUseRole(g) || (r.apiRevision === undefined && !this.options.allowedProfile(r.profileId))) denied();
    if (this.options.standard && !r.workspaceRootDigest) throw unavailable("BINDING_CHANGED");
    if (r.apiRevision !== undefined && !apiPermitted(this.options.apiHost, g)) denied();
    const profile = await this.options.profiles.get(r.profileId);
    if (profile.cli !== r.cli || profile.instanceId !== r.profileInstanceId) throw unavailable("BINDING_CHANGED");
    if (r.apiRevision !== undefined) {
      const api = await ownedApi(profile, g, this.options.apiHost);
      checkApiBinding(profile, api, { instanceId: r.profileInstanceId, revision: r.apiRevision });
      checkApiTarget(api, this.options.apiHost!);
      return launch ? { baseUrl: api.baseUrl, apiKey: api.apiKey, model: api.model } : undefined;
    }
    if (profile.cli === "codex" && await readCodexApi(profile)) denied();
    if (this.options.standard || this.options.accountHost || r.accountRevision !== undefined) {
      if (!accountPermitted(this.options.accountHost, g, "runs:use")) denied();
      if (!r.accountRevision) throw unavailable("BINDING_CHANGED");
      await requireAccount(this.options.accountHost!, profile,
        { instanceId: r.profileInstanceId, revision: r.accountRevision }, signal);
      if (launch) return accountRelay(profile, r.accountRevision);
    }
  }
  occupied(key: string) { return this.#roles.has(key); }
  async lockWorkspace(root: string, workspace: string) {
    const tree = await this.#workspaces.identify(root);
    const unlock = this.#workspaces.acquire(tree);
    try {
      await this.#workspaces.recheck(tree, await this.options.profiles.resolveVpsWorkspace(workspace));
      return unlock;
    } catch (error) { unlock(); throw error; }
  }
  #key(g: Grant, id: string) { return g.grantId + ":" + id; }
  #get(g: Grant, id: string, lease?: string | string[], query = false) {
    if (!this.permitted(g)) denied();
    this.sweep();
    const e = this.#entries.get(this.#key(g, id));
    if (!e || (!query && lease !== e.view.leaseId)) throw unavailable("LEASE_EXPIRED", 404);
    return e;
  }
  #arm(e: Entry) {
    clearTimeout(e.timer);
    e.timer = setTimeout(() => this.sweep(), Math.max(1, e.view.expiresAt - this.#now())).unref();
  }
  sweep() {
    const now = this.#now();
    for (const [key, e] of this.#entries) {
      if (e.view.expiresAt > now) continue;
      if (!e.cleanup) void this.#finish(e, "failed", "LEASE_EXPIRED");
      else if (e.view.cleanupConfirmed) {
        this.#entries.delete(key);
        if (e.authDigest) this.#authDigests.delete(e.authDigest);
      }
    }
  }
  async create(g: Grant, data: unknown): Promise<NativeLease> {
    const r = parseNative(data);
    if (!this.permitted(g)) denied();
    if (r.bootId !== this.bootId || r.nodeId !== g.nodeId) throw unavailable("BINDING_CHANGED");
    if (r.remotePart === "role" ? !this.#canUseRole(g) || !r.apiRevision && !this.options.allowedProfile(r.profileId)
      : !this.options.allowedWorkspace(r.vpsWorkspace)) denied();
    const key = this.#key(g, r.runId);
    const signature = createHash("sha256").update(JSON.stringify(r, Object.keys(r).sort())).digest("hex");
    const existing = () => {
      const old = this.#entries.get(key);
      if (old && old.signature !== signature) throw unavailable("RUN_ID_CONFLICT");
      return old;
    };
    this.sweep();
    const old = existing();
    if (old) return { ...old.view };
    const cap = (await this.capabilities(g)).adapters.find(a => a.cli === r.cli && a.remotePart === r.remotePart);
    if (!cap?.available || !cap.permissions.includes(r.permissionMode)) throw unavailable(cap?.reason);
    await this.#role(g, r, AbortSignal.timeout(8000));
    const target = await targetFor(this.options.profiles, r);
    const tree = r.remotePart === "executor" ? await this.#workspaces.identify(target.root!) : undefined;
    const resource = r.remotePart === "role" ? profileKey(r.profileId) : tree!.ids[0]!;
    if (this.#closed || !this.permitted(g)) denied();
    const concurrent = existing();
    if (concurrent) return { ...concurrent.view };
    if (this.#entries.size >= 1024) throw new GatewayError(429, "GLOBAL_RUN_LIMIT", "Too many leases.", 10);
    const role = r.remotePart === "role";
    if (role && (this.#roles.has(resource) || this.options.busy(resource))) throw unavailable("PROFILE_BUSY");
    const unlock = tree ? this.#workspaces.acquire(tree) : () => this.#roles.delete(resource);
    const authDigest = r.cli === "codex" && r.remotePart === "executor" ? r.execAuthDigest : undefined;
    let release: () => void;
    try {
      if (authDigest && (authDigest === g.digest || this.#authDigests.has(authDigest))) denied();
      release = this.options.guard.enter(role ? resource : "native:" + resource, "run");
      if (role) this.#roles.add(resource);
    } catch (error) { unlock(); throw error; }
    if (authDigest) this.#authDigests.add(authDigest);
    const now = this.#now(), hard = now + r.timeoutSec * 1000;
    const view: NativeLease = { nodeId: g.nodeId, bootId: this.bootId, runId: r.runId, bindingId: r.bindingId,
      workspaceKey: target.workspaceKey, leaseId: randomUUID(), state: "prepared", lastSeq: 0, expiresAt: Math.min(hard, now + 30000) };
    const stop = new AbortController();
    const e: Entry = { grant: g, view, input: r, signature, target, hard, authDigest, stop, binding: r.bindingId,
      features: cap.features, pending: new Map(), detach: this.options.grants.watch(g, stop),
      recheck: async () => { if (tree) await this.#workspaces.recheck(tree, target.root!); },
      free: () => { release(); unlock(); } };
    this.#entries.set(key, e);
    if (stop.signal.aborted) {
      void this.#finish(e, "aborted", "AUTHORIZATION_ENDED");
      denied();
    }
    stop.signal.addEventListener("abort", () => void this.#finish(e, "aborted", "AUTHORIZATION_ENDED"), { once: true });
    this.#arm(e);
    return { ...view };
  }
  attach(g: Grant, req: IncomingMessage, socket: Duplex, head: Buffer) {
    const id = /^\/v1\/native\/leases\/([A-Za-z0-9_-]+)\/channel$/.exec(req.url ?? "")?.[1];
    if (!id || req.method !== "GET" || req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined ||
        req.headers.upgrade !== NATIVE_CHANNEL || req.headers["transfer-encoding"] || req.headers["content-length"] ||
        head.length > 65536 || this.#closed) denied();
    const e = this.#get(g, id, req.headers["x-vag-lease-id"]);
    if (e.view.state !== "prepared") throw unavailable("LEASE_EXPIRED");
    e.socket = socket;
    e.view.state = "attached";
    const lost = () => { if (!e.cleanup) void this.#finish(e, "failed", "CHANNEL_LOST"); };
    // No pre-ready application bytes are replayable. Control traffic is host-owned.
    const early = () => { socket.pause(); lost(); };
    socket.on("data", early);
    e.resume = () => { socket.pause(); socket.off("data", early); };
    if (head.length) { early(); throw unavailable("CHANNEL_LOST"); }
    socket.once("error", lost).once("end", lost).once("close", lost);
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: " + NATIVE_CHANNEL + "\r\n\r\n");

  }
  #emit(e: Entry, payload: object) {
    const res = e.response;
    if (!res || res.destroyed || res.writableEnded) return;
    const event = { ...payload, runId: e.view.runId, leaseId: e.view.leaseId, seq: e.view.lastSeq + 1 };
    const data = JSON.stringify(event);
    if (res.writableLength + Buffer.byteLength(data) > 1048576) {
      res.destroy();
      void this.#finish(e, "failed", "CHANNEL_LOST");
      return;
    }
    e.view.lastSeq++;
    res.write("event: " + (payload as { type: string }).type + "\ndata: " + data + "\n\n");
  }
  #context(e: Entry): NativeContext {
    return {
      signal: e.stop.signal,
      emit: event => {
        if (e.cleanup || e.view.state !== "running" || e.input.remotePart !== "role") return;
        if (event.type === "tool_result" && event.isError) e.toolFailed = true;
        this.#emit(e, event);
      },
      ask: (type, preview, options, ms = 30000) => new Promise((resolve, reject) => {
        if (e.cleanup || e.view.state !== "running" || e.input.remotePart !== "role" || e.pending.size >= 16 ||
          options.length > 32 || options.some(o => o.length > 256)) stale();
        const requestId = randomUUID(), expiresAt = Math.min(this.#now() + Math.max(1, ms), e.hard);
        const timer = setTimeout(() => {
          e.pending.delete(requestId);
          reject(unavailable("INTERACTION_STALE"));
        }, Math.max(1, expiresAt - this.#now())).unref();
        e.pending.set(requestId, { type, options, expiresAt, timer, resolve, reject });
        this.#emit(e, { type, requestId, bindingId: e.binding, preview: redactSecrets(preview).slice(0, 1024), options, expiresAt });
      }),
    };
  }
  #reply(e: Entry, data: unknown) {
    const r = fields(data, ["requestId", "decision", "answers"]);
    const pending = typeof r.requestId === "string" && e.pending.get(r.requestId);
    if (!pending || e.cleanup || pending.expiresAt <= this.#now() || Object.keys(r).length !== 2) stale();
    if (pending.type === "approval" ? r.decision !== "approve" && r.decision !== "deny" :
      !Array.isArray(r.answers) || !r.answers.length || r.answers.length > 32 ||
      r.answers.some(a => typeof a !== "string" || a.length > 2048 || (pending.options.length && !pending.options.includes(a)))) stale();
    e.pending.delete(r.requestId as string);
    clearTimeout(pending.timer);
    pending.resolve(r as NativeReply);
    return { accepted: true };
  }
  async #launch(e: Entry, input: NativeStart) {
    const r = e.input, signal = e.stop.signal, socket = e.socket!;
    try {
      const current = await targetFor(this.options.profiles, r).catch(() => { throw unavailable("BINDING_CHANGED"); });
      await e.recheck();
      if (JSON.stringify(current) !== JSON.stringify(e.target)) throw unavailable("BINDING_CHANGED");
      const relay = await this.#role(e.grant, r, signal, true);
      signal.throwIfAborted();
      e.opening = this.options.host.launch({ cli: r.cli, part: r.remotePart, args: nativeArgs(r), target: current,
        mode: r.permissionMode, signal, leaseId: e.view.leaseId, relay });
      const child = e.child = await e.opening;
      const lost = () => { if (!e.cleanup) void this.#finish(e, "failed", "CHANNEL_LOST"); };
      child.channel.on("error", lost).once("close", lost).once("end", lost);
      void child.exited.then(lost, lost);
      signal.throwIfAborted();
      const premature = () => { child.channel.pause(); lost(); };
      if (child.codexControl) {
        if (r.cli !== "codex" || r.remotePart !== "role" || !r.workspaceRootDigest || !input.execAuth)
          throw unavailable("ISOLATION_UNAVAILABLE");
        e.resume?.();
        e.control = codexControl(child.channel, socket, input.execAuth, lost);
      } else child.channel.on("data", premature);
      const { env, tools } = await verifyNative(child, r, current, e.view.leaseId, signal, input.execAuth);
      const latest = await targetFor(this.options.profiles, r).catch(() => { throw unavailable("BINDING_CHANGED"); });
      await e.recheck();
      if (JSON.stringify(latest) !== JSON.stringify(e.target)) throw unavailable("BINDING_CHANGED");
      if (!this.permitted(e.grant) || e.cleanup || this.#closed || socket.destroyed || child.channel.destroyed)
        throw unavailable("CHANNEL_LOST");
      if (this.#now() >= e.view.expiresAt) throw unavailable("LEASE_EXPIRED");
      signal.throwIfAborted();
      if (!e.control) {
        child.channel.pause();
        child.channel.off("data", premature);
        e.resume?.();
      }
      if (e.control) e.control.promote();
      else if (r.cli === "claude-code") {
        const filters = e.filters = claudeChannel(r.permissionMode, tools);
        filters.requests.on("error", lost);
        filters.responses.on("error", lost);
        const [role, executor] = r.remotePart === "role" ? [child.channel, socket] : [socket, child.channel];
        role.pipe(filters.requests).pipe(executor);
        executor.pipe(filters.responses).pipe(role);
      } else {
        socket.pipe(child.channel);
        child.channel.pipe(socket);
      }
      e.view.state = "ready";
      this.#emit(e, { type: "ready", bindingId: r.bindingId, workspaceKey: current.workspaceKey, remotePart: r.remotePart,
        cli: r.cli, transport: r.transport, permissionMode: r.permissionMode, features: e.features });
      signal.throwIfAborted();
      e.view.state = "running";
      if (r.remotePart === "role") {
        const { execAuth: _, ...message } = input;
        if (!message.model && child.defaultModel) message.model = child.defaultModel;
        const result = child.appServer && env
          ? await codexTurn(child.appServer, message as NativeStart, this.#context(e), env, r.permissionMode)
          : await child.turn?.(message as NativeStart, this.#context(e), env);
        if (!result) throw unavailable();
        if (e.pending.size || e.toolFailed || result.success !== true) throw unavailable("TOOL_FAILED");
        await this.#finish(e, "completed");
      }
    } catch (error) {
      if (!e.cleanup) {
        const allowed = ["LEASE_EXPIRED", "BINDING_CHANGED", "ISOLATION_UNAVAILABLE", "INTERACTION_STALE",
          "TOOL_FAILED", "CAPABILITY_UNAVAILABLE", "CLI_AUTH_EXPIRED", "CLI_UNAVAILABLE", "API_CHANGED", "API_TARGET"];
        await this.#finish(e, "failed", error instanceof GatewayError && allowed.includes(error.code) ? error.code : "CHANNEL_LOST");
      }
    }
  }
  #finish(e: Entry, result: Result, reason?: string) {
    if (e.cleanup) return e.cleanup;
    clearTimeout(e.timer);
    e.view.state = result === "aborted" ? "cancelling" : "closing";
    e.socket?.pause();
    e.cleanup = Promise.resolve().then(async () => {
      const drain = result === "completed" || result === "released";
      if (!drain) { e.stop.abort(reason); e.socket?.destroy(); }
      for (const pending of e.pending.values()) { clearTimeout(pending.timer); pending.reject(unavailable("INTERACTION_STALE")); }
      e.pending.clear();
      if (drain) e.socket?.pause();
      const { bootId, runId, leaseId } = e.view;
      const key = this.#key(e.grant, runId);
      e.control?.close();
      e.control = undefined;
      const task = e.opening ? e.opening.then(child => child.stop(drain)).catch(error => error instanceof ReapedLaunchError)
        : Promise.resolve(true);
      const confirmed = await bounded(task, 5000).catch(() => false) === true;
      const release = () => {
        if (this.#entries.get(key) !== e || this.bootId !== bootId || e.view.leaseId !== leaseId ||
            e.view.cleanupConfirmed) return;
        e.view.cleanupConfirmed = true;
        e.view.expiresAt = this.#now() + 600000;
        e.free();
        this.#arm(e);
      };
      e.detach();
      e.stop.abort();
      e.filters?.requests.destroy();
      e.filters?.responses.destroy();
      e.filters = undefined;
      e.child?.channel.destroy();
      if (drain && confirmed && e.socket) {
        const socket = e.socket;
        socket.end(() => socket.destroy());
        const timeout = setTimeout(() => socket.destroy(), 2000).unref();
        socket.once("close", () => clearTimeout(timeout));
      } else e.socket?.destroy();
      e.view.state = confirmed ? result : "unknown";
      e.view.reason = confirmed ? reason : "CLEANUP_UNCONFIRMED";
      e.view.cleanupConfirmed = false;
      if (confirmed) release();
      else {
        e.view.expiresAt = 0;
        void task.then(ok => {
          if (ok !== true || this.#entries.get(key) !== e || this.#closed) return;
          release();
          if (e.view.cleanupConfirmed) {
            e.view.state = result === "aborted" ? "aborted" : "unknown";
            e.view.reason = result === "aborted" ? reason : "RESULT_UNCONFIRMED";
          }
        });
      }
      this.#emit(e, { type: e.view.state, reason: e.view.reason });
      e.response?.end();
      e.resume = undefined; e.socket = undefined; e.child = undefined; e.opening = undefined; e.response = undefined;

    });
    return e.cleanup;
  }
  async handle(g: Grant, req: IncomingMessage, res: ServerResponse, body: unknown): Promise<object | undefined> {
    const path = req.url ?? "";
    if (req.method === "GET" && path === "/v1/native/capabilities") return this.capabilities(g);
    if (req.method === "POST" && path === "/v1/native/leases") return this.create(g, body);
    const match = /^\/v1\/native\/leases\/([A-Za-z0-9_-]+)(?:\/(start|reply|renew|cancel|release))?$/.exec(path);
    if (!match || req.method !== (match[2] ? "POST" : "GET")) denied();
    const action = match[2];
    const e = this.#get(g, match[1]!, req.headers["x-vag-lease-id"], !action);
    if (!action) return { ...e.view };
    if (action === "reply") return this.#reply(e, body);
    if (action !== "start") fields(body === undefined ? {} : body, []);
    if (action === "cancel") {
      void this.#finish(e, "aborted", "CANCELLED");
      return { ...e.view };
    }
    if (e.cleanup) throw unavailable("LEASE_EXPIRED");
    if (action === "renew") {
      e.view.expiresAt = Math.min(e.hard, this.#now() + 30000);
      this.#arm(e);
      return { ...e.view };
    }
    if (action === "release") {
      if (e.input.remotePart !== "executor" || e.view.state !== "running") throw unavailable("LEASE_EXPIRED");
      if (e.filters && !e.filters.drained()) throw unavailable("INTERACTION_STALE");
      await this.#finish(e, "released");
      return { ...e.view };
    }
    if (e.view.state !== "attached") throw unavailable("LEASE_EXPIRED");
    const start = parseStart(e.input, body, this.options.policy);
    if (start.execAuth) {
      const digest = createHash("sha256").update(start.execAuth).digest("hex");
      if (digest === g.digest || this.#authDigests.has(digest)) denied();
      e.authDigest = digest;
      this.#authDigests.add(digest);
    }
    e.view.state = "starting";
    e.response = res;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" });
    res.flushHeaders();
    res.once("close", () => { if (!e.cleanup) void this.#finish(e, "failed", "CHANNEL_LOST"); });
    const deadline = setTimeout(() => {
      if (e.view.state === "starting") void this.#finish(e, "failed", "LEASE_EXPIRED");
    }, 15000).unref();
    void this.#launch(e, start).finally(() => clearTimeout(deadline));
  }
  async close() {
    this.#closed = true;
    await Promise.all([...this.#entries.values()].map(e => this.#finish(e, "aborted", "SHUTDOWN")));
    for (const e of this.#entries.values()) clearTimeout(e.timer);
    this.#entries.clear();
    this.#authDigests.clear();
  }
}
