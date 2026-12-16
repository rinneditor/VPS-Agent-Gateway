import assert from "node:assert/strict";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { once } from "node:events";
import { ProfileStore } from "../src/security/profiles.js";
import { createAntigravityParser } from "../src/runners/antigravity.js";
import { createClaudeParser } from "../src/runners/claude-code.js";
import { createCodexParser } from "../src/runners/codex.js";
import { classifyCliFailure } from "../src/runners/common.js";
import type { JsonRecord, RunDetail } from "../src/runners/common.js";
import { createRunners } from "../src/runners/index.js";
import { spawnManaged } from "../src/runners/process.js";
import type { RunChatRequest } from "../src/sdk/protocol.js";
import { deferred, mockExecutor, png, scratch } from "./fixtures.js";

function parsed(create: typeof createClaudeParser, events: JsonRecord[]) {
  let session: unknown;
  let failures = 0;
  const details: RunDetail[] = [];
  const parse = create({
    session(id) { if (id) session = id; },
    emit(event) { details.push(event); },
    fail() { failures++; },
  });
  for (const event of events) parse(event);
  return { session, failures, details, types: details.map((event) => event.type) };
}

test("Claude maps partial text, thinking, tools, usage and the session without repeating final text", () => {
  const run = parsed(createClaudeParser, [
    { type: "system", subtype: "init", session_id: "claude-1" },
    { type: "stream_event", event: { type: "message_start", message: { id: "m1" } } },
    { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { thinking: "Consider" } } },
    { type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { text: "Hello" } } },
    { type: "assistant", message: { id: "m1", content: [
      { type: "thinking", thinking: "Consider" }, { type: "text", text: "Hello" },
      { type: "tool_use", id: "x", name: "test", input: { a: 1 } },
    ] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] } },
    { type: "result", result: "Hello", usage: { input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 1 } },
  ]);
  assert.equal(run.session, "claude-1");
  assert.deepEqual(run.types, ["thinking", "text_delta", "tool_call", "tool_result", "usage"]);
  assert.deepEqual(run.details.at(-1), { type: "usage", inputTokens: 4, outputTokens: 2, cacheReadTokens: 1 });
});

test("Codex maps JSONL thread, reasoning, text, tools and usage", () => {
  const run = parsed(createCodexParser, [
    { type: "thread.started", thread_id: "codex-1" },
    { type: "item.completed", item: { type: "reasoning", id: "a", text: "Consider" } },
    { type: "item.completed", item: { type: "agent_message", id: "b", text: "Hello" } },
    { type: "item.started", item: { type: "mcp_tool_call", id: "x", server: "vag_local", tool: "test", arguments: { a: 1 } } },
    { type: "item.updated", item: { type: "mcp_tool_call", id: "x" } },
    { type: "item.completed", item: { type: "mcp_tool_call", id: "x", result: { ok: true } } },
    { type: "turn.completed", usage: { input_tokens: 9, output_tokens: 3, cached_input_tokens: 2 } },
  ]);
  assert.equal(run.session, "codex-1");
  assert.deepEqual(run.types, ["thinking", "text_delta", "tool_call", "tool_result", "usage"]);
  assert.deepEqual(run.details[2], { type: "tool_call", callId: "x", name: "vag_local.test", input: { a: 1 } });
  assert.deepEqual(run.details.at(-1), { type: "usage", inputTokens: 9, outputTokens: 3, cacheReadTokens: 2 });
});

test("Codex streams append-only text and reasoning snapshots by item ID and completes legacy items", () => {
  const run = parsed(createCodexParser, [
    { type: "item.started", item: { id: "a", type: "agent_message", text: "" } },
    { type: "item.updated", item: { id: "a", type: "agent_message", text: "你" } },
    { type: "item.updated", item: { id: "b", type: "reasoning", summary: "Review" } },
    { type: "item.updated", item: { id: "a", type: "agent_message", text: "altered snapshot" } },
    { type: "item.updated", item: { id: "a", type: "agent_message", text: "你好" } },
    { type: "item.completed", item: { id: "a", type: "agent_message", text: "你好！" } },
    { type: "item.completed", item: { id: "a", type: "agent_message", text: "你好！" } },
    { type: "item.completed", item: { id: "b", type: "reasoning", summary: "Review" } },
    { type: "item.updated", item: { type: "agent_message", text: "legacy" } },
    { type: "item.completed", item: { type: "agent_message", text: "legacy" } },
    { type: "item.completed", item: { id: "c", type: "reasoning", text: "end" } },
  ]);
  assert.deepEqual(run.details, [
    { type: "text_delta", delta: "你" }, { type: "thinking", delta: "Review" }, { type: "text_delta", delta: "好" },
    { type: "text_delta", delta: "！" }, { type: "text_delta", delta: "legacy" }, { type: "thinking", delta: "end" },
  ]);
});

