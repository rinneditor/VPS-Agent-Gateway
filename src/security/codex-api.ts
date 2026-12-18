import { GatewayError } from "./guard.js";
import type { CodexApi } from "../sdk/protocol.js";

export const modelId = /^[a-zA-Z0-9][a-zA-Z0-9._:/+@-]{0,199}$/;
function invalid(): never {
  throw new GatewayError(400, "API_CONFIG", "Invalid API endpoint, key or model.");
}

export function apiBase(baseUrl: unknown): string {
  if (typeof baseUrl !== "string" || baseUrl.length > 1024 || /[\s?#\\\x00-\x1f\x7f]/.test(baseUrl) ||
      !/^https?:\/\/[^/@]+(?:\/|$)/i.test(baseUrl)) invalid();
  const url = URL.parse(baseUrl);
  if (!url || url.username || url.password ||
      (url.protocol !== "https:" && !(url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) invalid();
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  const base = url.href.replace(/\/+$/, "");
  if (/\/(chat\/completions|responses|models)$/i.test(base) || /%(?:00|2f|5c)/i.test(base)) invalid();
  return base;
}

export function parseApi(value: unknown, requireModel = true): CodexApi {
  if (!value || typeof value !== "object") invalid();
  const { baseUrl, apiKey, model } = value as Partial<CodexApi>;
  const base = apiBase(baseUrl);
  if (typeof apiKey !== "string" || !/^[!-~]{1,4096}$/.test(apiKey) ||
      (requireModel && (typeof model !== "string" || !modelId.test(model))) ||
      (apiKey.length >= 8 && (base.includes(apiKey) || (typeof model === "string" && model.includes(apiKey))))) invalid();
  return { baseUrl: base, apiKey, model: requireModel ? model! : "" };
}

export async function probeApi(config: CodexApi, test: boolean, signal?: AbortSignal) {
  const { baseUrl, apiKey, model } = config;
  try {
    const response = await fetch(baseUrl + (test ? "/responses" : "/models"), {
      method: test ? "POST" : "GET", redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(18000), ...(signal ? [signal] : [])]),
      headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
      body: test ? JSON.stringify({ model, input: [{ role: "user", content: "Reply OK." }],
        instructions: "Reply briefly.", store: false, stream: true }) : undefined,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new GatewayError(502, [401, 403].includes(response.status) ? "API_DENIED" :
        response.status === 429 ? "API_LIMIT" : test ? "API_RESPONSES" : "API_MODELS", "Provider request failed.");
    }
    let raw = "";
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        raw += decoder.decode(value, { stream: true });
        if (raw.length > 2097152) throw Error();
        if (test && raw.split(/\r?\n/).some(line => {
          if (!line.startsWith("data:")) return false;
          try { return JSON.parse(line.slice(5))?.type === "response.completed"; } catch { return false; }
        })) return { models: [] };
      }
    } finally { await reader.cancel().catch(() => {}); }
    if (test) throw new GatewayError(502, "API_RESPONSES", "No completed Responses stream.");
    const rows = JSON.parse(raw)?.data;
    if (!Array.isArray(rows)) throw Error();
    const models = new Set<string>();
    for (const row of rows) {
      if (typeof row?.id === "string" && modelId.test(row.id) && !row.id.includes(apiKey)) models.add(row.id);
      if (models.size >= 1000) break;
    }
    return { models: [...models].sort() };
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    throw new GatewayError(502, test ? "API_RESPONSES" : "API_MODELS", "Provider unavailable.");
  }
}
