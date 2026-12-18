import { Readable } from "node:stream";
import { unavailable } from "./native.js";
import type { AppServerSession } from "./native-codex.js";

type Value = Record<string, unknown>;
type Method = Parameters<AppServerSession["call"]>[0] | "initialize" | "environment/add" | "environment/info";

// A single app-server over owned stdio. Only the adapter can issue calls.
// Peer messages, stderr and unrecognized RPC errors never become public events.
export function codexRpc(write: (line: string) => Promise<void>) {
  const events = new Readable({ objectMode: true, highWaterMark: 512, read() {} });
  events.on("error", () => {});
  const pending = new Map<number, { resolve(value: Value): void; reject(error: Error): void }>();
  let seq = 0, closed = false, buffer = "";
  const send = (msg: object) => write(JSON.stringify(msg) + "\n");
  const call = (method: Method, params: Value): Promise<Value> => new Promise((resolve, reject) => {
    if (closed || pending.size > 8) return reject(unavailable("CHANNEL_LOST"));
    const id = ++seq;
    pending.set(id, { resolve, reject });
    void send({ id, method, params }).catch(() => {
      pending.delete(id);
      reject(unavailable("CHANNEL_LOST"));
    });
  });
  return {
    call, events: events as AppServerSession["events"],
    answer: (id: string | number, result: Value) => send({ id, result }),
    async initialize() {
      await call("initialize", { clientInfo: { name: "vag", version: "1" }, capabilities: { experimentalApi: true } });
      await send({ method: "initialized" });
    },
    receive(chunk: string) {
      if (closed) return;
      buffer += chunk;
      if (buffer.length > 4 * 1024 ** 2) throw unavailable("CHANNEL_LOST");
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (typeof message?.method === "string") {
          if (!events.push(message)) throw unavailable("CHANNEL_LOST");
          continue;
        }
        const request = pending.get(message?.id);
        if (!request) throw unavailable("CHANNEL_LOST");
        pending.delete(message.id);
        if (message.error || !message.result || typeof message.result !== "object") request.reject(unavailable());
        else request.resolve(message.result);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      buffer = "";
      for (const request of pending.values()) request.reject(unavailable("CHANNEL_LOST"));
      pending.clear();
      events.destroy(unavailable("CHANNEL_LOST"));
    },
  };
}