test("CLI failures have stable codes and safe messages", () => {
  for (const [text, code] of [
    ["not logged in", "CLI_AUTH_EXPIRED"], ["authentication required", "CLI_AUTH_EXPIRED"],
    ["token_expired", "CLI_AUTH_EXPIRED"], ["invalid_grant", "CLI_AUTH_EXPIRED"],
    ["OAuth credentials already expired", "CLI_AUTH_EXPIRED"], ["Too many requests", "CLI_QUOTA_EXCEEDED"],
    ["insufficient_quota", "CLI_QUOTA_EXCEEDED"], ["usage limit", "CLI_QUOTA_EXCEEDED"],
    ["unknown model", "CLI_MODEL_UNAVAILABLE"], ["model_not_found", "CLI_MODEL_UNAVAILABLE"],
    ["thread not found", "CLI_SESSION_NOT_FOUND"], ["cannot resume", "CLI_SESSION_NOT_FOUND"],
    ["unexpected exit", "CLI_RUN_FAILED"],
  ]) {
    const error = classifyCliFailure("\x1b[31m" + text + "\x1b[0m private-fixture-value");
    assert.equal(error.code, code);
    assert.ok(!error.message.includes("private-fixture-value"));
  }
});

test("AGY maps official init, step updates, tool lifecycle and result", () => {
  const run = parsed(createAntigravityParser, [
    { event: "init", conversation_id: "agy-1", init: { cwd: "/profile/empty-cwd" } },
    { event: "step_update", step_update: { conversation_id: "agy-1", step_index: 1, step_type: "thinking", text_delta: "Consider" } },
    { event: "step_update", step_update: { step_index: 2, step_type: "agent_response", text_delta: "Hi" } },
    { event: "step_update", step_update: { step_index: 3, step_type: "tool", state: "ACTIVE", tool_name: "test", tool_input: { a: 1 } } },
    { event: "step_update", step_update: { step_index: 3, step_type: "tool", state: "DONE", tool_output: "ok" } },
    { event: "result", result: { status: "SUCCESS", response: "Hi", usage: { input_tokens: 8, output_tokens: 2, cache_read_tokens: 1 } } },
  ]);
  assert.equal(run.session, "agy-1");
  assert.deepEqual(run.types, ["thinking", "text_delta", "tool_call", "tool_result", "usage"]);
  assert.deepEqual(run.details[3], { type: "tool_result", callId: "step-3", output: "ok", isError: false });
  assert.equal(parsed(createAntigravityParser, [{ event: "result", result: { status: "ERROR" } }]).failures, 1);
});

