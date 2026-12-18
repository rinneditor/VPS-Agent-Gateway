import { createHash } from "node:crypto";
import { supportedNativeVersion } from "../sdk/protocol.js";
import type { Duplex } from "node:stream";
import type { RelayTarget } from "./api-relay.js";
import type { NativeCapability, NativeCreate, NativePart, NativeStart, PermissionMode,
  NativeReply, RunStreamEvent } from "../sdk/protocol.js";
import { GatewayError } from "../security/guard.js";

export const unavailable = (code = "CAPABILITY_UNAVAILABLE", status = 409) =>
  new GatewayError(status, code, "The native channel cannot complete this operation.");
export type NativeOutput = Exclude<RunStreamEvent, { type: "completed" | "aborted" | "error" }>;
export interface NativeContext {
  signal: AbortSignal;
  emit(event: NativeOutput): void;
  ask(type: "approval" | "question", preview: string, options: string[], timeoutMs?: number): Promise<NativeReply>;
}
export interface NativeTarget {
  workspaceKey: string;
  root?: string;
  profileHome?: string;
  generation?: string;
}
export interface BindingProof {
  workspaceKey: string; permissionMode: PermissionMode; isolated: boolean; exclusive: boolean;
  root: string; roots: string[]; writeRoots: string[]; accountFree?: boolean;
  tools?: string[]; builtinsDisabled?: boolean;
}
export interface ManagedNative {
  /** Only for the Linux host whose app-server needs the real executor for environment/add. */
  codexControl?: boolean;
  defaultModel?: string;
  channel: Duplex;
  appServer?: import("./native-codex.js").AppServerSession;
  // The isolated launcher owns creation, containment, interrupt and group reaping.
  exited: Promise<void>;
  stop(drain: boolean): Promise<boolean>;
  verify(): Promise<BindingProof>;
  // Host-owned control path, separate from the raw tool stream.
  handshakeOnly?(leaseId: string, signal: AbortSignal): Promise<boolean>;
  loopbackPort?: number;
  rpc?(method: "environment/add" | "environment/info", params: Record<string, unknown>): Promise<{ cwd?: string }>;
  turn?(input: NativeStart, context: NativeContext, environment?: CodexEnvironment): Promise<{ success: boolean }>;
}
export interface CodexEnvironment { environmentId: string; cwd: string; runtimeWorkspaceRoots: string[] }
export interface NativeHost {
  probe(cli: "codex" | "claude-code", part: NativePart): Promise<{
    version: string; handshake: boolean; controlledHandshake?: boolean; verifiedPermissions?: PermissionMode[]; isolated: boolean; permissions: PermissionMode[];
    noCredentials: boolean; groupCleanup: boolean; networkBound: boolean; workspaceBound: boolean;
  }>;
  // Never implemented with an unrestricted child_process fallback.
  launch(spec: { cli: "codex" | "claude-code"; part: NativePart; args: string[]; target: NativeTarget;
    mode: PermissionMode; signal: AbortSignal; leaseId: string; relay?: RelayTarget }): Promise<ManagedNative>;
}

export async function capabilities(host: NativeHost, role: boolean): Promise<NativeCapability[]> {
  const result: NativeCapability[] = [];
  for (const vendor of [{ cli: "codex", transport: "codex-exec-ws" },
      { cli: "claude-code", transport: "claude-mcp-stdio" }] as const) {
    for (const remotePart of ["role", "executor"] as const) {
      if (!role && remotePart === "role") continue;
      const probe = await host.probe(vendor.cli, remotePart).catch(() => undefined);
      const verified = probe?.handshake === true && supportedNativeVersion(vendor.cli, probe.version);
      const isolated = verified && (remotePart !== "role" || probe.controlledHandshake === true) && probe.isolated === true && probe.groupCleanup === true &&
        probe.networkBound === true && probe.workspaceBound === true && (remotePart === "role" || probe.noCredentials === true);
      const permissions = (["plan", "default", "auto"] as const).filter(p =>
        isolated && Array.isArray(probe.permissions) && probe.permissions.includes(p) &&
        (vendor.cli !== "codex" || (Array.isArray(probe.verifiedPermissions) && probe.verifiedPermissions.includes(p))));
      const available = permissions.length > 0;
      result.push({ ...vendor, remotePart, available, permissions, cliVersion: verified ? probe.version : "",
        features: available ? ["workspace-bound", "cancel"] : [],
        ...(!available ? { reason: verified && !isolated ? "ISOLATION_UNAVAILABLE" : "CAPABILITY_UNAVAILABLE" } : {}) });
    }
  }
  return result;
}

