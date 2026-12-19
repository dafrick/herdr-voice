// The mod's JSON-RPC client (mod/lib/rpc.js) against a fake socket.
import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { CONNECTION_CLOSED, EarfulError, QUEUE_FULL, RpcClient } from "../../mod/lib/rpc.js";

// A connection that ends by itself is logged (run()); the tests end theirs that way, so the log stays quiet here.
beforeEach(() => {
  mock.restoreAll();
  mock.method(console, "error", () => {});
});

/** A socket whose `read()` hands out what `push` gives it; `end()` closes it. */
function fakeSocket() {
  const sent: string[] = [];
  const queue: (string | null)[] = [];
  let wake: (() => void) | null = null;
  return {
    sent,
    push(m: string | null) {
      queue.push(m);
      wake?.();
    },
    async read() {
      while (!queue.length) await new Promise<void>((r) => (wake = r));
      return queue.shift() ?? null;
    },
    async write(text: string) {
      sent.push(text);
    },
    async close() {
      queue.push(null);
      wake?.();
    },
  };
}

test("a call is answered by the reply with its id", async () => {
  const s = fakeSocket();
  const c = new RpcClient(s);
  const running = c.run();
  const call = c.call("dictation.start", { sink: "herdr-terminal", target: { terminal: "t1" } });
  const req = JSON.parse(s.sent[0]);
  assert.equal(req.method, "dictation.start");
  assert.equal(req.jsonrpc, "2.0");
  s.push(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { id: "d-1" } }));
  assert.deepEqual(await call, { id: "d-1" });
  s.push(null);
  await running;
});

test("a protocol error rejects with its code and data", async () => {
  const s = fakeSocket();
  const c = new RpcClient(s);
  const running = c.run();
  const call = c.call("dictation.start", { sink: "herdr-terminal" });
  const req = JSON.parse(s.sent[0]);
  s.push(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: 1003, message: "busy", data: { code: "busy", owner: "cli" } } }));
  await assert.rejects(call, (e: InstanceType<typeof EarfulError>) => e.is("busy") && e.data.owner === "cli");
  s.push(null);
  await running;
});

test("unknown methods and missing params are refused before sending", async () => {
  const c = new RpcClient(fakeSocket());
  await assert.rejects(c.call("dictation.pause", {}), /unknown Earful method/);
  await assert.rejects(c.call("dictation.finish", {}), /missing id/);
});

test("events reach their handlers; unknown events are ignored", async () => {
  const s = fakeSocket();
  const c = new RpcClient(s);
  const seen: unknown[] = [];
  c.on("event.level", (p: unknown) => seen.push(p));
  const running = c.run();
  s.push(JSON.stringify({ jsonrpc: "2.0", method: "event.level", params: { id: "d-1", levels: [0, 0, 0, 0, 0, 0, 0, 0.5] } }));
  s.push(JSON.stringify({ jsonrpc: "2.0", method: "event.future", params: {} }));
  s.push("not json");
  s.push(null);
  await running;
  assert.equal(seen.length, 1);
});

test("a closed connection fails pending calls and calls the close handlers once", async () => {
  const s = fakeSocket();
  const c = new RpcClient(s);
  let closed = 0;
  c.onClose(() => closed++);
  const running = c.run();
  const call = c.call("dictation.status", {});
  s.push(null);
  await running;
  await assert.rejects(call, (e: InstanceType<typeof EarfulError>) => e.code === CONNECTION_CLOSED);
  await assert.rejects(c.call("dictation.status", {}), (e: InstanceType<typeof EarfulError>) => e.code === CONNECTION_CLOSED);
  assert.equal(closed, 1);
});

test("a close says whether the request was sent: a pending call may have run, an unsent one did not (review of #51)", async () => {
  const s = fakeSocket();
  const c = new RpcClient(s);
  const running = c.run();
  const pending = c.call("result.deliver", { sink: "herdr-terminal" });
  s.push(null);
  await running;
  await assert.rejects(pending, (e: InstanceType<typeof EarfulError>) => e.code === CONNECTION_CLOSED && e.unsent !== true);
  await assert.rejects(c.call("result.deliver", { sink: "herdr-terminal" }), (e: InstanceType<typeof EarfulError>) => e.code === CONNECTION_CLOSED && e.unsent === true);
  const broken = new RpcClient({ ...fakeSocket(), write: async () => Promise.reject(new Error("broken pipe")) });
  await assert.rejects(broken.call("result.copy", {}), (e: InstanceType<typeof EarfulError>) => e.code === CONNECTION_CLOSED && e.unsent === true);
});

test("a connection that closes by itself is logged with why; one the mod closes is not (#47)", async (t) => {
  const logged: string[] = [];
  mock.restoreAll();
  t.mock.method(console, "error", (line: string) => logged.push(line));
  // herdr-app's WebSocket after it dropped a reader that fell behind: the next read fails.
  const dropped = new RpcClient({ read: async () => Promise.reject(new Error("WebSocket connection is closed")), write: async () => {}, close: async () => {} });
  await dropped.run();
  assert.equal(dropped.closed, true);
  assert.equal(dropped.closeReason, "WebSocket connection is closed");
  assert.deepEqual(logged, ["herdr-voice: the connection to Earful closed: WebSocket connection is closed"]);
  const s = fakeSocket();
  const mine = new RpcClient(s);
  const running = mine.run();
  mine.close();
  await running;
  assert.equal(logged.length, 1, "closing it on purpose logs nothing");
});

test("herdr's full command queue is its own error: the connection is fine and nothing was sent (#47 review, finding 10)", async () => {
  const c = new RpcClient({ ...fakeSocket(), write: async () => Promise.reject(new Error("WebSocket command queue is full")) });
  await assert.rejects(c.call("result.copy", {}), (e: InstanceType<typeof EarfulError>) => e.code === QUEUE_FULL && e.unsent === true);
  assert.equal(c.closed, false);
});