test("runners use private MCP config, stdin prompts and delete their files after successful runs", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  const req: RunChatRequest = { profileId: "p", runId: "r", message: "stdin-marker", systemPrompt: "private rules",
    sessionId: "previous", effort: "high", model: "example", permissionMode: "auto", mcpBridge: {
      url: "http://127.0.0.1:19000/mcp", token: "bridge-test-token",
    } };
  const runners = createRunners({ probeHome: store.home, execute: mockExecutor(async (command) => {
    const args = command.args;
    assert.match(command.input ?? "", /stdin-marker/);
    assert.ok(args.every((arg) => !arg.includes("stdin-marker") && !arg.includes("private rules")));
    if (command.bin === "claude") {
      assert.ok(args.includes("--strict-mcp-config"));
      assert.equal(command.env.MCP_TOOL_TIMEOUT, "930000");
      assert.equal(command.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT, "930000");
      assert.equal(args[args.indexOf("--disallowedTools") + 1], "Bash,Read,Edit,Write,Glob,Grep");
      assert.equal(args[args.indexOf("--permission-mode") + 1], "dontAsk");
      const file = args[args.indexOf("--mcp-config") + 1]!;
      if (process.platform !== "win32") assert.equal((await lstat(file)).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { mcpServers: { vag_local: {
        type: "http", url: req.mcpBridge?.url, headers: { Authorization: "Bearer bridge-test-token" },
      } } });
      assert.ok(command.cwd.endsWith("empty-cwd"));
    } else if (command.bin === "codex") {
      assert.deepEqual(args.slice(0, 3), ["exec", "resume", "--all"]);
      assert.deepEqual(args.slice(-2), ["previous", "-"]);
      assert.ok(args.includes('sandbox_mode="read-only"'));
      assert.ok(args.includes('mcp_servers.vag_local.bearer_token_env_var="VAG_MCP_BRIDGE_TOKEN"'));
      assert.ok(args.includes('mcp_servers.vag_local.tool_timeout_sec=930'));
      assert.ok(args.every((arg) => !arg.includes("bridge-test-token")));
      assert.equal(command.env.VAG_MCP_BRIDGE_TOKEN, "bridge-test-token");
      const file = resolve(command.cwd, args[args.indexOf("--image") + 1]!);
      assert.deepEqual(await readFile(file), png);
      if (process.platform !== "win32") assert.equal((await lstat(file)).mode & 0o777, 0o600);
    } else {
      assert.deepEqual(args.slice(0, 4), ["--input-format", "stream-json", "--output-format", "stream-json"]);
      assert.ok(!args.includes("-p") && !args.includes("--print"));
      assert.equal(JSON.parse(command.input!).event, "user");
      assert.ok(args.includes("--settings"));
      assert.ok(args.includes("--sandbox"));
      assert.ok(!args.includes("--mode"));
      assert.equal(args[args.indexOf("--conversation") + 1], "previous");
      const settings = JSON.parse(await readFile(args[args.indexOf("--settings") + 1]!, "utf8"));
      assert.ok(command.cwd.endsWith("empty-cwd"));
      assert.equal(command.env.GEMINI_FORCE_FILE_STORAGE, "true");
      const gemini = join(command.env.HOME!, ".gemini");
      const bridge = JSON.parse(await readFile(join(gemini, "config", "mcp_config.json"), "utf8"));
      assert.equal("mcpServers" in settings, false);
      assert.deepEqual(settings.permissions.allow, ["mcp(vag_local/*)"]);
      assert.equal(bridge.mcpServers.vag_local.serverUrl, req.mcpBridge?.url);
      assert.equal(bridge.mcpServers.vag_local.headers.Authorization, "Bearer bridge-test-token");
      await writeFile(join(gemini, "antigravity-cli", "session-marker"), "profile state");
    }
    return 0;
  }) });
  for (const cli of ["claude-code", "codex", "antigravity"] as const) {
    await store.create(cli, cli);
    const profile = await store.get(cli);
    await runners[cli].run(profile, { ...req, profileId: profile.id, images: cli === "codex"
      ? [{ mediaType: "image/png", dataBase64: png.toString("base64") }] : undefined }, {
      cwd: profile.emptyCwd, signal: new AbortController().signal,
      sink: { session() {}, emit() {}, fail() {} },
    });
    assert.deepEqual(await readdir(profile.tmp), []);
    if (cli === "antigravity") {
      assert.equal(await readFile(join(profile.home, ".gemini", "antigravity-cli", "session-marker"), "utf8"),
        "profile state");
      await assert.rejects(lstat(join(profile.home, ".gemini", "config", "mcp_config.json")), { code: "ENOENT" });
    }
  }
});

