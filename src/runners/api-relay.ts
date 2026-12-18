import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { CodexApi } from "../sdk/protocol.js";

// The only network path visible inside the namespace. The CLI speaks HTTP on its
// private loopback. The outer handler owns the provider credential and target.
export const relayBootstrap = `
const net = require('node:net');
const { spawn } = require('node:child_process');
const server = net.createServer(client => {
  const peer = net.connect('/run/responses.sock');
  client.on('error', () => peer.destroy()).on('close', () => peer.destroy());
  peer.on('error', () => client.destroy()).on('close', () => client.destroy());
  client.pipe(peer).pipe(client);
});
server.listen(18080, '127.0.0.1', () => {
  const cli = spawn('/opt/codex', process.argv.slice(1), { stdio: 'inherit' });
  cli.on('error', () => process.exit(1));
  cli.on('exit', code => process.exit(code ?? 1));
});
`;

// Handle provider text that echoes its own credential, including across chunks.
function filterSecret(key: string) {
  const needle = Buffer.from(key);
  let tail = Buffer.alloc(0);
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const input = Buffer.concat([tail, chunk]);
      let offset = 0;
      for (let at = input.indexOf(needle); at !== -1; at = input.indexOf(needle, offset)) {
        this.push(input.subarray(offset, at));
        this.push("[redacted]");
        offset = at + needle.length;
      }
      let keep = Math.min(needle.length - 1, input.length - offset);
      while (keep > 0 && !input.subarray(input.length - keep).equals(needle.subarray(0, keep))) keep--;
      this.push(input.subarray(offset, input.length - keep));
      tail = input.subarray(input.length - keep);
      done();
    },
    flush(done) { this.push(tail); done(); },
  });
}

export interface RelayTarget extends CodexApi { accountId?: string }

export async function withResponsesRelay<T>(api: RelayTarget, signal: AbortSignal,
    run: (socket: string, ticket: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "vag-api-"));
  const socket = join(dir, "responses.sock");
  const ticket = randomBytes(32).toString("base64url");
  const stop = new AbortController();
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/responses" || req.headers.authorization !== "Bearer " + ticket) {
      res.writeHead(403).end();
      return;
    }
    const disconnected = new AbortController();
    res.once("close", () => disconnected.abort());
    const cancelled = AbortSignal.any([signal, stop.signal, disconnected.signal]);
    try {
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of req) {
        if ((length += chunk.length) > 32 * 1024 ** 2) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const response = await fetch(api.baseUrl + "/responses", {
        method: "POST", signal: cancelled, redirect: "error",
        headers: { Authorization: "Bearer " + api.apiKey, "Content-Type": "application/json", Accept: "text/event-stream",
          ...(api.accountId ? { "ChatGPT-Account-Id": api.accountId, "OpenAI-Beta": "responses=experimental",
            originator: "codex_cli_rs" } : {}),
          ...(req.headers["content-encoding"] === "zstd" ? { "Content-Encoding": "zstd" } : {}) },
        body: Buffer.concat(chunks, length),
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        res.writeHead(response.ok ? 502 : response.status).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>),
        filterSecret(api.apiKey), res, { signal: cancelled });
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
      else res.destroy();
    }
  });
  server.maxConnections = 4;
  try {
    if (Buffer.byteLength(socket) >= 108) throw new Error("Private relay path is too long.");
    server.listen(socket);
    await once(server, "listening");
    signal.throwIfAborted();
    return await run(socket, ticket);
  } finally {
    stop.abort();
    if (server.listening) {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  }
}
