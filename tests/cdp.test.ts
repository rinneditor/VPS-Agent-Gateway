import assert from "node:assert/strict";
import { test } from "node:test";
import { CdpSession } from "../src/browser/cdp.js";

class SocketFixture extends EventTarget {
  readyState = WebSocket.OPEN as number;
  messages: { id: number; method: string; params: object }[] = [];

  send(message: string): void { this.messages.push(JSON.parse(message)); }
  receive(message: object): void { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) })); }
  close(): void { this.readyState = WebSocket.CLOSED; this.dispatchEvent(new Event("close")); }
}

test("CDP correlates responses, redacts command errors and settles pending commands on cancellation or close", async () => {
  const socket = new SocketFixture();
  const session = new CdpSession(socket as unknown as WebSocket, 100);
  const page = session.send("Page.enable");
  const text = session.send("Input.insertText", { text: "example-secret" });
  const rejected = assert.rejects(text, { message: "Chrome rejected the CDP command." });
  socket.receive({ id: socket.messages[1]?.id, error: { message: "Invalid input: example-secret" } });
  socket.receive({ id: socket.messages[0]?.id, result: { ok: true } });
  assert.deepEqual(await page, { ok: true });
  await rejected;

  const abort = new AbortController();
  const cancelled = session.send("Page.reload", {}, abort.signal);
  abort.abort();
  await assert.rejects(cancelled, { message: "CDP command was cancelled." });
  socket.receive({ id: socket.messages[2]?.id, result: {} });
  await assert.rejects(session.send("Page.reload"), { message: "CDP command timed out." });

  let events = 0;
  session.on("Page.loadEventFired", () => events++);
  socket.receive({ method: "Page.loadEventFired", params: {} });
  const pending = session.send("Page.reload");
  socket.close();
  await assert.rejects(pending, { message: "CDP is disconnected." });
  await session.closed;
  socket.receive({ method: "Page.loadEventFired", params: {} });
  assert.equal(events, 1);
  await assert.rejects(session.send("Page.reload"), { message: "CDP is disconnected." });
});
