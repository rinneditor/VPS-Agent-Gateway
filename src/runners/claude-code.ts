import { GatewayError } from "../security/guard.js";
import { readCliApi, type Profile } from "../security/profiles.js";
import { array, authStatus, commandFor, detect, emitDelta, emitUsage, httpBridge, loginViaPty,
  parseRecord, record, redactRunSink, streamRun, string, withRunFiles } from "./common.js";
import type { CliRunner, JsonRecord, RunnerOptions, RunSink } from "./common.js";
import { capture, spawnManaged } from "./process.js";

const BIN = "claude";

export function createClaudeParser(sink: RunSink): (event: JsonRecord) => void {
  const streamed = new Set<unknown>();
  let partialMessage: string | undefined;
  let output = false;
  return (event) => {
    sink.session(event.session_id);
    if (event.type === "stream_event") {
      const stream = record(event.event);
      if (stream.type === "message_start") {
        partialMessage = string(record(stream.message).id);
        streamed.clear();
      }
      if (stream.type === "content_block_delta" || stream.type === "content_block_start") {
        const part = record(stream.delta ?? stream.content_block);
        if (emitDelta(sink, "text_delta", part.text)) {
          output = true;
          streamed.add(stream.index);
        }
        if (emitDelta(sink, "thinking", part.thinking)) streamed.add(stream.index);
      }
    } else if (event.type === "assistant") {
      const message = record(event.message);
      if (partialMessage && message.id && message.id !== partialMessage) streamed.clear();
      for (const [index, value] of array(message.content).entries()) {
        const part = record(value);
        if (part.type === "text" && !streamed.has(index)) output = emitDelta(sink, "text_delta", part.text) || output;
        if (part.type === "thinking" && !streamed.has(index)) emitDelta(sink, "thinking", part.thinking);
        if (part.type === "tool_use" && typeof part.id === "string" && typeof part.name === "string") {
          sink.emit({ type: "tool_call", callId: part.id, name: part.name, input: part.input });
        }
      }
      streamed.clear();
    } else if (event.type === "user") {
      for (const value of array(record(event.message).content)) {
        const part = record(value);
        if (part.type === "tool_result" && typeof part.tool_use_id === "string") {
          sink.emit({ type: "tool_result", callId: part.tool_use_id, output: part.content,
            isError: part.is_error === true });
        }
      }
    } else if (event.type === "result") {
      if (event.is_error === true || (typeof event.subtype === "string" && event.subtype.startsWith("error"))) {
        sink.fail(event.error, event.errors, event.result, event.message, event.subtype);
      } else if (!output) {
        output = emitDelta(sink, "text_delta", event.result);
      }
      emitUsage(sink, event.usage);
    }
  };
}

export function claudeRunner(opts: RunnerOptions): CliRunner {
  const execute = opts.execute ?? spawnManaged;
  const getAuth = async (profile: Profile, signal?: AbortSignal) => {
    try {
      const result = await capture(execute, commandFor(opts, profile, BIN, ["auth", "status", "--json"], signal));
      const info = parseRecord(result.stdout);
      if (info.loggedIn === true && result.code === 0) return authStatus("authenticated", info.email);
      if (info.expired === true || info.status === "expired") return authStatus("expired", info.email);
      if (info.loggedIn === false) return authStatus("unauthenticated");
      return authStatus("unknown");
    } catch {
      signal?.throwIfAborted();
      return authStatus("unknown");
    }
  };
  return {
    detect: () => detect(opts, "claude-code", BIN, true),
    authStatus: getAuth,
    startLogin: (profile, ctx) => loginViaPty(opts, profile, ctx, "claude auth login", getAuth,
      ctx.mode === "client-proxy" ? {
        manualCodeWithState: true,
        prepareCommand: (command) => ({
          ...command, env: { ...command.env, CLAUDE_CODE_FULL_SIGN_IN_LINK: "1" },
        }),
      } : undefined),
    async run(profile, req, ctx) {
      await withRunFiles(profile, async (put) => {
        const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
        if (req.sessionId) args.push("--resume", req.sessionId);
        if (req.model) args.push("--model", req.model);
        if (req.effort) args.push("--effort", req.effort);
        if (req.systemPrompt) args.push("--append-system-prompt-file", await put("system-prompt.txt", req.systemPrompt));
        if (req.workspaceMode !== "vps-workspace") {
          const mcpServers = req.mcpBridge
            ? { [req.mcpBridge.serverName ?? "vag_local"]: { type: "http", ...httpBridge(req.mcpBridge) } }
            : {};
          args.push("--mcp-config", await put("mcp-config.json", JSON.stringify({ mcpServers })),
            "--strict-mcp-config", "--disallowedTools", "Bash,Read,Edit,Write,Glob,Grep",
            "--tools", "", "--permission-mode", "dontAsk");
          if (req.mcpBridge) args.push("--allowedTools", "mcp__" + (req.mcpBridge.serverName ?? "vag_local") + "__*");
        } else if (req.permissionMode) {
          args.push("--permission-mode", req.permissionMode === "auto" ? "acceptEdits" : req.permissionMode);
        }
        let input = req.message;
        if (req.images?.length) {
          args.push("--input-format", "stream-json");
          input = JSON.stringify({ type: "user", parent_tool_use_id: null, session_id: req.sessionId ?? "",
            message: { role: "user", content: [
            { type: "text", text: req.message },
            ...req.images.map((image) => ({
              type: "image", source: { type: "base64", media_type: image.mediaType, data: image.dataBase64 },
            })),
          ] } }) + "\n";
        }
        const command = commandFor(opts, profile, BIN, args, ctx.signal);
        const api = profile.cli === "claude-code" ? await readCliApi(profile, "claude-code") : undefined;
        if (api) {
          command.env.ANTHROPIC_BASE_URL = api.baseUrl;
          command.env.ANTHROPIC_API_KEY = api.apiKey;
          command.env.ANTHROPIC_MODEL = api.model;
        }
        if (req.workspaceMode !== "vps-workspace" && req.mcpBridge) {
          command.env.MCP_TOOL_TIMEOUT = "930000";
          command.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT = "930000";
        }
        await streamRun(execute, { ...command, cwd: ctx.cwd, input }, redactRunSink(ctx.sink, api?.apiKey), createClaudeParser);
      }).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new GatewayError(503, "CLI_UNAVAILABLE", "Claude Code is unavailable.");
        }
        throw error;
      });
    },
  };
}
