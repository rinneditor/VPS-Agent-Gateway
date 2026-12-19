import { GatewayError } from "./guard.js";
import type { CodexApi } from "../sdk/protocol.js";

export const CLAUDE_DEFAULT_API = "https://api.anthropic.com";

export function claudeApiBase(value: string): string {
  if (typeof value !== "string" || value.length > 1024 || /[\s?#\\\x00-\x1f\x7f]/.test(value) ||
      !/^https?:\/\/[^/@]+(?:\/|$)/i.test(value))
    throw new GatewayError(400, "API_CONFIG", "Invalid API base URL.");
  let url: URL;
  try { url = new URL(value); } catch { throw new GatewayError(400, "API_CONFIG", "Invalid API base URL."); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash ||
      !["", "/", "/v1"].includes(url.pathname.replace(/\/+$/, "") || "")) {
    throw new GatewayError(400, "API_CONFIG", "Use an HTTPS provider root for Claude Code.");
  }
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    throw new GatewayError(400, "API_CONFIG", "Claude Code providers must use HTTPS.");
  url.pathname = "";
  return url.href.replace(/\/+$/, "");
}

export function parseClaudeApi(value: unknown, requireModel = true): CodexApi {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new GatewayError(400, "API_CONFIG", "Invalid Claude Code API configuration.");
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some(k => !["baseUrl", "apiKey", "model"].includes(k)) ||
      typeof v.apiKey !== "string" || !/^[!-~]{8,16384}$/.test(v.apiKey) ||
      (requireModel && (typeof v.model !== "string" || !/^[A-Za-z0-9._:/-]{1,128}$/.test(v.model))))
    throw new GatewayError(400, "API_CONFIG", "Invalid Claude Code API configuration.");
  const baseUrl = claudeApiBase(typeof v.baseUrl === "string" && v.baseUrl ? v.baseUrl : CLAUDE_DEFAULT_API);
  const model = requireModel ? v.model as string : typeof v.model === "string" ? v.model : "";
  if (v.apiKey.length >= 8 && (baseUrl.includes(v.apiKey) || model.includes(v.apiKey)))
    throw new GatewayError(400, "API_CONFIG", "Invalid Claude Code API configuration.");
  return { baseUrl, apiKey: v.apiKey, model };
}

async function responseError(response: Response): Promise<never> {
  await response.body?.cancel().catch(() => {});
  // A provider's 401 or 429 must not trigger gateway credential refresh or node-wide backoff.
  const code = [401, 403].includes(response.status) ? "API_DENIED" : response.status === 429 ? "API_LIMIT" : "API_TEST_FAILED";
  throw new GatewayError(502, code, "The Claude Code provider rejected the request.");
}

export async function probeClaudeApi(api: CodexApi, test: boolean, signal?: AbortSignal): Promise<{ models: string[] }> {
  const root = claudeApiBase(api.baseUrl);
  signal = AbortSignal.any([AbortSignal.timeout(18000), ...(signal ? [signal] : [])]);
  const headers = { "x-api-key": api.apiKey, "anthropic-version": "2023-06-01", Accept: "application/json" };
  if (!test) {
    const response = await fetch(root + "/v1/models", { signal, redirect: "error", headers });
    if (!response.ok) return responseError(response);
    const value = await response.json().catch(() => null) as { data?: Array<{ id?: unknown }> } | null;
    if (!Array.isArray(value?.data)) throw new GatewayError(502, "API_MODELS", "Invalid model list.");
    const models = new Set<string>();
    for (const item of value.data) {
      const id = item?.id;
      if (typeof id === "string" && /^[A-Za-z0-9._:/-]{1,128}$/.test(id) && !id.includes(api.apiKey)) models.add(id);
      if (models.size === 64) break;
    }
    return { models: [...models] };
  }
  const response = await fetch(root + "/v1/messages", { method: "POST", signal, redirect: "error", headers: {
    ...headers, "content-type": "application/json",
  }, body: JSON.stringify({ model: api.model, max_tokens: 16, messages: [{ role: "user", content: "Reply OK." }] }) });
  if (!response.ok) return responseError(response);
  await response.body?.cancel();
  return { models: [] };
}
