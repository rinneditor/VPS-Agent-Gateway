import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const home = await mkdtemp(join(tmpdir(), "vag-mcp-"));
const bin = process.platform === "win32" ?
  join(process.env.APPDATA, "npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe") : "claude";
const child = spawn(bin, ["mcp", "serve"], { cwd: home, windowsHide: true,
  env: { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home, SystemRoot: process.env.SystemRoot,
    APPDATA: home, LOCALAPPDATA: home, PATH: process.env.PATH, TMP: home, TEMP: home,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }, stdio: ["overlapped", "overlapped", "overlapped"] });
child.stderr.resume();
child.stdin.on("error", () => {});
const closed = once(child, "close");
const lines = createInterface({ input: child.stdout });
function send(method, params, id) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
}
const signal = AbortSignal.timeout(15000);
async function receive(id) {
  for (;;) {
    const [line] = await once(lines, "line", { signal });
    const msg = JSON.parse(line);
    if (msg.id !== id) continue;
    assert.ok(msg.result, "MCP handshake refused");
    return msg.result;
  }
}
try {
  send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "vag-test", version: "1" } }, 1);
  const result = await receive(1);
  assert.ok(result.capabilities.tools);
  send("notifications/initialized", {});
  send("tools/list", {}, 2);
  const { tools } = await receive(2);
  assert.ok(tools.some(t => t.name === "Read"));
  console.log("Claude Code MCP initialization and tool discovery passed. No tools invoked.");
} finally {
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 1500);
  await closed;
  clearTimeout(timer);
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
