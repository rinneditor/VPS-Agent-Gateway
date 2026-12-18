import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { claudeChannel } from "../src/runners/native-claude.js";
import { codexTurn, type AppServerSession } from "../src/runners/native-codex.js";
import { negotiateNative } from "../src/sdk/client.js";
import type { NativeCapabilities } from "../src/sdk/protocol.js";

test("Codex binds both thread and turn, rejects unexpected roots before input and tracks tool failure", async () => {
  const env = { environmentId: "lease", cwd: "/project", runtimeWorkspaceRoots: ["/project"] };
  for (const badRoot of [true, false]) {
    let submitted = false, answered = false;
    const session: AppServerSession = {
      async call(method, p) {
        if (method === "environment/status") return { status: "ready" };
        assert.deepEqual(p.environments, [env]);
        if (method === "thread/start") return { thread: { id: "thread" }, approvalPolicy: "on-request", cwd: env.cwd,
          runtimeWorkspaceRoots: [badRoot ? "/other" : env.cwd], sandbox: { type: "workspaceWrite",
            writableRoots: [env.cwd], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true } };
        assert.equal(method, "turn/start");
        submitted = true;
        return { turn: { id: "turn" } };
      },
      events: (async function* () {
        const ids = { threadId: "thread", turnId: "turn" };
        yield { id: 1, method: "item/tool/requestUserInput", params: { ...ids, questions: [{ id: "q", question: "Which?" }] } };
        yield { method: "item/completed", params: { ...ids, item: { id: "item", type: "commandExecution", status: "failed", exitCode: 0 } } };
        yield { method: "turn/completed", params: { ...ids, turn: { status: "completed", id: "turn" } } };
      })(),
      async answer(_id, result) { answered = true; assert.deepEqual(result, { answers: { q: { answers: ["A"] } } }); },
    };
    const run = codexTurn(session, { message: "fixture" }, { signal: new AbortController().signal, emit() {},
      async ask() { return { requestId: "mock", answers: ["A"] }; } }, env, "default");
    if (badRoot) await assert.rejects(run, { code: "BINDING_CHANGED" });
    else assert.deepEqual(await run, { success: false });
    assert.equal(submitted, !badRoot);
    assert.equal(answered, !badRoot);
  }
});

test("Claude MCP advertises only allowed tools and refuses unlisted calls", async () => {
  const { requests, responses, drained } = claudeChannel("plan", ["Read"]);
  const json = (value: object) => JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n";
  requests.write(json({ id: 1, method: "initialize", params: { capabilities: {} } }));
  responses.write(json({ id: 1, result: { capabilities: { tools: {}, resources: {} } } }));
  requests.write(json({ method: "notifications/initialized" }));
  requests.write(json({ id: 2, method: "tools/list" }));
  assert.equal(drained(), false);
  responses.write(json({ id: 2, result: { tools: [{ name: "Bash" }, { name: "Read" }] } }));
  assert.equal(drained(), true);
  const out = responses.read().toString();
  assert.ok(out.includes("Read") && !out.includes("Bash") && !out.includes("resources"));
  const error = once(requests, "error");
  requests.write(json({ id: 3, method: "tools/call", params: { name: "Bash" } }));
  await error;
  responses.destroy();
});

test("native negotiation requires complementary direction, matching versions and permission intersection", () => {
  const caps: NativeCapabilities = { version: 1, nodeId: "n", bootId: "b", adapters: [
    { cli: "codex", remotePart: "role", transport: "codex-exec-ws", cliVersion: "0.178.0", available: true,
      permissions: ["plan"], features: ["workspace-bound", "cancel"] }] };
  const local: NativeCapabilities = { ...caps, adapters: [{ ...caps.adapters[0]!, remotePart: "executor" }] };
  assert.equal(negotiateNative(caps, caps, "role", "codex", "plan"), undefined);
  assert.equal(negotiateNative(caps, local, "role", "codex", "plan"), "codex-exec-ws");
  assert.equal(negotiateNative(caps, local, "role", "codex", "auto"), undefined);
  local.adapters[0]!.cliVersion = "unknown";
  assert.equal(negotiateNative(caps, local, "role", "codex", "plan"), undefined);
});

test("B2 read-only proof controls discovery, pagination, refresh, calls and source restart", async () => {
  for (const forbidden of ["Bash", "Write", "Edit", "alias", "restart", "premature", "removed"]) {
    const source = ["Read"];
    const { requests, responses } = claudeChannel("default", source);
    source.push("Bash");
    const received: string[] = [];
    requests.on("data", data => { const msg = JSON.parse(data); if (msg.method === "tools/call") received.push(msg.params.name); });
    const line = (msg: object) => JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n";
    requests.write(line({ id: 1, method: "initialize", params: {} }));
    responses.write(line({ id: 1, result: { capabilities: { tools: {} } } }));
    requests.write(line({ method: "notifications/initialized" }));
    requests.write(line({ id: 2, method: "tools/list" }));
    responses.write(line({ id: 2, result: { tools: [{ name: "Read" }, { name: "Bash" }], nextCursor: "next" } }));
    const error = once(requests, "error");
    const call = (id: number, name: string) => requests.write(line({ id, method: "tools/call", params: { name } }));
    if (forbidden === "premature") call(3, "Read");
    else {
      requests.write(line({ id: 3, method: "tools/list", params: { cursor: "next" } }));
      responses.write(line({ id: 3, result: { tools: [{ name: "Edit" }, { name: "Write" }] } }));
      call(4, "Read");
      responses.write(line({ id: 4, result: {} }));
      requests.write(line({ id: 5, method: "tools/list" }));
      responses.write(line({ id: 5, result: { tools: [{ name: "Bash" }, ...(forbidden === "removed" ? [] : [{ name: "Read" }])] } }));
      assert.doesNotMatch(responses.read().toString(), /Bash|Edit|Write/);
      if (forbidden === "restart") requests.write(line({ id: 6, method: "initialize", params: {} }));
      else call(6, forbidden === "removed" ? "Read" : forbidden);
    }
    await error;
    assert.deepEqual(received, forbidden === "premature" ? [] : ["Read"]);
    responses.destroy();
  }
});

test("C1 read-only thread cannot satisfy default or auto and unverified modes remain hidden", async () => {
  const { capabilities } = await import("../src/runners/native.js");
  const caps = await capabilities({
    async probe() { return { version: "0.178.0", handshake: true, controlledHandshake: true, isolated: true,
      permissions: ["plan", "default", "auto"], verifiedPermissions: ["plan"], noCredentials: true,
      groupCleanup: true, networkBound: true, workspaceBound: true }; },
    async launch() { throw Error(); },
  }, true);
  assert.deepEqual(caps[0]?.permissions, ["plan"]);
  for (const mode of ["default", "auto"] as const) {
    const session: AppServerSession = { async call(method) {
      if (method === "environment/status") return { status: "ready" };
      assert.equal(method, "thread/start");
      return { cwd: "/project", runtimeWorkspaceRoots: ["/project"], approvalPolicy: mode === "auto" ? "never" : "on-request",
        sandbox: { type: "readOnly", networkAccess: false } };
    }, events: (async function* () {})(), async answer() {} };
    await assert.rejects(codexTurn(session, { message: "never sent" }, { signal: new AbortController().signal,
      emit() {}, async ask() { throw Error(); } }, { environmentId: "env", cwd: "/project", runtimeWorkspaceRoots: ["/project"] },
    mode), { code: "CAPABILITY_UNAVAILABLE" });
  }
});
