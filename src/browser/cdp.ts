type Listener = (params: unknown) => void;

export interface CdpTransport {
  readonly closed: Promise<void>;
  send<T = unknown>(method: string, params?: object, signal?: AbortSignal): Promise<T>;
  on(method: string, handler: Listener): () => void;
  close(): void;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class CdpSession implements CdpTransport {
  readonly closed: Promise<void>;
  readonly socket: WebSocket;
  readonly timeoutMs: number;
  readonly #pending = new Map<number, Pending>();
  readonly #listeners = new Map<string, Set<Listener>>();
  readonly #resolveClosed: () => void;
  #next = 0;
  #finished = false;

  constructor(socket: WebSocket, timeoutMs = 5000) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    let resolve!: () => void;
    this.closed = new Promise((done) => { resolve = done; });
    this.#resolveClosed = resolve;
    socket.addEventListener("message", (event) => this.#receive(event.data));
    socket.addEventListener("close", () => this.#finish(), { once: true });
    socket.addEventListener("error", () => this.close(), { once: true });
  }

  static async connect(url: string, signal: AbortSignal, commandTimeoutMs?: number): Promise<CdpSession> {
    signal.throwIfAborted();
    const socket = new WebSocket(url);
    const session = new CdpSession(socket, commandTimeoutMs);
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        socket.removeEventListener("open", opened);
        signal.removeEventListener("abort", abort);
      };
      const opened = () => { cleanup(); resolve(); };
      const abort = () => {
        cleanup();
        session.close();
        reject(new Error("CDP connection was cancelled."));
      };
      socket.addEventListener("open", opened, { once: true });
      signal.addEventListener("abort", abort, { once: true });
      void session.closed.then(() => { cleanup(); reject(new Error("CDP connection was closed.")); });
      if (signal.aborted) abort();
    });
    return session;
  }

  async send<T = unknown>(method: string, params = {}, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.#finished || this.socket.readyState !== 1) throw new Error("CDP is disconnected.");
    const id = ++this.#next;
    return new Promise<T>((resolve, reject) => {
      const finish = () => {
        this.#pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      };
      const fail = (error: Error) => { finish(); reject(error); };
      const abort = () => fail(new Error("CDP command was cancelled."));
      const timer = setTimeout(() => fail(new Error("CDP command timed out.")), this.timeoutMs);
      this.#pending.set(id, { resolve: (value) => { finish(); resolve(value as T); }, reject: fail });
      signal?.addEventListener("abort", abort, { once: true });
      try { this.socket.send(JSON.stringify({ id, method, params })); }
      catch { fail(new Error("CDP command could not be sent.")); }
    });
  }

  on(method: string, handler: Listener): () => void {
    if (this.#finished) return () => {};
    const entries = this.#listeners.get(method) ?? new Set();
    entries.add(handler);
    this.#listeners.set(method, entries);
    return () => {
      entries.delete(handler);
      if (!entries.size) this.#listeners.delete(method);
    };
  }

  #receive(payload: unknown): void {
    if (this.#finished || typeof payload !== "string") return;
    let message: { id?: number; result?: unknown; error?: unknown; method?: string; params?: unknown };
    try {
      message = JSON.parse(payload);
      if (!message || typeof message !== "object") return;
    } catch { return; }
    if (typeof message.id === "number") {
      const pending = this.#pending.get(message.id);
      // CDP diagnostics can contain parameters such as pasted text.
      if (message.error) pending?.reject(new Error("Chrome rejected the CDP command."));
      else pending?.resolve(message.result);
    } else if (typeof message.method === "string") {
      for (const handler of this.#listeners.get(message.method) ?? []) handler(message.params);
    }
  }

  #finish(): void {
    if (this.#finished) return;
    this.#finished = true;
    for (const pending of this.#pending.values()) pending.reject(new Error("CDP is disconnected."));
    this.#listeners.clear();
    this.#resolveClosed();
  }

  close(): void {
    this.#finish();
    if (this.socket.readyState < 2) this.socket.close();
  }
}
