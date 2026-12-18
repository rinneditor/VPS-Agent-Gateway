import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

export interface Command {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  input?: string;
  keepStdinOpen?: boolean;
  onOutput?: (channel: "stdout" | "stderr", chunk: string) => void;
}

export interface Exit { code: number | null; signal: NodeJS.Signals | null }
export interface ManagedProcess {
  done: Promise<Exit>;
  stop(): Promise<void>;
  reaped?(): Promise<boolean>;
  writeInput?(data: string): Promise<void>;
}
export type Executor = (command: Command) => ManagedProcess;

const POSIX = process.platform !== "win32";
const KILL_GRACE_MS = 3000;

export const spawnManaged: Executor = (command) => {
  command.signal?.throwIfAborted();
  const child = spawn(command.bin, command.args, {
    cwd: command.cwd,
    env: command.env,
    detached: POSIX,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  function send(signal: NodeJS.Signals | 0): boolean {
    if (child.pid === undefined) return false;
    try {
      if (POSIX) return process.kill(-child.pid, signal);
      if (signal === 0) return child.exitCode === null && child.signalCode === null;
      return child.kill(signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  }

  let termination: Promise<void> | undefined;
  function terminate(): Promise<void> {
    return termination ??= (async () => {
      if (!send("SIGTERM")) return;
      const deadline = Date.now() + KILL_GRACE_MS;
      while (send(0) && Date.now() < deadline) await delay(25);
      if (send(0)) send("SIGKILL");
    })();
  }

  let failure: { error: unknown } | undefined;
  function failAndTerminate(error?: unknown): void {
    if (error !== undefined) failure ??= { error };
    void terminate().catch((err: unknown) => { failure ??= { error: err }; });
  }
  const abort = () => failAndTerminate();
  command.signal?.addEventListener("abort", abort, { once: true });

  child.on("error", (error) => { failure ??= { error }; });
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE" && !command.signal?.aborted) failAndTerminate(error);
  });
  for (const channel of ["stdout", "stderr"] as const) {
    child[channel].setEncoding("utf8").on("data", (chunk: string) => {
      if (failure || command.signal?.aborted) return;
      try {
        command.onOutput?.(channel, chunk);
      } catch (error) {
        failAndTerminate(error);
      }
    });
  }

  // The leader can exit while descendants still hold inherited stdio open.
  child.once("exit", () => { if (POSIX) failAndTerminate(); });
  const done = new Promise<Exit>((resolve, reject) => {
    child.once("close", (code, signal) => {
      command.signal?.removeEventListener("abort", abort);
      void (termination ?? Promise.resolve()).then(() => {
        if (failure) reject(failure.error);
        else resolve({ code, signal });
      }, reject);
    });
  });
  if (!command.keepStdinOpen) child.stdin.end(command.input);
  return {
    done,
    async reaped() {
      await done.catch(() => {});
      const until = Date.now() + 750;
      while (send(0) && Date.now() < until) await delay(20);
      return !send(0);
    },
    async stop() {
      failAndTerminate();
      await done;
    },
    writeInput(data) {
      command.signal?.throwIfAborted();
      return new Promise<void>((resolve, reject) => {
        child.stdin.write(data, (error) => { if (error) reject(error); else resolve(); });
      });
    },
  };
};

export function signalWithTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function capture(execute: Executor, command: Command, timeoutMs = 8000) {
  let stdout = "";
  let stderr = "";
  const signal = signalWithTimeout(command.signal, timeoutMs);
  const proc = execute({ ...command, signal, onOutput(channel, chunk) {
    if (channel === "stdout") stdout = (stdout + chunk).slice(0, 256 * 1024);
    else stderr = (stderr + chunk).slice(0, 64 * 1024);
  } });
  const exit = await proc.done;
  command.signal?.throwIfAborted();
  return { ...exit, code: signal.aborted ? null : exit.code, stdout, stderr };
}

export function ndjson(onValue: (value: Record<string, unknown>) => void) {
  let pending = "";
  function parse(line: string): void {
    if (!line.trimStart().startsWith("{")) return;
    let value: unknown;
    try { value = JSON.parse(line); } catch { return; }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      onValue(value as Record<string, unknown>);
    }
  }
  return {
    write(chunk: string): void {
      let start = 0;
      for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
        parse(pending + chunk.slice(start, end));
        pending = "";
        start = end + 1;
      }
      pending += chunk.slice(start);
      if (pending.length > 12 * 1024 ** 2) throw new Error("CLI output line is too large.");
    },
    finish(): void {
      parse(pending);
    },
  };
}
