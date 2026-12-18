import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { validateProfileId, type ProfileStore } from "../security/profiles.js";
import { unavailable, type NativeTarget } from "../runners/native.js";
import type { GuardPolicySummary, NativeCreate, NativeStart } from "../sdk/protocol.js";
import { invalidRequest, parseRunRequest, validateRunId } from "./requests.js";

export function fields(value: unknown, allowed: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(k => !allowed.includes(k))) throw invalidRequest("Invalid native request fields.");
  return value as Record<string, unknown>;
}
const opaque = (s: unknown) => typeof s === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(s);
export function parseNative(value: unknown): NativeCreate {
  const r = value as NativeCreate;
  const role = r?.remotePart === "role";
  fields(value, ["version", "nodeId", "bootId", "runId", "bindingId", "cli", "remotePart", "transport",
    "permissionMode", "timeoutSec", ...(role ? ["profileId", "profileInstanceId", "workspaceKey",
      ...(r?.cli === "codex" ? ["workspaceRootDigest", "accountRevision", "apiRevision"] : [])] :
      ["vpsWorkspace", "expectedWorkspaceKey", ...(r?.cli === "codex" ? ["execAuthDigest"] : [])])]);
  if (r.version !== 1 || ![r.nodeId, r.bootId, r.bindingId, r.runId].every(opaque) ||
      !["plan", "default", "auto"].includes(r.permissionMode) || !Number.isInteger(r.timeoutSec) ||
      r.timeoutSec < 1 || r.timeoutSec > 3600 ||
      !(r.cli === "codex" && r.transport === "codex-exec-ws" ||
        r.cli === "claude-code" && r.transport === "claude-mcp-stdio")) throw invalidRequest("Invalid native lease.");
  validateRunId(r.runId);
  if (r.remotePart === "role") {
    if (!opaque(r.profileId) || !opaque(r.profileInstanceId) || !opaque(r.workspaceKey)) throw unavailable("BINDING_CHANGED");
    validateProfileId(r.profileId);
    if ((r.accountRevision !== undefined && r.apiRevision !== undefined) ||
        (r.accountRevision !== undefined && !opaque(r.accountRevision)) ||
        (r.apiRevision !== undefined && !opaque(r.apiRevision)) ||
        (r.workspaceRootDigest !== undefined && (typeof r.workspaceRootDigest !== "string" ||
          !/^[a-f0-9]{64}$/.test(r.workspaceRootDigest)))) throw unavailable("BINDING_CHANGED");
  } else if (r.remotePart !== "executor" || typeof r.vpsWorkspace !== "string" || !r.vpsWorkspace ||
      r.vpsWorkspace.length > 240 || (r.expectedWorkspaceKey !== undefined && !opaque(r.expectedWorkspaceKey)) ||
      (r.cli === "codex" && (typeof r.execAuthDigest !== "string" || !/^[a-f0-9]{64}$/.test(r.execAuthDigest))))
    throw invalidRequest("Invalid executor lease.");
  return r;
}

export function parseStart(r: NativeCreate, value: unknown, policy: GuardPolicySummary): NativeStart {
  if (r.remotePart === "executor") { fields(value, []); return {}; }
  const codex = r.cli === "codex";
  const body = fields(value, ["message", "model", "systemPrompt", "effort", ...(codex ? ["execAuth"] : [])]);
  if (codex && (typeof body.execAuth !== "string" || !/^[a-zA-Z0-9_-]{43,128}$/.test(body.execAuth)))
    throw invalidRequest("A per-run executor capability is required.");
  const { message, model, effort, systemPrompt } = parseRunRequest({ ...body, profileId: r.profileId }, policy);
  if ([body.model, body.effort, body.systemPrompt].some(v => v !== undefined && typeof v !== "string"))
    throw invalidRequest("Invalid native role input.");
  return { message, model: model ?? undefined, effort: effort ?? undefined, systemPrompt: systemPrompt ?? undefined,
    execAuth: body.execAuth as string | undefined };
}

async function identity(path: string) {
  const stat = await lstat(path, { bigint: true });
  if (stat.isSymbolicLink() || !stat.ino) throw unavailable("BINDING_CHANGED");
  return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
}
const hash = (input: string) => createHash("sha256").update(input).digest("base64url");
export async function workspaceIdentity(root: string) {
  const stat = await lstat(root, { bigint: true });
  if (!stat.isDirectory() || !stat.ino) throw unavailable("BINDING_CHANGED");
  return stat.dev + ":" + stat.ino;
}
export async function targetFor(store: ProfileStore, r: NativeCreate): Promise<NativeTarget> {
  if (r.remotePart === "executor") {
    const root = await store.resolveVpsWorkspace(r.vpsWorkspace);
    const workspaceKey = hash(JSON.stringify([r.nodeId, await identity(store.workspacesRoot), await identity(root)]));
    if (r.expectedWorkspaceKey && r.expectedWorkspaceKey !== workspaceKey) throw unavailable("BINDING_CHANGED");
    return { workspaceKey, root };
  }
  const profile = await store.get(r.profileId);
  if (!profile.instanceId || profile.instanceId !== r.profileInstanceId || profile.cli !== r.cli)
    throw unavailable("BINDING_CHANGED");
  const files = r.cli === "codex" ? [".codex/auth.json", ".codex/config.toml", ".codex/vag-api.json"] :
    [".claude.json", ".claude/.credentials.json", ".claude/settings.json"];
  const stamps = await Promise.all(files.map(async file => {
    try {
      const stat = await lstat(join(profile.home, file), { bigint: true });
      if (!stat.isFile()) throw unavailable("BINDING_CHANGED");
      return [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(":");
    } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return "-"; throw e; }
  }));
  return { profileHome: profile.home, generation: hash(JSON.stringify(stamps)), workspaceKey: r.workspaceKey };
}
