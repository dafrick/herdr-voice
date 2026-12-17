// A small typed client for the Earful protocol: JSON-RPC 2.0, one message per WebSocket text frame (ADR 0009).
// The types and method map come from the schema (src/generated/); this file holds only the connection logic.
// It needs nothing but a WebSocket: the standard global one (browsers, Node 24 and later), or any transport.
//
// Values from later minor versions (an unknown session state, outcome or event) pass through unchanged; code
// that switches on them must have a default branch (ADR 0010). The client does not reconnect: the service picks
// a new port and token at every start, so after `closed` the caller fetches them again
// (`earful service connect --json`) and connects anew. A session that was active is then lost (ADR 0007).
import { ERROR_NUMBERS } from "./generated/protocol.ts";
import type { Events, Methods } from "./generated/protocol.ts";

/**
 * The protocol this library needs: the oldest version with everything it uses, set by hand. `hello` asks for it
 * unless `ConnectOptions.protocol` says otherwise, so the client also works with an older Earful of this major.
 */
export const NEEDED_PROTOCOL = "1.0.0";
import type { ClientInfo, ErrorData, HelloResult } from "./generated/types.ts";

export type MethodName = keyof Methods;
export type EventName = keyof Events;
export type Params<M extends MethodName> = Methods[M]["params"];
export type Result<M extends MethodName> = Methods[M]["result"];

/** A connection that carries text messages both ways. */
export interface Transport {
  send(text: string): void;
  close(): void;
  /** Called with every text message received. */
  onMessage(handler: (text: string) => void): void;
  /** Called once when the connection closes, for any reason. */
  onClose(handler: () => void): void;
}

/** The part of the standard WebSocket API the client uses. */
interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

type WebSocketConstructor = new (url: string) => WebSocketLike;

/** Opens a transport over the standard `WebSocket` (or the one given). */
export function webSocketTransport(url: string, WebSocketImpl?: WebSocketConstructor): Promise<Transport> {
  const Impl = WebSocketImpl ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
  if (!Impl) return Promise.reject(new Error("no WebSocket implementation available"));
  const socket = new Impl(url);
  return new Promise((resolve, reject) => {
    let opened = false;
    socket.addEventListener("open", () => {
      opened = true;
      resolve({
        send: (text) => socket.send(text),
        close: () => socket.close(),
        onMessage: (handler) =>
          socket.addEventListener("message", (event) => {
            if (typeof event.data === "string") handler(event.data);
          }),
        onClose: (handler) => socket.addEventListener("close", handler),
      });
    });
    socket.addEventListener("error", () => {
      if (!opened) reject(new Error(`cannot connect to ${url}`));
    });
  });
}

/** A failed call. `code` is the JSON-RPC error number; protocol errors also carry `data.code`, such as `busy`. */
export class EarfulError extends Error {
  readonly code: number;
  readonly data: ErrorData | undefined;

  constructor(code: number, message: string, data?: ErrorData) {
    super(message);
    this.name = "EarfulError";
    this.code = code;
    this.data = data;
  }

  /** Whether this is the protocol error with that name. */
  is(code: keyof typeof ERROR_NUMBERS): boolean {
    return this.data?.code === code;
  }
}

/** The number used for calls that fail because the connection closed. */
export const CONNECTION_CLOSED = -32099;

export interface ConnectOptions {
  /** The token from `earful service connect --json`. */
  token: string;
  /** Who is connecting. */
  client: ClientInfo;
  /**
   * The protocol version your client needs: the oldest that has everything it uses (ADR 0010). A service of the
   * same major and at least this minor accepts it. Default `NEEDED_PROTOCOL`, which is what this library itself
   * needs, not the newer `PROTOCOL_VERSION` its types come from: pass a higher version once you use something a
   * later minor added.
   */
  protocol?: string;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class EarfulClient {
  readonly #transport: Transport;
  readonly #pending = new Map<number, Pending>();
  readonly #handlers = new Map<string, Set<(payload: never) => void>>();
  readonly #closeHandlers = new Set<() => void>();
  readonly #errorHandlers = new Set<(error: unknown) => void>();
  #nextId = 1;
  #closed = false;
  #resolveClosed: () => void = () => {};
  /** Resolves once the connection has closed, whoever closed it. */
  readonly closed: Promise<void> = new Promise((resolve) => {
    this.#resolveClosed = resolve;
  });
  /** The service's reply to `hello`, set once connected. */
  hello: HelloResult | undefined;

