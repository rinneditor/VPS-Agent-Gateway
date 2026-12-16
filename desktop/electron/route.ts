import { spawn } from "node:child_process";
import type { NodeConfig } from "../shared";
import { Fault } from "./store";
import { poolFor } from "./vpb";
import { options, ssh, sshError } from "./tunnel";

// Fixed, bounded echo exchange. Do not include SSH setup in the three RTT samples.
const echo =
  "printf 'VAG_READY\\n'; for i in 1 2 3; do IFS= read -r line || exit 1; printf '%s\\n' \"$line\"; done";
export async function probeRoute(node: NodeConfig, signal: AbortSignal, launch = spawn, timeout = 25000) {
  signal.throwIfAborted();
  const pool = poolFor(node, "desktop");
  if (!pool) return exchange(node, signal, launch, timeout);
  const lease = await pool.acquire(signal);
  try {
    return await exchange(node, AbortSignal.any([signal, lease.dead]), launch, timeout);
  } finally {
    await lease.release();
  }
}
function exchange(node: NodeConfig, signal: AbortSignal, launch: typeof spawn, timeout: number) {
  signal.throwIfAborted();
  const { args, env } = options(node, "desktop");
  const child = launch(ssh, [...args, "-o", "ClearAllForwardings=yes", node.sshAlias, echo], {
    env,
    windowsHide: true,
  });
  return new Promise<number>((resolve, reject) => {
    let stderr = "",
      buffer = "",
      expected = "VAG_READY",
      sent = 0,
      finished = false;
    const samples: number[] = [];
    const timer = setTimeout(() => finish(new Fault("ROUTE_TIMEOUT")), timeout);
    const abort = () => finish(new Fault("DISCONNECTED"));
    function finish(error?: Fault) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (error) {
        child.kill();
        reject(error);
      } else resolve(Math.max(1, Math.round(samples.sort((a, b) => a - b)[1])));
    }
    const fail = () => finish(sshError(stderr, node, "desktop"));
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", fail);
    child.once("close", (code) => {
      if (code === 0 && samples.length === 3 && !buffer) finish();
      else fail();
    });
    child.stdin.on("error", fail);
    child.stderr
      .on("error", fail)
      .setEncoding("utf8")
      .on("data", (s: string) => {
        stderr = (stderr + s).slice(-4096);
      });
    child.stdout
      .on("error", fail)
      .setEncoding("utf8")
      .on("data", (s: string) => {
        if (finished) return;
        buffer += s;
        if (buffer.length > 128 || samples.length === 3) return fail();
        if (!buffer.includes("\n")) return;
        if (buffer.replace(/\r?\n$/, "") !== expected) return fail();
        buffer = "";
        if (expected !== "VAG_READY") samples.push(performance.now() - sent);
        if (samples.length === 3) return child.stdin.end();
        expected = "VAG_" + samples.length;
        sent = performance.now();
        child.stdin.write(expected + "\n");
      });
    if (signal.aborted) abort();
  });
}
