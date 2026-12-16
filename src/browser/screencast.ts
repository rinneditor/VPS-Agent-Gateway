import { setTimeout as delay } from "node:timers/promises";
import type { CdpTransport } from "./cdp.js";
import { BROWSER_HEIGHT, BROWSER_WIDTH } from "../sdk/protocol.js";

const MAX_FRAME_BASE64 = 2 * 1024 * 1024;
const jpeg = { format: "jpeg", quality: 82 };

export interface Screencast {
  refresh(): void;
  stop(): Promise<void>;
}

export async function startScreencast(
  page: CdpTransport, parent: AbortSignal,
  write: (dataBase64: string, signal: AbortSignal) => Promise<void>,
  failed: () => void, intervalMs = 100,
): Promise<Screencast> {
  const abort = new AbortController();
  const signal = AbortSignal.any([parent, abort.signal]);
  let pending: { frame?: string; acknowledgements: Map<number, number> } | undefined;
  let pumping: Promise<void> | undefined;
  let snapshot: Promise<void> | undefined;
  let snapshotTimer: NodeJS.Timeout | undefined;
  let revision = 0;
  let previous: string | undefined;
  let nextFrame = 0;

  const sleepUntilFrame = async () => {
    const wait = nextFrame - performance.now();
    if (wait > 0) await delay(Math.ceil(wait), undefined, { signal });
    signal.throwIfAborted();
  };
  async function pump(): Promise<void> {
    while (pending && !signal.aborted) {
      await sleepUntilFrame();
      const current = pending;
      pending = undefined;
      if (current.frame && current.frame !== previous) {
        previous = current.frame;
        nextFrame = performance.now() + intervalMs;
        await write(current.frame, signal);
        await sleepUntilFrame();
      }
      for (const [sessionId, count] of current.acknowledgements) {
        for (let i = 0; i < count; i++) await page.send("Page.screencastFrameAck", { sessionId }, signal);
      }
    }
  }
  function runPump(): void {
    pumping ??= pump().catch(() => {
      if (!signal.aborted) { abort.abort(); failed(); }
    }).finally(() => {
      pumping = undefined;
      if (pending && !signal.aborted) runPump();
    });
  }
  function enqueue(data: unknown, sessionId?: number): void {
    if (signal.aborted) return;
    pending ??= { acknowledgements: new Map() };
    if (typeof data === "string" && data.length <= MAX_FRAME_BASE64) {
      pending.frame = data;
      revision++;
    }
    if (sessionId !== undefined) {
      const acks = pending.acknowledgements;
      acks.set(sessionId, (acks.get(sessionId) ?? 0) + 1);
    }
    runPump();
  }
  const off = page.on("Page.screencastFrame", (value) => {
    if (!value || typeof value !== "object") return;
    const { data, sessionId } = value as { data?: unknown; sessionId?: unknown };
    if (typeof sessionId !== "number" || !Number.isSafeInteger(sessionId)) return;
    enqueue(data, sessionId);
  });
  function refresh(): void {
    clearTimeout(snapshotTimer);
    const version = revision;
    snapshotTimer = setTimeout(() => {
      if (signal.aborted || revision !== version || snapshot) return;
      snapshot = page.send<{ data?: string }>("Page.captureScreenshot",
        { ...jpeg, captureBeyondViewport: false }, signal).then(({ data }) => {
        if (revision === version && data) enqueue(data);
      }).catch(() => undefined).finally(() => { snapshot = undefined; });
    }, 250).unref();
  }
  async function stop(): Promise<void> {
    abort.abort();
    clearTimeout(snapshotTimer);
    off();
    pending = undefined;
    await page.send("Page.stopScreencast", {}, AbortSignal.timeout(1500)).catch(() => undefined);
    await Promise.all([pumping, snapshot]);
  }
  try {
    await page.send("Page.startScreencast", {
      ...jpeg, maxWidth: BROWSER_WIDTH, maxHeight: BROWSER_HEIGHT, everyNthFrame: 2,
    }, signal);
    refresh();
    return { refresh, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
