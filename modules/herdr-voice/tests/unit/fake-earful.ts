// A stand-in for Earful as the mod meets it through herdr-app: `exec` answers the earful commands the mod runs
// (`version`, `service connect`, `status`, `finish`, `cancel`), and `connect` gives WebSockets that behave as
// herdr-app 0.1.21's: `read()` rejects once the connection was dropped, `write()` rejects on a dropped one. Put
// `exec` and `connect` into herdr-stubs.ts's `live`. Each call is answered by `answers[method]`; `dropOn` makes
// Earful receive a call and the connection drop before its reply (herdr-app dropping a slow reader, #47).

/** A call as Earful received it: on which connection (1, 2, ...), the method and its params. */
export interface Received {
  connection: number;
  method: string;
  params: Record<string, unknown>;
}

type Answer = (params: Record<string, unknown>, fake: FakeEarful) => unknown;

export class FakeEarful {
  received: Received[] = [];
  /** Commands run through `exec`, as `earful finish d-1 --json`. */
  commands: string[] = [];
  /** What `earful status --json` says: running, stopped, or no answer in time. */
  status: "running" | "stopped" | "timeout" = "running";
  /** Whether `earful service connect` works. */
  starts = true;
  /** Connections made so far; the last one is open unless dropped. */
  sockets: FakeSocket[] = [];
  /** The methods whose next call drops the connection after Earful received it. */
  dropOn = new Set<string>();
  /** The methods whose every call does. */
  dropAlways = new Set<string>();
  /** While set, `earful status` waits for it (a slow status on a starved machine). */
  statusGate: Promise<void> | null = null;
  /** The settings as Earful keeps them. */
  config: Record<string, unknown> = { device: "system", model: "base", language: "auto", vocabulary: [], rules: [], limit_s: 300, idle_exit_s: 600, clients: { allowed_origins: [] } };
  models: Record<string, unknown>[] = [
    { id: "base", size_bytes: 300_000, installed: true, selected: true },
    { id: "small", size_bytes: 900_000, installed: false, selected: false },
  ];
  answers: Record<string, Answer> = {
    hello: () => ({ service_version: "0.2.0", protocol: "1.1.0" }),
    "events.subscribe": () => ({}),
    "dictation.status": () => ({ sessions: [] }),
    "result.last": () => ({ id: "r-1", text: "Hello", raw: "Hello", outcome: { code: "inserted" } }),
    "config.get": (_p, f) => ({ ...f.config }),
    "config.set": (p, f) => (f.config = { ...f.config, ...(p.patch as object) }),
    "devices.list": () => [],
    "models.list": (_p, f) => f.models,
    "models.install": () => ({}),
    "models.cancel": () => ({ cancelled: true }),
  };

  /** herdr's `exec`, for the earful commands. */
  exec = async (bin: string, args: string[]) => {
    const line = [bin, ...args].join(" ");
    this.commands.push(line);
    const out = (data: unknown, code = 0) => ({ code, stdout: JSON.stringify(data), stderr: "" });
    if (bin === "sh") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "version") return out({ version: "0.2.0", protocol: "1.1.0" });
    if (args[0] === "status") {
      if (this.statusGate) await this.statusGate;
      if (this.status === "timeout") throw new Error("timed out");
      return out(this.status === "running" ? { running: true, pid: 7, state: this.answers["dictation.status"]({}) } : { running: false });
    }
    if (args[0] === "service" && args[1] === "connect") return this.starts ? out({ url: "ws://127.0.0.1:4000/", token: "t" }) : out({ error: { message: "no" } }, 1);
    if (args[0] === "finish" || args[0] === "cancel") return out({});
    return out({}, 1);
  };

  /** herdr's `WebSocket.connect`. */
  connect = async () => {
    const socket = new FakeSocket(this, this.sockets.length + 1);
    this.sockets.push(socket);
    return socket;
  };

  /** The open connection, or null. */
  get open(): FakeSocket | null {
    const last = this.sockets.at(-1);
    return last && !last.dropped ? last : null;
  }

  /** The calls of `method` Earful received. */
  calls(method: string): Received[] {
    return this.received.filter((r) => r.method === method);
  }

  /** Sends an event to the open connection. */
  event(method: string, params: unknown) {
    this.open?.deliver({ jsonrpc: "2.0", method, params });
  }
}

export class FakeSocket {
  dropped = false;
  closed = false;
  private queue: (string | null)[] = [];
  private wake: (() => void) | null = null;

  private fake: FakeEarful;
  readonly id: number;

  constructor(fake: FakeEarful, id: number) {
    this.fake = fake;
    this.id = id;
  }

  deliver(message: unknown) {
    this.queue.push(JSON.stringify(message));
    this.wake?.();
  }

  /** herdr-app drops the connection: reads and writes fail from now on. */
  drop() {
    this.dropped = true;
    this.wake?.();
  }

  async read(): Promise<string | null> {
    for (;;) {
      if (this.queue.length) return this.queue.shift() ?? null;
      if (this.dropped) throw new Error("WebSocket connection is closed");
      if (this.closed) return null;
      await new Promise<void>((r) => (this.wake = r));
    }
  }

  async write(text: string) {
    if (this.dropped || this.closed) throw new Error("WebSocket connection is closed");
    const req = JSON.parse(text) as { id: number; method: string; params: Record<string, unknown> };
    this.fake.received.push({ connection: this.id, method: req.method, params: req.params });
    if (this.fake.dropOn.delete(req.method) || this.fake.dropAlways.has(req.method)) {
      // Earful got it; the reply never reaches the mod.
      setImmediate(() => {
        this.fake.answers[req.method]?.(req.params, this.fake);
        this.drop();
      });
      return;
    }
    setImmediate(async () => {
      if (this.dropped) return;
      try {
        const answer = this.fake.answers[req.method];
        const result = answer ? await answer(req.params, this.fake) : {};
        this.deliver({ jsonrpc: "2.0", id: req.id, result: result ?? null });
      } catch (e) {
        const error = e as { code?: number; message?: string; data?: unknown };
        this.deliver({ jsonrpc: "2.0", id: req.id, error: { code: error.code ?? -32000, message: error.message ?? "failed", data: error.data } });
      }
    });
  }

  async close() {
    this.closed = true;
    this.wake?.();
  }
}
