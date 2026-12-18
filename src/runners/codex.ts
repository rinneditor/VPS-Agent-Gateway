import { relative } from "node:path";
import { readCodexApi } from "../security/profiles.js";
import { probeApi } from "../security/codex-api.js";
import type { Profile } from "../security/profiles.js";
import { authStatus, commandFor, detect, emitDelta, emitUsage, loginViaPty,
  record, stdinPrompt, streamRun, string, withRunFiles } from "./common.js";
import type { CliRunner, JsonRecord, RunnerOptions, RunSink } from "./common.js";
import { capture, spawnManaged } from "./process.js";
import { codexEntry } from "./codex-entry.js";
import { buildCleanChildEnv } from "../security/guard.js";

const FILE_CREDENTIALS = "cli_auth_credentials_store=file";
const BRIDGE_TOKEN_ENV = "VAG_MCP_BRIDGE_TOKEN";
const IMAGE_EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as const;
const TOOL_ITEMS = new Set(["command_execution", "mcp_tool_call", "file_change", "web_search", "dynamic_tool_call"]);

export function createCodexParser(sink: RunSink): (event: JsonRecord) => void {
  const active = new Set<string>();
  const sent = new Map<string, string | null>();
  return (event) => {
    if (event.type === "thread.started") sink.session(event.thread_id);
    if (event.type === "turn.completed") emitUsage(sink, event.usage);
    if (event.type === "turn.failed") sink.fail(event.error, event.message);
    if (event.type !== "item.started" && event.type !== "item.updated" && event.type !== "item.completed") return;
    const item = record(event.item);
    const type = string(item.type);
    const id = string(item.id);
    if (type === "agent_message" || type === "reasoning") {
      if (event.type === "item.started") return;
      const completed = event.type === "item.completed";
      const text = string(item.text ?? (type === "reasoning" ? item.summary : undefined));
      const deltaType = type === "agent_message" ? "text_delta" : "thinking";
      if (!id) {
        if (completed) emitDelta(sink, deltaType, text);
        return;
      }
      const previous = sent.get(id);
      if (previous === null) return;
      const prefix = previous ?? "";
      if (text?.startsWith(prefix)) {
        emitDelta(sink, deltaType, text.slice(prefix.length));
        if (!completed) sent.set(id, text);
      }
      if (completed) sent.set(id, null);
      return;
    }
    if (!id || !type || !TOOL_ITEMS.has(type)) return;
    if (!active.has(id)) {
      active.add(id);
      const name = type === "mcp_tool_call" && item.server ? item.server + "." + (item.tool ?? type)
        : string(item.tool) ?? type;
      sink.emit({ type: "tool_call", callId: id, name,
        input: item.arguments ?? item.command ?? item.changes ?? item.query ?? null });
    }
    if (event.type === "item.completed") {
      active.delete(id);
      sink.emit({ type: "tool_result", callId: id,
        output: item.result ?? item.error ?? item.aggregated_output ?? item.changes ?? null,
        isError: item.status === "failed" || Boolean(item.error) ||
          (typeof item.exit_code === "number" && item.exit_code !== 0),
      });
    }
  };
}

function tomlString(value: string): string {
  return JSON.stringify(value).replace(/\u007f/g, "\\u007f");
}

export function codexRunner(opts: RunnerOptions): CliRunner {
  const entry = () => codexEntry(buildCleanChildEnv({ ...opts, home: opts.probeHome }).PATH!);
  const execute = opts.execute ?? spawnManaged;
  const getAuth = async (profile: Profile, signal?: AbortSignal) => {
    const api = await readCodexApi(profile);
    if (api) {
      await probeApi(api, false, signal);
      return authStatus("authenticated");
    }
    try {
      const result = await capture(execute, commandFor(opts, profile, await entry(), ["-c", FILE_CREDENTIALS, "login", "status"], signal));
      const text = result.stdout + "\n" + result.stderr;
      if (/\b(?:token|credentials?)\b[^\r\n]*\bexpired\b/i.test(text)) return authStatus("expired");
      if (/\bnot logged in\b/i.test(text)) return authStatus("unauthenticated");
      if (result.code === 0 && /\blogged in\b/i.test(text)) return authStatus("authenticated");
    } catch {
      signal?.throwIfAborted();
    }
    // A credential file can outlive an authenticated CLI session.
    return authStatus("unknown");
  };
  return {
    detect: async () => detect(opts, "codex", await entry(), true),
    authStatus: getAuth,
    async startLogin(profile, ctx) {
      const bin = await entry();
      const cmd = bin === "codex" ? bin : '"$VAG_CODEX_ENTRY"';
      return loginViaPty(opts, profile, ctx, cmd + " -c " + FILE_CREDENTIALS + " login", getAuth, {
        prepareCommand(command) {
          if (bin !== "codex") command.env.VAG_CODEX_ENTRY = bin;
          return command;
        },
      });
    },
    async run(profile, req, ctx) {
      await withRunFiles(profile, async (put) => {
        const args = ["exec", ...(req.sessionId ? ["resume", "--all"] : []), "--json", "--skip-git-repo-check",
          "-c", FILE_CREDENTIALS, "-c", 'approval_policy="never"'];
        const api = await readCodexApi(profile);
        if (api) {
          args.push("-c", 'model_provider="vag"', "-c", 'model_providers.vag.name="VAG API"',
            "-c", "model_providers.vag.base_url=" + tomlString(api.baseUrl),
            "-c", 'model_providers.vag.wire_api="responses"', "-c", 'model_providers.vag.env_key="VAG_CODEX_API_KEY"',
            "-c", 'shell_environment_policy.exclude=["VAG_CODEX_API_KEY"]');
        }
        const model = req.model || api?.model;
        if (model) args.push("-m", model);
        if (req.effort) args.push("-c", "model_reasoning_effort=" + tomlString(req.effort));
        const bridge = req.workspaceMode === "vps-workspace" ? undefined : req.mcpBridge;
        if (req.workspaceMode !== "vps-workspace") {
          args.push("-c", 'sandbox_mode="read-only"');
          if (bridge) {
            const key = "mcp_servers." + (bridge.serverName ?? "vag_local");
            args.push("-c", key + ".url=" + tomlString(bridge.url), "-c",
              key + ".bearer_token_env_var=" + tomlString(BRIDGE_TOKEN_ENV),
              "-c", key + ".tool_timeout_sec=930"); // Ten minutes for the operator, five for the command, plus transport.
          }
        } else {
          args.push("-c", req.permissionMode === "plan" ? 'sandbox_mode="read-only"' : 'sandbox_mode="workspace-write"');
        }
        const paths: string[] = [];
        for (const [i, image] of (req.images ?? []).entries()) {
          paths.push(await put("image-" + i + "." + IMAGE_EXTENSIONS[image.mediaType],
            Buffer.from(image.dataBase64, "base64")));
        }
        for (const imagePath of paths) args.push("--image", relative(ctx.cwd, imagePath));
        if (req.sessionId) args.push(req.sessionId);
        args.push("-");
        const command = commandFor(opts, profile, await entry(), args, ctx.signal);
        if (api) command.env.VAG_CODEX_API_KEY = api.apiKey;
        if (bridge) command.env[BRIDGE_TOKEN_ENV] = bridge.token;
        await streamRun(execute, { ...command, cwd: ctx.cwd, input: stdinPrompt(req) }, ctx.sink, createCodexParser);
      });
    },
  };
}
