import { Transform } from "node:stream";
import type { PermissionMode } from "../sdk/protocol.js";

// A single MCP stdio connection. Never expose server-initiated requests, resources,
// sampling, roots, prompts, arbitrary notifications or unnegotiated tool names.
export function claudeChannel(mode: PermissionMode, verified: readonly string[]) {
  const ceiling = ["Read", "Glob", "Grep", ...(mode === "plan" ? [] : ["Edit", "Write", "Bash"])];
  const allowed = new Set(verified.filter(name => ceiling.includes(name)));
  let cursor: string | undefined;
  let pages = new Set<string>();
  let listing = false;
  const pending = new Map<string | number, string>();
  let initialized = false, ready = false, tools = new Set<string>();
  function filter(outbound: boolean) {
    let buffer = Buffer.alloc(0);
    return new Transform({
      transform(chunk: Buffer, _encoding, done) {
        try {
          buffer = Buffer.concat([buffer, chunk]);
          for (;;) {
            const end = buffer.indexOf(10);
            if (end > 1048576 || (end < 0 && buffer.length > 1048576)) throw new Error();
            if (end < 0) break;
            const line = buffer.subarray(0, end);
            buffer = buffer.subarray(end + 1);
            const msg = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(line));
            if (msg?.jsonrpc !== "2.0" || Array.isArray(msg)) throw new Error();
            const id = msg.id;
            if (id !== undefined && !Number.isSafeInteger(id) && !(typeof id === "string" && id.length <= 128)) throw new Error();
            if (outbound) {
              const method = pending.get(id);
              if (!method || "method" in msg || (!("result" in msg) && !("error" in msg))) throw new Error();
              pending.delete(id);
              if (method === "initialize" && msg.result) {
                if (!msg.result.capabilities?.tools) throw new Error();
                msg.result.capabilities = { tools: {} };
                initialized = true;
              }
              if (method === "tools/list") {
                listing = false;
                if (!msg.result) throw new Error();
                if (!Array.isArray(msg.result.tools)) throw new Error();
                msg.result.tools = msg.result.tools.filter((tool: { name: string }) => allowed.has(tool.name));
                for (const tool of msg.result.tools) pages.add(tool.name);
                cursor = msg.result.nextCursor;
                if (cursor !== undefined && (typeof cursor !== "string" || !cursor || cursor.length > 512)) throw new Error();
                if (!cursor) {
                  tools = pages;
                  pages = new Set();
                  // Later discoveries may narrow a completed snapshot, never expand it.
                  for (const name of allowed) if (!tools.has(name)) allowed.delete(name);
                }
              }
            } else if (id === undefined) {
              if (msg.method === "notifications/initialized" && initialized && !ready) ready = true;
              else if (msg.method !== "notifications/cancelled" || !pending.has(msg.params?.requestId)) throw new Error();
            } else {
              if (pending.has(id) || pending.size >= 32) throw new Error();
              if (msg.method === "initialize" && !initialized && !pending.size) {
                msg.params.capabilities = {};
              } else if (!ready || !(msg.method === "tools/list" || msg.method === "ping" ||
                (msg.method === "tools/call" && tools.has(msg.params?.name)))) throw new Error();
              if (msg.method === "tools/list") {
                if (listing || msg.params?.cursor !== cursor) throw new Error();
                listing = true;
                tools.clear();
              }
              pending.set(id, msg.method);
            }
            this.push(JSON.stringify(msg) + "\n");
          }
          done();
        } catch { done(new Error("Invalid native protocol message.")); }
      },
      flush(done) { done(buffer.length ? new Error("Incomplete native protocol message.") : undefined); },
    });
  }
  return { requests: filter(false), responses: filter(true), drained: () => !pending.size && !cursor };
}
