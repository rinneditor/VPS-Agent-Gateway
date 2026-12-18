import { createServer, createConnection, type Socket } from "node:net";
import { chmodSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { GatewayError } from "./guard.js";
import { Grants, ensurePrivate, fail, privatePath } from "./grants.js";
import { CLIENT_SCOPES, PAIR_LIMIT, pairId, validPairRequest } from "../sdk/protocol.js";
import type { ClientScope } from "../sdk/protocol.js";

export async function bounded(stream: AsyncIterable<Buffer>, limit = PAIR_LIMIT) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    if ((size += chunk.length) > limit) fail("PAIR_INVALID");
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { fail("PAIR_INVALID"); }
}
function failure(error: unknown, requestId: string) {
  const e = error instanceof GatewayError ? error : undefined;
  return { version: 1, requestId, error: { code: e?.code ?? "PAIR_UNSUPPORTED", retryAfterSec: e?.retryAfter } };
}
function paths(home: string) {
  if (process.platform !== "linux") fail("PAIR_UNSUPPORTED");
  privatePath(home, "dir");
  const dir = join(home, "clients");
  const path = join(dir, "control.sock");
  if (Buffer.byteLength(path) >= 108) fail("PAIR_UNSUPPORTED");
  return { dir, path };
}
function handle(grants: Grants, msg: Record<string, unknown>) {
  if (msg.action === "pair" && Object.keys(msg).length === 2) return grants.pair(msg.request);
  if (msg.action === "list" && Object.keys(msg).length === 1) return { clients: grants.list() };
  if (msg.action === "revoke" && Object.keys(msg).length === 2 && pairId(msg.grantId)) return grants.revoke(msg.grantId);
  if (msg.action === "revoke-all" && Object.keys(msg).length === 1) return grants.revokeAll();
  fail("PAIR_INVALID");
}
export async function control(home: string, enabled: boolean,
                              requestedScopes: readonly ClientScope[] = ["node:read"]) {
  const { dir, path } = paths(home);
  ensurePrivate(dir);
  if (lstatSync(path, { throwIfNoEntry: false })) fail("PAIR_FORBIDDEN");
  let grants: Grants | undefined;
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy()).on("close", () => sockets.delete(socket));
    socket.setTimeout(5000, () => socket.destroy());
    let id = "";
    void bounded(socket.iterator({ destroyOnReturn: false }), PAIR_LIMIT + 128).then(msg => {
      if (socket.destroyed || !grants) fail("PAIR_DISABLED");
      privatePath(home, "dir");
      privatePath(dir, "dir");
      privatePath(path, "socket");
      if (pairId(msg?.request?.requestId)) id = msg.request.requestId;
      socket.end(JSON.stringify(handle(grants, msg)) + "\n");
    }).catch(e => socket.end(JSON.stringify(failure(e, id)) + "\n"));
  });
  server.maxConnections = 16;
  server.listen(path);
  await once(server, "listening");
  try {
    chmodSync(path, 0o600);
    privatePath(path, "socket");
    const anchor = join(homedir(), ".vag-client-state", createHash("sha256").update(home).digest("hex"));
    const scopes = [...new Set(requestedScopes)].filter((scope): scope is ClientScope => CLIENT_SCOPES.includes(scope));
    grants = new Grants(dir, anchor, !enabled ? [] : scopes.includes("node:read") ? scopes : ["node:read", ...scopes]);
    return { grants, close: () => new Promise<void>(resolve => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    }) };
  } catch (e) { server.close(); throw e; }
}

export async function clientCommand(args: string[]) {
  let requestId = "";
  try {
    let msg: object;
    if (args.length === 2 && args[0] === "pair" && args[1] === "--stdio") {
      const timer = setTimeout(() => process.stdin.destroy(), 10000).unref();
      let request;
      try { request = await bounded(process.stdin); } finally { clearTimeout(timer); }
      if (pairId(request?.requestId)) requestId = request.requestId;
      if (!validPairRequest(request)) fail("PAIR_INVALID");
      msg = { action: "pair", request };
    } else if (args.length === 1 && (args[0] === "list" || args[0] === "revoke-all")) msg = { action: args[0] };
    else if (args.length === 2 && args[0] === "revoke" && pairId(args[1])) msg = { action: "revoke", grantId: args[1] };
    else fail("PAIR_INVALID");
    const { dir, path } = paths(resolve(process.env.VAG_HOME ?? join(homedir(), ".vag")));
    privatePath(dir, "dir");
    privatePath(path, "socket");
    const socket = createConnection(path);
    socket.setTimeout(5000, () => socket.destroy());
    socket.end(JSON.stringify(msg));
    const response = await bounded(socket, args[0] === "list" ? 8 * 1024 ** 2 : PAIR_LIMIT);
    if (response.error) process.exitCode = 1;
    process.stdout.write(JSON.stringify(response) + "\n");
  } catch (e) {
    process.exitCode = 1;
    process.stdout.write(JSON.stringify(failure(e, requestId)) + "\n");
  }
}
