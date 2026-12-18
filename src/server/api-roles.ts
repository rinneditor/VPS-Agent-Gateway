import { GatewayError } from "../security/guard.js";
import { fail, type Grant } from "../security/grants.js";
import { apiBase, parseApi, probeApi } from "../security/codex-api.js";
import { apiSummary, readCodexApi, replaceCodexApi, validateProfileId } from "../security/profiles.js";
import type { Profile, ProfileStore, StoredApi } from "../security/profiles.js";
import type { ApiSlot, CodexApiDraft, CodexApiResult, RunnerInfo } from "../sdk/protocol.js";
import { CODEX_DEFAULT_API } from "../sdk/protocol.js";
import type { CliRunner } from "../runners/common.js";

/** Provided only after isolation has been checked. Never fall back to the service runner. */
export interface ApiHost {
  bases: ReadonlySet<string>;
  info: RunnerInfo;
  run: CliRunner["run"];
}

export function apiPermitted(host: ApiHost | undefined, grant: Grant): host is ApiHost {
  return !!host?.info.available && host.info.cli === "codex" && host.bases.size > 0 &&
    grant.scopes.includes("node:read") && grant.scopes.includes("runs:use") && grant.scopes.includes("profiles:api");
}

function changed(): never {
  throw new GatewayError(409, "API_CHANGED", "The API profile changed. Refresh and try again.");
}

function checkTarget(base: string, host?: ApiHost) {
  if (host && !host.bases.has(base)) throw new GatewayError(403, "API_TARGET", "This provider address is not allowed.");
}

export function checkApiBinding(profile: Profile, api: StoredApi, binding?: Partial<ApiSlot>) {
  if (binding?.instanceId !== profile.instanceId || binding?.revision !== api.revision) changed();
}

export async function ownedApi(profile: Profile, grant?: Grant, host?: ApiHost) {
  const api = profile.cli === "codex" ? await readCodexApi(profile) : undefined;
  if (grant && (!api || !apiPermitted(host, grant) || api.ownerGrant !== grant.grantId)) fail("PAIR_FORBIDDEN");
  if (!api) throw new GatewayError(409, "API_NOT_CONFIGURED", "This profile has no custom API.");
  return api;
}

export function checkApiTarget(api: StoredApi, host: ApiHost) {
  checkTarget(api.baseUrl, host);
}

interface Operations {
  profiles: ProfileStore;
  read<T>(id: string, signal: AbortSignal, task: (signal: AbortSignal) => Promise<T>): Promise<T>;
  change<T>(id: string, task: () => Promise<T>): Promise<T>;
}

export async function apiRequest(ops: Operations, action: string, body: unknown, signal: AbortSignal,
    grant?: Grant, host?: ApiHost): Promise<CodexApiResult> {
  if (grant && !apiPermitted(host, grant)) fail("PAIR_FORBIDDEN");
  const config = body as CodexApiDraft;
  if (!config || typeof config !== "object" || Array.isArray(config) ||
      Object.keys(config).some(key => !["profile", "instanceId", "revision", "baseUrl", "model", "apiKey"].includes(key))) {
    throw new GatewayError(400, "API_CONFIG", "Invalid API configuration.");
  }
  const baseUrl = apiBase(config.baseUrl === "" || config.baseUrl === undefined ? CODEX_DEFAULT_API : config.baseUrl);
  checkTarget(baseUrl, grant ? host : undefined);
  const test = action === "test";
  if ((test || action === "models") && config.profile === undefined) {
    if (config.instanceId !== undefined || config.revision !== undefined) changed();
    return probeApi(parseApi({ ...config, baseUrl }, test), test, signal);
  }
  if (typeof config.profile !== "string") throw new GatewayError(400, "API_CONFIG", "Missing API profile.");
  const id = validateProfileId(config.profile);
  if (action === "create") {
    if (config.instanceId !== undefined || config.revision !== undefined) changed();
    const input = parseApi({ ...config, baseUrl });
    return ops.change(id, async () => {
      signal.throwIfAborted();
      const record = await ops.profiles.create(id, "codex", input, grant?.grantId);
      try {
        const api = await ownedApi(await ops.profiles.get(id), grant, host);
        signal.throwIfAborted();
        return { models: [], slot: apiSummary(record, api) };
      } catch (error) {
        // The mutation lock is held, so this is still the instance we just created.
        await ops.profiles.remove(id);
        throw error;
      }
    });
  }

  const perform = async (job: AbortSignal) => {
    const profile = await ops.profiles.get(id);
    const old = await ownedApi(profile, grant, host);
    checkApiBinding(profile, old, config);
    if (config.apiKey === undefined && baseUrl !== old.baseUrl)
      throw new GatewayError(400, "API_KEY_REQUIRED", "Provide a new API key for a different address.");
    const input = parseApi({ baseUrl, model: config.model, apiKey: config.apiKey === undefined ? old.apiKey : config.apiKey },
      action !== "models");
    job.throwIfAborted();
    if (action === "update") return { models: [], slot: await replaceCodexApi(profile, old, input, job) };
    return probeApi(input, test, job);
  };
  return action === "update" ? ops.change(id, () => perform(signal)) : ops.read(id, signal, perform);
}