export function nativeArgs(r: NativeCreate): string[] {
  if (r.cli === "codex") return r.remotePart === "role" ? ["app-server", "--listen", "stdio://"] :
    ["exec-server", "--listen", "ws://127.0.0.1:0", "--ws-auth", "capability-token",
      "--ws-token-sha256", r.execAuthDigest];
  return r.remotePart === "executor" ? ["mcp", "serve"] :
    ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--strict-mcp-config", "--tools", "", "--disable-slash-commands"];
}

export async function verifyNative(child: ManagedNative, r: NativeCreate, target: NativeTarget,
    leaseId: string, signal: AbortSignal, execAuth?: string): Promise<{ env?: CodexEnvironment; tools: readonly string[] }> {
  let cwd: string | undefined;
  const connect = async () => {
    const port = child.loopbackPort;
    if (!child.rpc || !port || !Number.isInteger(port) || port < 1 || port > 65535 || !execAuth) throw unavailable();
    await child.rpc("environment/add", { environmentId: leaseId, execServerUrl: "ws://127.0.0.1:" + port,
      authBearerToken: execAuth, websocketRequestId: leaseId });
    cwd = (await child.rpc("environment/info", { environmentId: leaseId })).cwd;
    if (!cwd || !cwd.startsWith("file:///") || r.remotePart !== "role" ||
        (r.workspaceRootDigest && createHash("sha256").update(cwd).digest("hex") !== r.workspaceRootDigest))
      throw unavailable("BINDING_CHANGED");
  };
  if (child.codexControl) {
    if (r.cli !== "codex" || r.remotePart !== "role" || !r.workspaceRootDigest ||
        await child.handshakeOnly?.(leaseId, signal) !== true) throw unavailable("ISOLATION_UNAVAILABLE");
    signal.throwIfAborted();
    await connect();
  }
  const proof = await child.verify();
  if (proof.isolated !== true || proof.exclusive !== true || proof.permissionMode !== r.permissionMode ||
      (r.remotePart === "executor" && proof.accountFree !== true)) throw unavailable("ISOLATION_UNAVAILABLE");
  if (!proof.root || proof.workspaceKey !== target.workspaceKey || (target.root && proof.root !== target.root) ||
      proof.roots.length !== 1 || proof.roots[0] !== proof.root ||
      proof.writeRoots.some(root => root !== proof.root) || (r.permissionMode === "plan" && proof.writeRoots.length))
    throw unavailable("BINDING_CHANGED");
  if (r.cli === "claude-code") {
    const allowed = ["Read", "Glob", "Grep", ...(r.permissionMode === "plan" ? [] : ["Edit", "Write", "Bash"])];
    if (!Array.isArray(proof.tools) || !proof.tools.length || proof.tools.some(name => !allowed.includes(name)) ||
        (r.remotePart === "role" && !proof.builtinsDisabled)) throw unavailable("ISOLATION_UNAVAILABLE");
  }
  const tools = Object.freeze([...(proof.tools ?? [])]);
  signal.throwIfAborted();
  if (!child.codexControl && r.remotePart === "role" && await child.handshakeOnly?.(leaseId, signal) !== true)
    throw unavailable("ISOLATION_UNAVAILABLE");
  signal.throwIfAborted();
  if (!child.codexControl && r.cli === "codex" && r.remotePart === "role") await connect();
  if (cwd) {
    const native = nativeRoot(cwd);
    if (native !== proof.root) throw unavailable("BINDING_CHANGED");
    return { tools, env: { environmentId: leaseId, cwd: native, runtimeWorkspaceRoots: [native] } };
  }
  return { tools };
}

export function nativeRoot(uri: string) {
  const url = new URL(uri);
  if (!uri.startsWith("file:///") || url.hostname || url.hash || url.search || /%2f|%5c|%00/i.test(uri))
    throw unavailable("BINDING_CHANGED");
  const path = decodeURIComponent(url.pathname);
  return /^\/[A-Za-z]:\//.test(path) ? path.slice(1).replaceAll("/", "\\") : path;
}
