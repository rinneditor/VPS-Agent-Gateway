import { Transform, type Duplex } from "node:stream";
import { unavailable } from "./native.js";

// Supported Codex versions send one HTTP Upgrade followed by unfragmented JSON text
// frames. Until both ends agree on the environment, pass only these messages.
// Never forward a partial header or frame, or replay buffered tool requests.
export function codexControl(role: Duplex, executor: Duplex, ticket: string, lost: () => void) {
  let stage = 0, open = false, responseId: number | undefined;
  const reject = (): never => { throw unavailable("CHANNEL_LOST"); };
  function inspect(request: boolean, data: Buffer) {
    const msg = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) reject();
    if (!request) {
      if ((stage !== 3 && stage !== 6) || msg.id !== responseId || !msg.result || msg.error ||
          Object.keys(msg).some(k => k !== "id" && k !== "result")) reject();
      stage++;
      return;
    }
    const method = stage === 2 ? "initialize" : stage === 4 ? "initialized" : stage === 5 ? "environment/info" : undefined;
    if (!method || msg.method !== method || Object.keys(msg).some(k => !["method", "id", "params"].includes(k))) reject();
    if (stage === 4) {
      if (msg.id !== undefined || JSON.stringify(msg.params) !== "{}") reject();
    } else {
      if (!Number.isSafeInteger(msg.id) || msg.id === responseId) reject();
      if (stage === 2 ? msg.params?.clientName !== "codex-environment" || msg.params.resumeSessionId !== null ||
          Object.keys(msg.params).length !== 2 : msg.params !== null) reject();
      responseId = msg.id;
    }
    stage++;
  }

  function direction(request: boolean) {
    let pending = Buffer.alloc(0), upgraded = false;
    const filter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        if (open) return done(null, chunk);
        try {
          pending = Buffer.concat([pending, chunk]);
          if (pending.length > 65536) reject();
          if (!upgraded) {
            const end = pending.indexOf("\r\n\r\n");
            if (end < 0) return done();
            const head = pending.subarray(0, end).toString("latin1").split("\r\n");
            const first = head.shift();
            if (request ? stage !== 0 || first !== "GET / HTTP/1.1" :
                stage !== 1 || first !== "HTTP/1.1 101 Switching Protocols") reject();
            const fields = new Map<string, string>();
            for (const line of head) {
              const index = line.indexOf(":");
              const name = line.slice(0, index).toLowerCase();
              if (index <= 0 || !/^[a-z0-9-]+$/.test(name) || fields.has(name) ||
                  ["transfer-encoding", "content-length", "sec-websocket-extensions"].includes(name)) reject();
              fields.set(name, line.slice(index + 1).trim());
            }
            if (fields.get("upgrade")?.toLowerCase() !== "websocket" ||
                fields.get("connection")?.toLowerCase() !== "upgrade" ||
                (request && fields.get("authorization") !== "Bearer " + ticket)) reject();
            stage++;
            upgraded = true;
            this.push(pending.subarray(0, end + 4));
            pending = pending.subarray(end + 4);
          }
          while (pending.length >= 2) {
            if (pending[0] !== 0x81 || !!(pending[1]! & 128) !== request) reject();
            let length = pending[1]! & 127, offset = 2;
            if (length === 127) reject();
            if (length === 126) {
              if (pending.length < 4) break;
              length = pending.readUInt16BE(2);
              if (length < 126) reject();
              offset = 4;
            }
            const start = offset + (request ? 4 : 0), end = start + length;
            if (pending.length < end) break;
            const data = Buffer.from(pending.subarray(start, end));
            if (request) for (let i = 0; i < length; i++) data[i] = data[i]! ^ pending[offset + i % 4]!;
            inspect(request, data);
            this.push(pending.subarray(0, end));
            pending = pending.subarray(end);
          }
          done();
        } catch { done(unavailable("CHANNEL_LOST")); }
      },
    });
    filter.on("error", lost);
    return { filter, clean: () => upgraded && !pending.length && !filter.destroyed };
  }
  const requests = direction(true), responses = direction(false);
  role.pipe(requests.filter).pipe(executor);
  executor.pipe(responses.filter).pipe(role);
  return {
    promote() {
      if (stage !== 7 || !requests.clean() || !responses.clean()) reject();
      // The authenticated handshake is over. Do not retain the per-run secret.
      ticket = "";
      open = true;
    },
    close() {
      ticket = "";
      role.unpipe(requests.filter);
      executor.unpipe(responses.filter);
      requests.filter.destroy();
      responses.filter.destroy();
    },
  };
}
