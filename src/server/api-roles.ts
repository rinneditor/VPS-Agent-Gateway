import { GatewayError } from "../security/guard.js";
import { fail, type Grant } from "../security/grants.js";
import { apiBase, parseApi, probeApi } from "../security/codex-api.js";
import { claudeApiBase, CLAUDE_DEFAULT_API, parseClaudeApi, probeClaudeApi } from "../security/claude-api.js";
import { apiSummary, readCliApi, replaceCliApi, validateProfileId, type Profile, type ProfileStore, type StoredApi } from "../security/profiles.js";
import type { ApiCli, ApiSlot, CodexApi, CodexApiDraft, CodexApiResult, RunnerInfo } from "../sdk/protocol.js";
import { CODEX_DEFAULT_API } from "../sdk/protocol.js";
import type { CliRunner } from "../runners/common.js";

/** A host is selected by API CLI, so provider addresses and runners cannot cross wires. */
export interface ApiHost {
  cli?: ApiCli;
  bases: ReadonlySet<string>;
  info: RunnerInfo;
  run: CliRunner["run"];
}
export type ApiHosts = Partial<Record<ApiCli, ApiHost>>;

export function hostCli(host: ApiHost): ApiCli {
  return host.cli ?? (host.info.cli === "codex" || host.info.cli === "claude-code" ? host.info.cli : "codex");
}
export function apiPermitted(host: ApiHost | undefined, grant: Grant): host is ApiHost {
  return !!host?.info.available && host.info.cli === hostCli(host) && host.bases.size > 0 &&
    grant.scopes.includes("node:read") && grant.scopes.includes("runs:use") && grant.scopes.includes("profiles:api");
}
function changed(): never { throw new GatewayError(409, "API_CHANGED", "The API profile changed. Refresh and try again."); }
function checkTarget(base: string, bases: ReadonlySet<string> | undefined) {
  if (!bases?.has(base)) throw new GatewayError(403, "API_TARGET", "This provider address is not allowed.");
}
export function checkApiBinding(profile: Profile, api: StoredApi, binding?: Partial<ApiSlot>) {
  if (binding?.instanceId !== profile.instanceId || binding?.revision !== api.revision) changed();
}
export async function ownedApi(profile: Profile, grant?: Grant, host?: ApiHost) {
  const cli = profile.cli as ApiCli;
  const api = cli === "codex" || cli === "claude-code" ? await readCliApi(profile, cli) : undefined;
  if (grant && (!api || !apiPermitted(host, grant) || hostCli(host) !== cli || api.ownerGrant !== grant.grantId)) fail("PAIR_FORBIDDEN");
  if (!api) throw new GatewayError(409, "API_NOT_CONFIGURED", "This profile has no custom API.");
  return api;
}
export function checkApiTarget(api: StoredApi, host: ApiHost) { checkTarget(api.baseUrl, host.bases); }
interface Operations { profiles: ProfileStore; read<T>(id: string, signal: AbortSignal, task: (signal: AbortSignal) => Promise<T>): Promise<T>; change<T>(id: string, task: () => Promise<T>): Promise<T> }
function normalize(cli: ApiCli, value: string | undefined): string {
  return cli === "codex" ? apiBase(value === "" || value === undefined ? CODEX_DEFAULT_API : value)
    : claudeApiBase(value === "" || value === undefined ? CLAUDE_DEFAULT_API : value);
}
export function checkServiceApiTarget(cli: ApiCli, baseUrl: string, bases?: ReadonlySet<string>) {
  if (baseUrl === normalize(cli, undefined)) return;
  // Older service-token Codex installations had no target policy. Never extend that exception to Claude.
  if (!bases && cli === "codex") return;
  checkTarget(baseUrl, bases);
}
function parseConfig(cli: ApiCli, config: CodexApiDraft, requireModel = true): CodexApi {
  const { cli: _cli, profile: _profile, instanceId: _instanceId, revision: _revision, ...api } = config;
  return cli === "codex" ? parseApi(api, requireModel) : parseClaudeApi(api, requireModel);
}
function probe(cli: ApiCli, api: CodexApi, test: boolean, signal: AbortSignal) {
  return cli === "codex" ? probeApi(api, test, signal) : probeClaudeApi(api, test, signal);
}

export async function apiRequest(ops: Operations, cli: ApiCli, action: string, body: unknown, signal: AbortSignal,
    grant?: Grant, host?: ApiHost, adminBases?: ReadonlySet<string>): Promise<CodexApiResult> {
  if (grant && (!apiPermitted(host, grant) || hostCli(host) !== cli)) fail("PAIR_FORBIDDEN");
  const config = body as CodexApiDraft;
  if (!config || typeof config !== "object" || Array.isArray(config) ||
      Object.keys(config).some(key => !["cli", "profile", "instanceId", "revision", "baseUrl", "model", "apiKey"].includes(key)))
    throw new GatewayError(400, "API_CONFIG", "Invalid API configuration.");
  if (config.cli !== undefined && config.cli !== cli) throw new GatewayError(400, "API_CONFIG", "The API CLI does not match the route.");
  const baseUrl = normalize(cli, config.baseUrl);
  if (grant) checkTarget(baseUrl, host!.bases);
  else checkServiceApiTarget(cli, baseUrl, adminBases ?? host?.bases);
  const test = action === "test";
  if ((test || action === "models") && config.profile === undefined) {
    if (config.instanceId !== undefined || config.revision !== undefined) changed();
    return probe(cli, parseConfig(cli, { ...config, baseUrl }, test), test, signal);
  }
  if (typeof config.profile !== "string") throw new GatewayError(400, "API_CONFIG", "Missing API profile.");
  const id = validateProfileId(config.profile);
  if (action === "create") {
    if (config.instanceId !== undefined || config.revision !== undefined) changed();
    const input = parseConfig(cli, { ...config, baseUrl });
    return ops.change(id, async () => {
      signal.throwIfAborted();
      const record = await ops.profiles.create(id, cli, input, grant?.grantId);
      try {
        const api = await ownedApi(await ops.profiles.get(id), grant, host);
        signal.throwIfAborted();
        return { models: [], slot: apiSummary(record, api) };
      } catch (error) { await ops.profiles.remove(id); throw error; }
    });
  }
  const perform = async (job: AbortSignal) => {
    const profile = await ops.profiles.get(id);
    if (profile.cli !== cli) throw new GatewayError(409, "PROFILE_CLI_CONFLICT", "This profile belongs to another CLI.");
    const old = await ownedApi(profile, grant, host);
    checkApiBinding(profile, old, config);
    if (config.apiKey === undefined && baseUrl !== old.baseUrl)
      throw new GatewayError(400, "API_KEY_REQUIRED", "Provide a new API key for a different address.");
    const input = parseConfig(cli, { baseUrl, model: config.model, apiKey: config.apiKey === undefined ? old.apiKey : config.apiKey }, action !== "models");
    job.throwIfAborted();
    if (action === "update") return { models: [], slot: await replaceCliApi(profile, old, input, job) };
    return probe(cli, input, test, job);
  };
  return action === "update" ? ops.change(id, () => perform(signal)) : ops.read(id, signal, perform);
}