  private constructor(transport: Transport) {
    this.#transport = transport;
    transport.onMessage((text) => this.#receive(text));
    transport.onClose(() => this.#close());
  }

  /** Connects to `url`, sends `hello` and resolves once the service accepted it. */
  static async connect(url: string, options: ConnectOptions): Promise<EarfulClient> {
    return EarfulClient.open(await webSocketTransport(url), options);
  }

  /** Like `connect`, over a transport that is already open. */
  static async open(transport: Transport, options: ConnectOptions): Promise<EarfulClient> {
    const client = new EarfulClient(transport);
    try {
      client.hello = await client.call("hello", {
        token: options.token,
        client: options.client,
        protocol: options.protocol ?? NEEDED_PROTOCOL,
      });
    } catch (error) {
      client.close();
      throw error;
    }
    return client;
  }

  /** Calls a method and resolves with its result, or rejects with an `EarfulError`. */
  call<M extends MethodName>(method: M, params: Params<M>): Promise<Result<M>> {
    if (this.#closed) return Promise.reject(new EarfulError(CONNECTION_CLOSED, "the connection is closed"));
    const id = this.#nextId++;
    return new Promise<Result<M>>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.#transport.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  /** Calls `handler` for every event of that name; returns a function that stops it. Subscribe with
   * `events.subscribe` to receive them. */
  on<E extends EventName>(event: E, handler: (payload: Events[E]) => void): () => void {
    let set = this.#handlers.get(event);
    if (!set) this.#handlers.set(event, (set = new Set()));
    set.add(handler);
    return () => set.delete(handler);
  }

  /** Calls `handler` once when the connection closes; at once if it already has. Returns a function that stops
   * it. */
  onClose(handler: () => void): () => void {
    if (this.#closed) {
      handler();
      return () => {};
    }
    this.#closeHandlers.add(handler);
    return () => this.#closeHandlers.delete(handler);
  }

  /** Calls `handler` with every exception an event or close handler threw. Without one, such exceptions are
   * rethrown on their own, after the other handlers ran. */
  onError(handler: (error: unknown) => void): () => void {
    this.#errorHandlers.add(handler);
    return () => this.#errorHandlers.delete(handler);
  }

  /** Runs one handler; its exception neither escapes nor stops the others. */
  #run(handler: () => void): void {
    try {
      handler();
    } catch (error) {
      if (this.#errorHandlers.size === 0) {
        queueMicrotask(() => {
          throw error;
        });
      }
      for (const report of this.#errorHandlers) {
        try {
          report(error);
        } catch {
          // An error handler that throws has nowhere left to report to.
        }
      }
    }
  }

  /** Closes the connection; pending calls fail. */
  close(): void {
    if (this.#closed) return;
    this.#transport.close();
    this.#close();
  }


  #close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const error = new EarfulError(CONNECTION_CLOSED, "the connection closed");
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    for (const handler of this.#closeHandlers) this.#run(handler);
    this.#closeHandlers.clear();
    this.#resolveClosed();
  }

  #receive(text: string): void {
    let message: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof message.method === "string") {
      // A notification. Events this client does not know are ignored (ADR 0010).
      for (const handler of [...(this.#handlers.get(message.method) ?? [])]) {
        this.#run(() => handler(message.params as never));
      }
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    const error = message.error as { code?: unknown; message?: unknown; data?: unknown } | undefined;
    if (error && typeof error === "object") {
      const code = typeof error.code === "number" ? error.code : -32603;
      const text = typeof error.message === "string" ? error.message : "call failed";
      pending.reject(new EarfulError(code, text, error.data as ErrorData | undefined));
    } else {
      pending.resolve(message.result);
    }
  }
}
