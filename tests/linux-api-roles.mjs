// Run after npm run build. Only a local fake provider is used, even with a real Codex binary.
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

function check(condition, message) {
  if (!condition) throw new Error(message);
}
const binary = process.env.VAG_TEST_CODEX_BIN;
check(process.platform === "linux" && binary, "Set VAG_TEST_CODEX_BIN to a native Linux Codex executable.");
const bundle = resolve("dist/vag.mjs");
const home = await mkdtemp(join(tmpdir(), "v20-"));
const data = join(home, "data");
const workspace = join(data, "workspaces", "demo");
const key = randomUUID();
const model = "gpt-6.2-sol";
const calls = [];
const provider = createServer(async (req, res) => {
  if (req.headers.authorization !== "Bearer " + key) { res.writeHead(401).end(); return; }
  if (req.url === "/v1/models") { res.end(JSON.stringify({ data: [{ id: model }] })); return; }
  if (req.method !== "POST" || req.url !== "/v1/responses") { res.writeHead(404).end(); return; }
  const body = [];
  for await (const c of req) body.push(c);
  const payload = Buffer.concat(body);
  calls.push({ hasKey: payload.includes(key), hasPrompt: payload.includes("Reply OK") });
  const id = String(calls.length);
  const item = { id: "msg_" + id, type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "OK", annotations: [] }] };
  const base = { id: "resp_" + id, model, object: "response", created_at: Math.floor(Date.now() / 1000),
    output: [], status: "in_progress" };
  const events = [
    { type: "response.created", response: base },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } },
    { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "OK" },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { ...base, output: [item], status: "completed",
      usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } },
  ];
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const [sequence_number, ev] of events.entries())
    res.write("event: " + ev.type + "\ndata: " + JSON.stringify({ ...ev, sequence_number }) + "\n\n");
  res.end();
});
provider.listen(0, "127.0.0.1");
await once(provider, "listening");
const baseUrl = "http://127.0.0.1:" + provider.address().port + "/v1";
const env = { PATH: "/usr/bin:/bin", TMPDIR: home, HOME: home, LANG: "C.UTF-8", VAG_HOME: data, VAG_TOKEN: randomUUID(),
  VAG_CLIENT_CODEX_BIN: binary, VAG_CLIENT_CODEX_API_URLS: baseUrl, VAG_CLIENT_WORKSPACES: "demo" };
let proc;
let root;
let grant;
const logs = [];
async function start() {
  proc = spawn(process.execPath, [bundle, "serve", "--port", "0"], { env, cwd: home, stdio: ["ignore", "pipe", "pipe"] });
  proc.stderr.on("data", chunk => logs.push(String(chunk)));
  const lines = createInterface({ input: proc.stdout });
  const got = await Promise.race([once(lines, "line"), once(proc, "exit").then(() => []),
    delay(10000, [], { ref: false })]);
  root = got[0]?.match(/^VAG listening on (http:\/\/127\.0\.0\.1:\d+)$/)?.[1];
  check(root, "Temporary VAG startup failed");
}
async function stop() {
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    const closed = once(proc, "close");
    proc.kill("SIGTERM");
    const timer = setTimeout(() => proc.kill("SIGKILL"), 8000);
    try { await closed; } finally { clearTimeout(timer); }
  }
}
async function request(route, body, status = 200, method = body ? "POST" : "GET") {
  const res = await fetch(root + "/v1/" + route, { method, redirect: "error",
    headers: { Authorization: "Bearer " + grant.token, "Content-Type": "application/json" },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(45000) });
  const raw = await res.text();
  check(!raw.includes(key) && !raw.includes(grant.token), "Secret in client data");
  check(res.status === status, route + " returned HTTP " + res.status + ", expected " + status);
  if (!res.headers.get("content-type")?.includes("event-stream")) return JSON.parse(raw);
  return raw.split("\n").filter(row => row.startsWith("data: ")).map(row => JSON.parse(row.slice(6)));
}
try {
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await start();
  const pair = spawnSync(process.execPath, [bundle, "client", "pair", "--stdio"], { env, cwd: home,
    input: JSON.stringify({ version: 1, clientId: randomUUID(), requestId: randomUUID(), label: "isolated smoke",
      scopes: ["node:read", "runs:use", "profiles:api"] }), encoding: "utf8", timeout: 12000 });
  check(pair.status === 0, "Pairing failed");
  grant = JSON.parse(pair.stdout);
  check(grant.scopes.length === 3, "Isolation check rejected API scopes");
  const { grantId, requestId, nodeId } = grant;
  await request("clients/self/activate", { grantId, requestId, nodeId });
  const info = await request("info");
  check(info.capabilities.includes("codex-api-roles-v1"), "API capability missing");
  console.log("isolated Codex", info.runners[0].version, "paired, provider is loopback-only mock");
  const config = { baseUrl, apiKey: key, model };
  check((await request("codex-api/models", config)).models[0] === model, "Models mismatch");
  await request("codex-api/test", config);
  const { slot } = await request("codex-api/create", { ...config, profile: "pool" }, 201);
  const input = { profileId: slot.profile, apiBinding: { instanceId: slot.instanceId, revision: slot.revision },
    permissionMode: "plan", workspaceMode: "vps-workspace", vpsWorkspace: "demo", model, timeoutSec: 30,
    message: "Reply OK. Do not run tools." };
  async function run(sessionId) {
    const events = await request("runs", { ...input, sessionId });
    const terminal = events.at(-1);
    console.log("Codex run", terminal?.type, terminal?.code ?? "", "provider calls", calls.length);
    check(terminal?.type === "completed" && terminal.exitCode === 0 && terminal.sessionId, "Run failed");
    check(events.filter(e => e.type === "text_delta").map(e => e.delta).join("").trim() === "OK", "Missing reply");
    check(!events.some(e => e.type === "tool_call"), "Unexpected tool call");
    return terminal.sessionId;
  }
  const handle = await run();
  await stop();
  await start();
  check((await request("profiles")).profiles[0].api.revision === slot.revision, "Restart lost profile");
  check(await run(handle) === handle, "Resumed a different session");
  check(calls.length === 3 && calls.every(c => !c.hasKey), "Unexpected provider traffic");
  check((await request("runs")).runs.length === 0 && !(await readdir(workspace)).length, "Run leaked state");
  const updated = (await request("codex-api/update", { ...slot, apiKey: randomUUID() })).slot;
  check(updated.revision !== slot.revision, "No credential rotation");
  await request("runs", input, 409);
  await request("profiles/pool/delete-if-idle", input.apiBinding, 409);
  await request("profiles/pool/delete-if-idle", { instanceId: slot.instanceId, revision: updated.revision });
  check(!(await request("profiles")).profiles.length, "Profile not deleted");
  await request("clients/self", undefined, 200, "DELETE");
  await request("info", undefined, 401);
  check(!logs.join("").includes(key) && !logs.join("").includes(grant.token), "Secret logged");
  console.log("PASS paired API lifecycle, real CLI, mock provider, restart, resume, rotation, stale binding, deletion, revoke");
} finally {
  await stop();
  provider.closeAllConnections();
  provider.close();
  await rm(home, { recursive: true, force: true });
}