test("each native runner applies the requested VPS workspace permission mode and preserves legacy defaults", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  const cases = [
    [undefined, undefined, 'sandbox_mode="workspace-write"', undefined],
    ["plan", "plan", 'sandbox_mode="read-only"', "plan"],
    ["default", "default", 'sandbox_mode="workspace-write"', "accept-edits"],
    ["auto", "acceptEdits", 'sandbox_mode="workspace-write"', "auto"],
  ] as const;
  let args: string[] = [];
  const runners = createRunners({ probeHome: store.home, execute: mockExecutor(command => {
    args = command.args;
    return 0;
  }) });
  for (const cli of ["claude-code", "codex", "antigravity"] as const) {
    await store.create(cli, cli);
    const profile = await store.get(cli);
    for (const [permissionMode, claude, codex, agy] of cases) {
      await runners[cli].run(profile, { profileId: cli, message: "hello", workspaceMode: "vps-workspace", permissionMode }, {
        cwd: store.workspacesRoot, signal: new AbortController().signal,
        sink: { session() {}, emit() {}, fail() {} },
      });
      if (cli === "codex") assert.deepEqual(args.filter(arg => arg.startsWith("sandbox_mode=")), [codex]);
      else {
        const flag = cli === "antigravity" ? "--mode" : "--permission-mode";
        const expected = cli === "antigravity" ? agy : claude;
        assert.equal(args.includes(flag), expected !== undefined);
        if (expected) assert.equal(args[args.indexOf(flag) + 1], expected);
      }
    }
  }
});

test("Codex passes PNG and JPEG paths independently and clears both attachments", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("multi", "codex");
  const profile = await store.get("multi");
  const jpeg = Buffer.from("ffd8ffda0008010100003f0001ffd9", "hex");
  const paths: string[] = [];
  const previousToken = process.env.VAG_MCP_BRIDGE_TOKEN;
  process.env.VAG_MCP_BRIDGE_TOKEN = "parent-only-token";
  t.after(() => {
    if (previousToken === undefined) delete process.env.VAG_MCP_BRIDGE_TOKEN;
    else process.env.VAG_MCP_BRIDGE_TOKEN = previousToken;
  });

  const runners = createRunners({ probeHome: store.home, execute: mockExecutor(async (command) => {
    assert.equal(command.env.VAG_MCP_BRIDGE_TOKEN, undefined);
    for (const [i, arg] of command.args.entries()) {
      if (arg === "--image") paths.push(resolve(command.cwd, command.args[i + 1]!));
    }
    assert.equal(paths.length, 2);
    assert.deepEqual(await Promise.all(paths.map((path) => readFile(path))), [png, jpeg]);
    return 0;
  }) });
  await runners.codex.run(profile, {
    profileId: profile.id, message: "stdin", images: [
      { mediaType: "image/png", dataBase64: png.toString("base64") },
      { mediaType: "image/jpeg", dataBase64: jpeg.toString("base64") },
    ],
  }, {
    cwd: profile.emptyCwd, signal: new AbortController().signal,
    sink: { session() {}, emit() {}, fail() {} },
  });
  for (const path of paths) await assert.rejects(lstat(path), { code: "ENOENT" });
  assert.deepEqual(await readdir(profile.tmp), []);
});

test("Codex login selects file credentials before the login command", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("p", "codex");
  const p = await store.get("p");
  const runners = createRunners({ probeHome: store.home, execute: mockExecutor((command) => {
    assert.equal(command.env.CODEX_HOME, join(p.home, ".codex"));
    if (command.bin === "script") {
      assert.deepEqual(command.args, ["-qefc", "codex -c cli_auth_credentials_store=file login", "/dev/null"]);
      command.onOutput?.("stdout", "https://auth.example.test/authorize\n");
    } else {
      assert.deepEqual(command.args, ["-c", "cli_auth_credentials_store=file", "login", "status"]);
      command.onOutput?.("stderr", "Logged in using ChatGPT");
    }
    return 0;
  }) });
  assert.equal((await runners.codex.startLogin(p, { mode: "remote-browser", signal: new AbortController().signal,
    emit() {}, async openUrlViaCdp() {} })).status, "authenticated");
});

