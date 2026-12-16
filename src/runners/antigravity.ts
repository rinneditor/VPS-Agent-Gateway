import { mkdir, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { buildCleanChildEnv } from "../security/guard.js";
import { ensureAntigravityState } from "../security/profiles.js";
import type { Profile } from "../security/profiles.js";
import { authStatus, commandFor, count, detect, emitDelta, emitUsage, httpBridge, loginViaPty,
  parseRecord, record, stdinPrompt, streamRun, string, withRunFiles } from "./common.js";
import type { CliRunner, JsonRecord, RunnerOptions, RunSink } from "./common.js";
import { capture, spawnManaged } from "./process.js";
import type { Command } from "./process.js";

const BIN = "agy";
const STREAM_FLAGS = ["--input-format", "stream-json", "--output-format", "stream-json"] as const;

function useFileCredentials(command: Command): Command {
  return { ...command, env: { ...command.env, GEMINI_FORCE_FILE_STORAGE: "true" } };
}

export function createAntigravityParser(sink: RunSink): (event: JsonRecord) => void {
  const tools = new Map<string, string>();
  let output = false;
  return (event) => {
    const kind = event.event ?? event.type;
    const data = record(kind === "init" ? event.init : kind === "result" ? event.result : event.step_update);
    sink.session(event.conversation_id ?? event.session_id ?? data.conversation_id ?? data.session_id);
    if (kind === "step_update") {
      const thinking = data.thinking_delta ?? data.reasoning_delta;
      emitDelta(sink, "thinking", thinking ?? (data.step_type === "thinking" ? data.text_delta : undefined));
      if (data.step_type !== "thinking" && data.step_type !== "tool") {
        output = emitDelta(sink, "text_delta", data.text_delta) || output;
      }
      const step = count(data.step_index);
      const key = step === undefined ? string(data.tool_call_id) : String(step);
      const name = string(data.tool_name);
      if (key && (data.step_type === "tool" || name)) {
        if (!tools.has(key)) {
          const id = string(data.tool_call_id) ?? "step-" + key;
          tools.set(key, id);
          sink.emit({ type: "tool_call", callId: id, name: name ?? "tool",
            input: data.tool_input ?? data.arguments ?? null });
        }
        if (data.state === "DONE" || data.state === "ERROR" || data.state === "FAILED") {
          const id = tools.get(key) ?? key;
          sink.emit({ type: "tool_result", callId: id,
            output: data.tool_output ?? data.tool_result ?? data.error ?? data.text_delta ?? null,
            isError: data.state !== "DONE" || Boolean(data.error) });
          tools.delete(key);
        }
      }
    } else if (kind === "message" && event.role !== "user") {
      output = emitDelta(sink, "text_delta", event.content ?? event.delta) || output;
    } else if (kind === "thinking") {
      emitDelta(sink, "thinking", event.delta ?? event.content);
    } else if (kind === "tool_use") {
      const id = string(event.tool_id ?? event.call_id);
      const name = string(event.tool_name);
      if (id && name) sink.emit({ type: "tool_call", callId: id, name, input: event.parameters ?? event.input });
    } else if (kind === "tool_result") {
      const id = string(event.tool_id ?? event.call_id);
      if (id) sink.emit({ type: "tool_result", callId: id, output: event.output ?? event.content,
        isError: event.status === "error" || Boolean(event.error) });
    } else if (kind === "result") {
      const status = string(data.status ?? event.status)?.toUpperCase();
      if (status && status !== "SUCCESS" && status !== "OK") {
        sink.fail(data.error, data.message, data.response, event.error, event.message, event.response, status);
      } else if (!output) output = emitDelta(sink, "text_delta", data.response ?? event.response);
      emitUsage(sink, data.usage ?? event.usage ?? event.stats);
    }
  };
}

export function antigravityRunner(opts: RunnerOptions): CliRunner {
  const execute = opts.execute ?? spawnManaged;
  const getAuth = async (profile: Profile, signal?: AbortSignal) => {
    await ensureAntigravityState(profile);
    try {
      const result = await capture(execute, useFileCredentials(commandFor(opts, profile, BIN, ["usage", "--json"], signal)));
      const data = parseRecord(result.stdout);
      const status = string(data.status)?.toLowerCase();
      const detail = (string(data.error ?? data.message) ?? "") + "\n" +
        (result.code === 0 ? "" : result.stdout + "\n") + result.stderr;
      const success = data.authenticated === true || status === "authenticated";
      const negative = status === "unauthenticated" || status === "expired" || data.authenticated === false;
      if (success && (negative || data.error || (status && status !== "authenticated" && status !== "success"))) {
        return authStatus("unknown");
      }
      if (status === "expired" || /(?:credentials?|token|session)\s+(?:has\s+)?expired/i.test(detail)) {
        return authStatus("expired", data.email);
      }
      if (status === "unauthenticated" || data.authenticated === false ||
          /not logged in|not authenticated|sign in|login required|no credentials/i.test(detail)) {
        return authStatus("unauthenticated");
      }
      // Native usage returns a command envelope even in the absence of an authenticated flag.
      const usage = status === "success" && record(data.command).name === "usage" &&
        typeof data.response === "string" && /\d+(?:\.\d+)?%/.test(data.response) &&
        /remaining/i.test(data.response) && count(record(data.usage).total_tokens) !== undefined;
      if (result.code === 0 && !data.error && (success || usage)) {
        return authStatus("authenticated", data.email ?? record(data.account).email);
      }
    } catch {
      signal?.throwIfAborted();
    }
    return authStatus("unknown");
  };
  return {
    detect: () => detect(opts, "antigravity", BIN, false),
    authStatus: getAuth,
    async startLogin(profile, ctx) {
      await ensureAntigravityState(profile);
      return loginViaPty(opts, profile, ctx, BIN + " acp --login", getAuth, {
        pollForAuth: true, prepareCommand: useFileCredentials,
      });
    },
    async run(profile, req, ctx) {
      const persistentState = await ensureAntigravityState(profile);
      await withRunFiles(profile, async (put) => {
        const args: string[] = [...STREAM_FLAGS];
        if (req.sessionId) args.push("--conversation", req.sessionId);
        if (req.model) args.push("--model", req.model);
        if (req.effort) args.push("--effort", req.effort);
        let home = profile.home;
        if (req.workspaceMode !== "vps-workspace") {
          const name = req.mcpBridge?.serverName ?? "vag_local";
          const bridge = req.mcpBridge && httpBridge(req.mcpBridge);
          const mcpServers = bridge ? { [name]: { serverUrl: bridge.url, headers: bridge.headers } } : {};
          const settings = await put("settings.json", JSON.stringify({
            enableTerminalSandbox: true,
            allowNonWorkspaceAccess: false,
            toolPermission: "request-review",
            permissions: {
              deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)"],
              allow: bridge ? ["mcp(" + name + "/*)"] : [],
            },
          }));
          args.push("--sandbox", "--settings", settings);
          // AGY reads this fixed path under HOME. Keep session and credential state in the profile
          // while giving concurrent runs separate MCP definitions.
          home = join(dirname(settings), "home");
          const gemini = join(home, ".gemini");
          await mkdir(join(gemini, "config"), { recursive: true, mode: 0o700 });
          await symlink(persistentState, join(gemini, "antigravity-cli"),
            process.platform === "win32" ? "junction" : "dir");
          await put("home/.gemini/config/mcp_config.json", JSON.stringify({ mcpServers }));
        } else if (req.permissionMode) {
          args.push("--mode", req.permissionMode === "default" ? "accept-edits" : req.permissionMode);
        }
        const input = JSON.stringify({ event: "user", message: { content: stdinPrompt(req) } }) + "\n";
        const command = useFileCredentials({
          bin: BIN, args, signal: ctx.signal, cwd: ctx.cwd, input,
          env: buildCleanChildEnv({ ...opts, home }),
        });
        await streamRun(execute, command, ctx.sink, createAntigravityParser);
      });
    },
  };
}
