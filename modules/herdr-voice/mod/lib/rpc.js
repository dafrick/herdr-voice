// A small JSON-RPC 2.0 client for the Earful protocol over one WebSocket (ADR 0009): one message per text frame,
// calls matched to replies by id, notifications handed to event handlers.
//
// Earful's TypeScript client (modules/earful/clients/ts) cannot run here: herdr-app runs plain JavaScript with its
// own WebSocket (`read()` in a loop, no event listeners). So this file is the mod's hand-written counterpart of
// that client's `client.ts`; the tables it checks calls against (method names, required params, error numbers)
// are generated from the same schema into protocol.js (`just mod-protocol-gen`), and `just mod-protocol-check`
// fails when they drift. What is still written by hand, and could drift unnoticed, is only the JSON-RPC framing
// below, which the protocol does not change between versions.
//
// It imports nothing from herdr, so its tests run in Node (tests/unit/rpc.test.ts).
import { ERROR_NUMBERS, METHODS } from "./protocol.js";

/** The number used for calls that fail because the connection closed (as the TypeScript client). */
export const CONNECTION_CLOSED = -32099;

/**
 * The number for a call herdr-app did not send because its WebSocket's command queue was full: the connection is
 * fine, and the call can go again on it (`unsent` is true).
 */
export const QUEUE_FULL = -32098;

/**
 * A failed call. `code` is the JSON-RPC number; protocol errors also carry `data.code`, such as `busy`. A
 * CONNECTION_CLOSED error has `unsent` true when the request never left the mod (so Earful did not run it); without
 * it the request was sent and may have run before the connection closed.
 */
export class EarfulError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = "EarfulError";
    this.code = code;
    this.data = data;
  }

  /** Whether this is the protocol error with that name (`busy`, `protocol_too_old`, ...). */
  is(name) {
    return this.data?.code === name || (name in ERROR_NUMBERS && this.code === ERROR_NUMBERS[name]);
  }
}

function unsent(error) {
  error.unsent = true;
  return error;
}

/**
 * One connection. `socket` is anything with `read()` (resolves with the next text message, rejects or resolves
 * null once closed), `write(text)` and `close()`: herdr's WebSocket, or a fake in tests. Call `run()` once, in a
 * task of its own: it reads until the connection closes, then fails pending calls and calls the close handlers.
 */
export class RpcClient {
  constructor(socket) {
    this.socket = socket;
    this.pending = new Map();
    this.handlers = new Map();
    this.closeHandlers = [];
    this.nextId = 1;
    this.closed = false;
  }

  /** Calls `method` and resolves with its result, or rejects with an `EarfulError`. */
  call(method, params = {}) {
    const spec = METHODS[method];
    if (!spec) return Promise.reject(new Error(`unknown Earful method ${method}`));
    const missing = spec.required.filter((name) => !(name in params));
    if (missing.length) return Promise.reject(new Error(`${method}: missing ${missing.join(", ")}`));
    if (this.closed) return Promise.reject(unsent(new EarfulError(CONNECTION_CLOSED, "the connection is closed")));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      // `unsent` relies on herdr-app 0.1.21's WebSocket: `write()` resolves only once the frame was written and
      // flushed, and rejects when it never was (a closed socket, a stopping actor, a full queue). Check it again when
      // herdr-app changes its WebSocket.
      Promise.resolve(this.socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }))).catch((error) => {
        this.pending.delete(id);
        const why = `could not send ${method}: ${error?.message ?? error}`;
        reject(unsent(new EarfulError(/command queue is full/i.test(String(error?.message ?? error)) ? QUEUE_FULL : CONNECTION_CLOSED, why)));
      });
    });
  }

  /** Calls `handler(params)` for every notification `event` (`event.state`, ...). Returns a function that stops it. */
  on(event, handler) {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return () => this.handlers.set(event, (this.handlers.get(event) ?? []).filter((h) => h !== handler));
  }

  /** Calls `handler()` once when the connection closes (at once if it has). */
  onClose(handler) {
    if (this.closed) handler();
    else this.closeHandlers.push(handler);
  }

  /** Reads until the connection closes. */
  async run() {
    let why = "Earful closed it";
    try {
      for (;;) {
        const message = await this.socket.read();
        if (message === null || message === undefined) break;
        if (typeof message === "string") this.receive(message);
      }
    } catch (e) {
      // A read that fails means the connection is gone; that is reported below.
      why = e?.message ?? String(e);
    }
    if (!this.closed) {
      this.closeReason = why;
      console.error(`herdr-voice: the connection to Earful closed: ${why}`);
    }
    this.finish();
  }

  /** Closes the connection; pending calls fail. */
  close() {
    if (this.closed) return;
    try {
      Promise.resolve(this.socket.close()).catch(() => {});
    } catch {
      // Already closed.
    }
    this.finish();
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    const error = new EarfulError(CONNECTION_CLOSED, "the connection closed");
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
    const handlers = this.closeHandlers;
    this.closeHandlers = [];
    for (const h of handlers) {
      try {
        h();
      } catch (e) {
        console.error(`herdr-voice: close handler failed: ${e?.message ?? e}`);
      }
    }
  }

  receive(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    if (typeof message.method === "string") {
      // A notification. Events this mod does not know are ignored (ADR 0010).
      for (const h of this.handlers.get(message.method) ?? []) {
        try {
          h(message.params);
        } catch (e) {
          console.error(`herdr-voice: ${message.method} handler failed: ${e?.message ?? e}`);
        }
      }
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    const error = message.error;
    if (error && typeof error === "object") {
      const code = typeof error.code === "number" ? error.code : -32603;
      pending.reject(new EarfulError(code, typeof error.message === "string" ? error.message : "call failed", error.data));
    } else {
      pending.resolve(message.result);
    }
  }
}