test("AGY remote login waits in ACP and forwards the browser code to its PTY", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("a", "antigravity");
  const profile = await store.get("a");
  const terminal = deferred();
  const browserOpened = deferred();
  const authorized = deferred();
  const writes: string[] = [];
  const events: string[] = [];
  const authUrl = "https://accounts.google.com/o/oauth2/auth?state=fixture";
  const runners = createRunners({ probeHome: store.home, authPollMs: 5, execute(command) {
    if (command.bin === "script") {
      assert.deepEqual(command.args, ["-qefc", "agy acp --login", "/dev/null"]);
      assert.equal(command.env.GEMINI_FORCE_FILE_STORAGE, "true");
      queueMicrotask(() => command.onOutput?.("stdout", authUrl + "\n"));
      return {
        done: terminal.promise.then(() => ({ code: 0, signal: null })),
        async stop() { terminal.resolve(); },
        async writeInput(value) { writes.push(value); terminal.resolve(); },
      };
    }
    return mockExecutor(() => {
      command.onOutput?.("stdout", JSON.stringify({ authenticated: writes.length > 0 }));
      return 0;
    })(command);
  } });
  const login = runners.antigravity.startLogin(profile, {
    mode: "remote-browser", signal: AbortSignal.timeout(2000),
    emit: (event) => { events.push(event.type); },
    async openUrlViaCdp(url) {
      assert.equal(url, authUrl);
      return { async waitForCode() { browserOpened.resolve(); await authorized.promise; return "synthetic-code"; } };
    },
  });
  await Promise.race([browserOpened.promise, login.then(() => { throw new Error("ACP exited before browser authorization."); })]);
  assert.deepEqual(writes, []);
  authorized.resolve();
  assert.equal((await login).status, "authenticated");
  assert.deepEqual(events, ["waiting", "browser_opened"]);
  assert.deepEqual(writes, ["synthetic-code\n"]);
});

test("AGY reports a signed-out profile from the native usage diagnostic", async (t) => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("a", "antigravity");
  const a = await store.get("a");
  const runners = createRunners({ probeHome: store.home, execute: mockExecutor((command) => {
    command.onOutput?.("stderr", "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.");
    return 1;
  }) });
  assert.equal((await runners.antigravity.authStatus(a)).status, "unauthenticated");
});

test("managed subprocess terminates on abort", { timeout: 8000 }, async (t) => {
  const data = await scratch(t);
  const abort = new AbortController();
  const ready = deferred();
  const child = spawnManaged({
    bin: process.execPath, args: ["-e", 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000);'],
    cwd: data, env: {}, signal: abort.signal, onOutput: (_channel, chunk) => { if (chunk.includes("ready")) ready.resolve(); },
  });
  t.after(() => child.stop());
  await Promise.race([ready.promise, child.done.then(() => { throw new Error("process exited without readiness"); })]);
  const notified = once(abort.signal, "abort");
  abort.abort();
  await notified;
  const result = await child.done;
  assert.equal(result.code, null);
  assert.ok(result.signal);
});

test("AGY accepts a usage envelope but never treats unrecognized diagnostics as credentials", async t => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("a", "antigravity");
  const profile = await store.get("a");
  for (const [output, expected] of [
    [{ status: "unknown" }, "unknown"], [{ message: "temporary failure" }, "unknown"],
    [{ status: "error", authenticated: true }, "unknown"], [{ status: "authenticated", authenticated: false }, "unknown"],
    [{ authenticated: false }, "unauthenticated"], [{ status: "expired" }, "expired"],
    [{ authenticated: true }, "authenticated"], [{ status: "SUCCESS", response: "80% remaining",
      usage: { total_tokens: 0 }, command: { name: "usage", data: {} } }, "authenticated"],
  ] as const) {
    const runner = createRunners({ probeHome: store.home, execute: mockExecutor(c => {
      c.onOutput?.("stdout", JSON.stringify(output));
      return 0;
    }) });
    assert.equal((await runner.antigravity.authStatus(profile)).status, expected);
  }
});

test("a stale Codex file cannot override an inconclusive CLI", async t => {
  const store = await ProfileStore.open(await scratch(t));
  await store.create("b", "codex");
  const profile = await store.get("b");
  const path = join(profile.home, ".codex", "auth.json");
  const body = JSON.stringify({ tokens: { access_token: "synthetic" } });
  await writeFile(path, body);
  const runner = createRunners({ probeHome: store.home, execute: mockExecutor(() => 1) });
  assert.equal((await runner.codex.authStatus(profile)).status, "unknown");
  assert.equal(await readFile(path, "utf8"), body);
});
