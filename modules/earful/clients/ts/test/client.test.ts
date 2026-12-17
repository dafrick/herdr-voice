// Round trip against a tiny fake Earful: a JSON-RPC server over a real WebSocket on 127.0.0.1.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { CONNECTION_CLOSED, EarfulClient, EarfulError, ERROR_NUMBERS, NEEDED_PROTOCOL } from "../src/index.ts";
import type { State } from "../src/index.ts";

const TOKEN = "synthetic-test-token";

const recording: State = {
  sessions: [
    {
      id: "s1",
      state: "recording",
      owner: "test",
      started_at: "2026-12-16T10:00:00Z",
      recorded_ms: 0,
      limit_ms: 300000,
      target_label: "clipboard",
      device: "default",
    },
  ],
  last_outcome: null,
};

interface Request {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

let server: WebSocketServer;
let url: string;
const received: Request[] = [];

/** Answers the way protocol 1.0.0 says; anything before a good `hello` closes the connection. */
function fakeEarful(socket: WebSocket): void {
  let greeted = false;
  const reply = (id: number, body: object) => socket.send(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
  const notify = (method: string, params: unknown) => socket.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
  socket.on("message", (data) => {
    const request = JSON.parse(String(data)) as Request;
    received.push(request);
    if (!greeted && (request.method !== "hello" || request.params.token !== TOKEN)) return socket.close();
    switch (request.method) {
      case "hello":
        greeted = true;
        {
          // This fake speaks 1.0.0, as Earful 0.1.0-rc.1 does: a client that needs 1.1 or 2.x needs a newer service
          // (protocol_too_old); a client for 0.x is for an older major than the service speaks (protocol_too_new).
          const [major, minor] = String(request.params.protocol).split(".").map(Number);
          const code = major > 1 || (major === 1 && minor > 0) ? "protocol_too_old" : major < 1 ? "protocol_too_new" : null;
          if (code) {
            return reply(request.id, {
              error: {
                code: ERROR_NUMBERS[code],
                message: code,
                data: { code, service_protocol: "1.0.0", client_protocol: request.params.protocol },
              },
            });
          }
        }
        return reply(request.id, {
          result: { service_version: "0.1.0", protocol: "1.0.0", features: [], sinks: ["return", "clipboard"], backend: "cpu", later: true },
        });
      case "events.subscribe":
        return reply(request.id, { result: {} });
      case "dictation.start":
        reply(request.id, { result: { id: "s1" } });
        notify("event.unknown", { ignored: true });
        notify("event.level", { id: "s1", levels: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7] });
        return notify("event.state", recording);
      case "dictation.status":
        return reply(request.id, { result: recording });
      case "dictation.cancel":
        // A 1.1 service: a state and an outcome this client does not know.
        reply(request.id, { result: {} });
        return notify("event.state", {
          sessions: [{ ...recording.sessions[0], state: "paused", paused_total_ms: 10 }],
          last_outcome: { id: "s0", code: "kept_paused_timeout", notes: [{ code: "cleanup_skipped", reason: "timeout" }], at: "2026-12-16T10:00:00Z" },
        });
      case "config.set":
        return reply(request.id, {
          error: { code: ERROR_NUMBERS.busy, message: "busy", data: { code: "busy", owner: "T3 Code", target_label: "t7" } },
        });
      case "devices.monitor":
        reply(request.id, { result: { test_id: "t-1" } });
        notify("event.devices", { test_id: "t-1", devices: [{ name: "USB Headset", levels: [0, 0, 0, 0, 0.6, 0.6, 0.6, 0.6] }], ended: false });
        // The last event: the devices are closed, so the levels are 0.
        return notify("event.devices", { test_id: "t-1", devices: [{ name: "USB Headset", levels: [0, 0, 0, 0, 0, 0, 0, 0] }], ended: true });
      case "service.stop":
        return socket.close();
      default:
        return reply(request.id, { error: { code: -32601, message: "method not found" } });
    }
  });
}

before(async () => {
  server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  server.on("connection", fakeEarful);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  url = `ws://127.0.0.1:${address.port}`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

const options = { token: TOKEN, client: { name: "test", version: "0.0.0" } };

test("hello sends the token and the protocol the client needs, which a 1.0.0 service accepts", async () => {
  const client = await EarfulClient.connect(url, options);
  assert.equal(client.hello?.protocol, "1.0.0");
  assert.deepEqual(client.hello?.sinks, ["return", "clipboard"]);
  const hello = received.findLast((r) => r.method === "hello");
  assert.deepEqual(hello?.params, { token: TOKEN, client: options.client, protocol: NEEDED_PROTOCOL });
  client.close();
});

test("calls and events round-trip with their types", async () => {
  const client = await EarfulClient.connect(url, options);
  await client.call("events.subscribe", { topics: ["state", "level"] });
  const state = new Promise<State>((resolve) => client.on("event.state", resolve));
  const levels: number[][] = [];
  client.on("event.level", (level) => levels.push(level.levels));
  const started = await client.call("dictation.start", { sink: "clipboard" });
  assert.equal(started.id, "s1");
  assert.equal((await state).sessions[0]?.state, "recording");
  assert.equal(levels.length, 1);
  const status = await client.call("dictation.status", {});
  assert.deepEqual(status, recording);
  assert.deepEqual(received.findLast((r) => r.method === "dictation.start")?.params, { sink: "clipboard" });
  client.close();
});

test("a device test's levels arrive as event.devices", async () => {
  const client = await EarfulClient.connect(url, options);
  await client.call("events.subscribe", { topics: ["devices"] });
  const seen: { test: string; name: string; newest: number | undefined; ended: boolean }[] = [];
  const ended = new Promise<void>((resolve) =>
    client.on("event.devices", (levels) => {
      for (const d of levels.devices) seen.push({ test: levels.test_id, name: d.name, newest: d.levels[7], ended: levels.ended });
      if (levels.ended) resolve();
    }),
  );
  const { test_id } = await client.call("devices.monitor", { devices: ["USB Headset"] });
  assert.equal(test_id, "t-1");
  await ended;
  assert.deepEqual(seen, [
    { test: "t-1", name: "USB Headset", newest: 0.6, ended: false },
    { test: "t-1", name: "USB Headset", newest: 0, ended: true },
  ]);
  assert.deepEqual(received.findLast((r) => r.method === "devices.monitor")?.params, { devices: ["USB Headset"] });
  client.close();
});

test("protocol errors carry their code and data", async () => {
  const client = await EarfulClient.connect(url, options);
  const error = await client.call("config.set", { patch: { model: "base" } }).catch((e: unknown) => e);
  assert.ok(error instanceof EarfulError);
  assert.equal(error.code, ERROR_NUMBERS.busy);
  assert.ok(error.is("busy"));
  assert.equal(error.data?.owner, "T3 Code");
  client.close();
});

test("a client that needs a newer protocol gets protocol_too_old", async () => {
  const error = await EarfulClient.connect(url, { ...options, protocol: "2.0" }).catch((e: unknown) => e);
  assert.ok(error instanceof EarfulError);
  assert.ok(error.is("protocol_too_old"));
  assert.equal(error.data?.service_protocol, "1.0.0");
  assert.equal(error.data?.client_protocol, "2.0");
});

test("a client for an older major version gets protocol_too_new", async () => {
  const error = await EarfulClient.connect(url, { ...options, protocol: "0.9" }).catch((e: unknown) => e);
  assert.ok(error instanceof EarfulError);
  assert.ok(error.is("protocol_too_new"));
});

test("values from a later minor version pass through without failing", async () => {
  const client = await EarfulClient.connect(url, options);
  const state = new Promise<State>((resolve) => client.on("event.state", resolve));
  await client.call("dictation.cancel", { id: "s1" });
  const s = await state;
  assert.equal(s.sessions[0]?.state, "paused");
  assert.equal(s.last_outcome?.code, "kept_paused_timeout");
  client.close();
});

test("a handler that throws does not stop the others and is reported", async () => {
  const client = await EarfulClient.connect(url, options);
  const reported: unknown[] = [];
  client.onError((error) => reported.push(error));
  client.on("event.state", () => {
    throw new Error("handler bug");
  });
  const state = new Promise<State>((resolve) => client.on("event.state", resolve));
  await client.call("dictation.start", { sink: "clipboard" });
  assert.equal((await state).sessions.length, 1);
  assert.equal(reported.length, 1);
  assert.match(String(reported[0]), /handler bug/);
  client.close();
});

test("the client signals when the connection is lost", async () => {
  const client = await EarfulClient.connect(url, options);
  let calls = 0;
  client.onClose(() => calls++);
  await client.call("service.stop", {}).catch(() => {});
  await client.closed;
  assert.equal(calls, 1);
  let late = 0;
  client.onClose(() => late++);
  assert.equal(late, 1, "a handler added after the close runs at once");
});

test("a wrong token gets the connection closed", async () => {
  const error = await EarfulClient.connect(url, { ...options, token: "old" }).catch((e: unknown) => e);
  assert.ok(error instanceof EarfulError);
  assert.equal(error.code, CONNECTION_CLOSED);
});

test("pending calls fail when the service closes the connection", async () => {
  const client = await EarfulClient.connect(url, options);
  const error = await client.call("service.stop", {}).catch((e: unknown) => e);
  assert.ok(error instanceof EarfulError);
  assert.equal(error.code, CONNECTION_CLOSED);
  await assert.rejects(client.call("dictation.status", {}), EarfulError);
});
