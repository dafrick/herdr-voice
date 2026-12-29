// Finding Earful and its protocol fit (mod/lib/earful.js, design 9, ADR 0010, ADR 0016).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// @ts-expect-error -- the mod is plain JavaScript without types
import { MOD_VERSION, protocolFit, resolveEarful, restartService, serviceHas, unreachableDetail } from "../../mod/lib/earful.js";

test("protocol fit: same major and at least our minor", () => {
  assert.equal(protocolFit("1.0.0", "1.0.0"), "ok");
  assert.equal(protocolFit("1.3.2", "1.2.0"), "ok");
  assert.equal(protocolFit("1.1.0", "1.2.0"), "too_old");
  assert.equal(protocolFit("0.9.0", "1.0.0"), "too_old");
  assert.equal(protocolFit("2.0.0", "1.0.0"), "too_new");
  assert.equal(protocolFit("garbage", "1.0.0"), "unknown");
});

type Exec = (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
const versions = (byBin: Record<string, string | null>): Exec => async (cmd, args) => {
  if (cmd === "sh") return { code: 0, stdout: "/data", stderr: "" };
  assert.deepEqual(args, ["version", "--json"]);
  const protocol = byBin[cmd];
  if (protocol === undefined) throw new Error("not found");
  return protocol === null ? { code: 1, stdout: "", stderr: "broken" } : { code: 0, stdout: JSON.stringify({ version: "0.1.0", protocol }), stderr: "" };
};

test("the PATH copy wins when it fits", async () => {
  const r = await resolveEarful(versions({ earful: "1.0.0", "/data/earful/bin/current/earful": "1.0.0" }));
  assert.equal(r.ok, true);
  assert.equal(r.bin, "earful");
});

test("the data-folder copy is used when the PATH copy is too old", async () => {
  const r = await resolveEarful(versions({ earful: "0.9.0", "/data/earful/bin/current/earful": "1.0.0" }));
  assert.equal(r.bin, "/data/earful/bin/current/earful");
});

test("no Earful means install; only an unfitting one means update", async () => {
  assert.deepEqual(await resolveEarful(versions({})), { ok: false, need: "install" });
  const r = await resolveEarful(versions({ earful: "2.0.0" }));
  assert.equal(r.need, "update");
  assert.equal(r.found.fit, "too_new");
  assert.deepEqual(await resolveEarful(versions({ earful: null })), { ok: false, need: "install" });
});

// @ts-expect-error -- the mod is plain JavaScript without types
import { compareVersions, setupMessage } from "../../mod/lib/earful.js";

test("versions compare in semver order, pre-releases before their release", () => {
  assert.equal(compareVersions("0.1.0-rc.1", "0.1.0-rc.2"), -1);
  assert.equal(compareVersions("0.1.0-rc.2", "0.1.0"), -1);
  assert.equal(compareVersions("0.1.0", "0.1.0-rc.2"), 1);
  assert.equal(compareVersions("0.1.0-rc.2", "0.1.0-rc.2"), 0);
  assert.equal(compareVersions("0.1.0-rc.10", "0.1.0-rc.2"), 1);
  assert.equal(compareVersions("0.1.9", "0.2.0-rc.1"), -1);
  assert.equal(compareVersions("1.0.0-alpha", "1.0.0-alpha.1"), -1);
  assert.equal(compareVersions("1.0.0-alpha.beta", "1.0.0-alpha.1"), 1);
  assert.equal(compareVersions("1.0.0+build.5", "1.0.0"), 0);
  assert.equal(compareVersions("?", "0.1.0"), null);
  // Only the semver grammar: no leading zeros in numbers, no empty identifiers, no "v" (review of #58).
  assert.equal(compareVersions("0.1.0-rc.01", "0.1.0-rc.1"), null);
  assert.equal(compareVersions("0.1.0-rc.1", "0.1.0-rc.01"), null);
  assert.equal(compareVersions("0.1.0-rc..1", "0.1.0"), null);
  assert.equal(compareVersions("01.0.0", "1.0.0"), null);
  assert.equal(compareVersions("v0.1.0", "0.1.0"), null);
  assert.equal(compareVersions("0.1.0-0a", "0.1.0-0b"), -1);
  assert.equal(compareVersions("0.1.0", undefined), null);
});

/** A fake `exec` where each binary reports `{version, protocol}`, or is missing (absent). */
const installed = (byBin: Record<string, { version: string; protocol: string }>): Exec => async (cmd, args) => {
  if (cmd === "sh") return { code: 0, stdout: "/data", stderr: "" };
  assert.deepEqual(args, ["version", "--json"]);
  const v = byBin[cmd];
  if (!v) throw new Error("not found");
  return { code: 0, stdout: JSON.stringify(v), stderr: "" };
};
const data = "/data/earful/bin/current/earful";

test("the copy in Earful's data folder older than the pinned release is used, marked outdated (review of #57, #58)", async () => {
  // It still fits, so dictation keeps using it; setup and the settings offer the update.
  const r = await resolveEarful(installed({ [data]: { version: "0.1.0-rc.1", protocol: "1.0.0" } }), { pinned: "0.1.0-rc.2" });
  assert.deepEqual(r, { ok: true, bin: data, version: "0.1.0-rc.1", protocol: "1.0.0", outdated: { pinned: "0.1.0-rc.2" } });
  // A release after its own release candidates.
  const rc = await resolveEarful(installed({ [data]: { version: "0.1.0-rc.2", protocol: "1.0.0" } }), { pinned: "0.1.0" });
  assert.deepEqual(rc.outdated, { pinned: "0.1.0" });
});

test("the mod's own copy at or above the pinned release is used; a newer one is never downgraded", async () => {
  for (const version of ["0.1.0-rc.2", "0.1.0", "0.2.0"]) {
    const r = await resolveEarful(installed({ [data]: { version, protocol: "1.0.0" } }), { pinned: "0.1.0-rc.2" });
    assert.deepEqual([r.ok, r.bin, r.version, r.outdated], [true, data, version, undefined], version);
  }
  // A version it cannot read is used as before: the protocol already fits.
  assert.equal((await resolveEarful(installed({ [data]: { version: "?", protocol: "1.0.0" } }), { pinned: "0.1.0-rc.2" })).ok, true);
  // Without a lock, nothing to compare with.
  assert.equal((await resolveEarful(installed({ [data]: { version: "0.0.1", protocol: "1.0.0" } }))).ok, true);
});

test("an Earful on PATH that fits is the person's choice: used whatever its version, never updated", async () => {
  const r = await resolveEarful(
    installed({ earful: { version: "0.1.0-rc.1", protocol: "1.0.0" }, [data]: { version: "0.1.0-rc.2", protocol: "1.0.0" } }),
    { pinned: "0.1.0-rc.2" },
  );
  assert.deepEqual([r.ok, r.bin, r.version, r.outdated], [true, "earful", "0.1.0-rc.1", undefined]);
});

test("what the mic says when Earful needs setup", () => {
  assert.equal(setupMessage({ ok: false, need: "install" }), "Earful, the dictation service, is not installed");
  assert.equal(setupMessage({ ok: false, need: "update", found: { fit: "too_old", protocol: "0.9.0" } }), "Earful (protocol 0.9.0) is too old · needs protocol 1.0.0");
  assert.equal(setupMessage({ ok: false, need: "update", found: { fit: "too_new", protocol: "2.0.0" } }), "Earful (protocol 2.0.0) is newer than herdr-voice · update the mod");
});

// @ts-expect-error -- the mod is plain JavaScript without types
import { ConnectError, HELLO_ATTEMPTS, TimeoutError, connectEarful, connectFailure, isLoopbackUrl, withTimeout } from "../../mod/lib/earful.js";

const now = () => Promise.resolve();
const never = () => new Promise<never>(() => {});

test("withTimeout: a step that never answers times out; one that answers wins", async () => {
  await assert.rejects(withTimeout(never(), "hello", now), (e: Error) => e instanceof TimeoutError);
  assert.equal(await withTimeout(Promise.resolve(7), "x", () => new Promise((r) => setTimeout(r, 5))), 7);
});

test("only Earful's loopback address gets the token", () => {
  assert.ok(isLoopbackUrl("ws://127.0.0.1:41234/"));
  assert.ok(isLoopbackUrl("ws://[::1]:41234"));
  for (const bad of ["ws://example.com:80/", "wss://127.0.0.1:1/", "ws://127.0.0.1.evil:1/", "ws://0.0.0.0:1/", "http://127.0.0.1:1/"]) {
    assert.equal(isLoopbackUrl(bad), false, bad);
  }
});

const connectExec = (url: string) => async () => ({ code: 0, stdout: JSON.stringify({ url, token: "secret" }), stderr: "" });

test("a service that never answers hello gives up with “Couldn't start Earful” and closes the socket", async () => {
  let closed = false;
  const socket = { read: never, write: async () => {}, close: async () => { closed = true; } };
  await assert.rejects(
    connectEarful({ exec: connectExec("ws://127.0.0.1:5/"), connect: async () => socket, bin: "earful", spawn: (c: { run(): Promise<void> }) => void c.run(), sleep: now }),
    (e: InstanceType<typeof ConnectError>) => e.kind === "start" && e.message === "Couldn't start Earful",
  );
  assert.equal(closed, true);
});

test("a connection that never opens times out too", async () => {
  await assert.rejects(
    connectEarful({ exec: connectExec("ws://127.0.0.1:5/"), connect: never, bin: "earful", spawn: () => {}, sleep: now }),
    (e: InstanceType<typeof ConnectError>) => e.message === "Couldn't start Earful",
  );
});

test("a start that fails says why, once: Earful's own message, not “Couldn't start Earful” twice", async () => {
  const error = { error: { code: "start_failed", message: "The service did not start within 10 seconds", hint: "Run `earful serve` to see why it fails." } };
  const exec = async () => ({ code: 1, stdout: JSON.stringify(error), stderr: "earful: The service did not start within 10 seconds\n" });
  const e = await connectEarful({ exec, connect: never, bin: "earful", spawn: () => {}, sleep: now }).catch((e: unknown) => e);
  assert.equal(connectFailure(e), "Couldn't start Earful: The service did not start within 10 seconds");
  // Without Earful's JSON (an Earful that crashed), its error output; anything else, its message.
  const crashed = await connectEarful({ exec: async () => ({ code: 101, stdout: "", stderr: "thread 'main' panicked\n" }), connect: never, bin: "earful", spawn: () => {}, sleep: now }).catch((e: unknown) => e);
  assert.equal(connectFailure(crashed), "Couldn't start Earful: thread 'main' panicked");
  assert.equal(connectFailure(new Error("boom")), "Couldn't start Earful: boom");
});

test("a connection closed before hello is answered is opened again, a few times", async () => {
  // Earful closes a connection whose hello comes too late, or that newer connections pushed out of its pending
  // places; the mod connects again instead of showing "Couldn't start Earful" at once.
  const socketThat = (answers: boolean) => {
    const replies: (string | null)[] = [];
    let wake: (() => void) | null = null;
    return {
      async read() {
        while (!replies.length) await new Promise<void>((r) => (wake = r));
        const r = replies.shift();
        if (r === null) throw new Error("closed");
        return r;
      },
      async write(text: string) {
        const m = JSON.parse(text);
        replies.push(answers ? JSON.stringify({ jsonrpc: "2.0", id: m.id, result: m.method === "hello" ? { protocol: "1.0.0" } : {} }) : null);
        wake?.();
      },
      async close() {},
    };
  };
  // Only the retry's own pause passes; the call timeouts never fire.
  const sleep = (ms: number) => (ms < 1000 ? Promise.resolve() : never());
  let opened = 0;
  const { client } = await connectEarful({ exec: connectExec("ws://127.0.0.1:5/"), connect: async () => socketThat(++opened >= 3), bin: "earful", spawn: (c: { run(): Promise<void> }) => void c.run(), sleep });
  assert.equal(opened, 3);
  client.close();
  opened = 0;
  await assert.rejects(
    connectEarful({ exec: connectExec("ws://127.0.0.1:5/"), connect: async () => (opened++, socketThat(false)), bin: "earful", spawn: (c: { run(): Promise<void> }) => void c.run(), sleep }),
    (e: InstanceType<typeof ConnectError>) => e.kind === "hello" && e.message === "Couldn't start Earful",
  );
  assert.equal(opened, HELLO_ATTEMPTS);
});

test("a WebSocket handshake Earful drops is tried again too, but not one that timed out (#71 review)", async () => {
  // Earful counts a connection's time from the TCP accept, so under a flood it may drop one during the handshake:
  // herdr's connect then rejects. The mod's own 10 s timeout (the test above) is not tried again.
  const answering = () => {
    const replies: string[] = [];
    let wake: (() => void) | null = null;
    return {
      async read() {
        while (!replies.length) await new Promise<void>((r) => (wake = r));
        return replies.shift();
      },
      async write(text: string) {
        const m = JSON.parse(text);
        replies.push(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: m.method === "hello" ? { protocol: "1.0.0" } : {} }));
        wake?.();
      },
      async close() {},
    };
  };
  const sleep = (ms: number) => (ms < 1000 ? Promise.resolve() : never());
  let opened = 0;
  const helloTimes: number[][] = [];
  const { client } = await connectEarful({
    exec: connectExec("ws://127.0.0.1:5/"),
    connect: async () => {
      if (++opened < 3) throw new Error("connection reset during the handshake");
      return answering();
    },
    bin: "earful",
    spawn: (c: { run(): Promise<void> }) => void c.run(),
    sleep,
    onHello: (ms: number, attempt: number) => helloTimes.push([ms, attempt]),
  });
  assert.equal(opened, 3);
  client.close();
  // The time from the open socket to hello's reply, and which attempt it was, for the stress journey to log.
  assert.equal(helloTimes.length, 1);
  assert.ok(helloTimes[0][0] >= 0);
  assert.equal(helloTimes[0][1], 3);
  opened = 0;
  await assert.rejects(
    connectEarful({ exec: connectExec("ws://127.0.0.1:5/"), connect: async () => { opened++; throw new Error("reset"); }, bin: "earful", spawn: () => {}, sleep }),
    (e: InstanceType<typeof ConnectError>) => e.kind === "start" && e.message === "Couldn't start Earful",
  );
  assert.equal(opened, HELLO_ATTEMPTS);
});

test("a URL that is not loopback is refused before connecting", async () => {
  let connected = false;
  await assert.rejects(
    connectEarful({ exec: connectExec("ws://example.com:80/"), connect: async () => { connected = true; }, bin: "earful", spawn: () => {}, sleep: never }),
    (e: InstanceType<typeof ConnectError>) => e.kind === "start",
  );
  assert.equal(connected, false);
});

test("the popup subscribes to the topics it asks for", async () => {
  const sent: { method: string; params: { topics?: string[] } }[] = [];
  const replies: string[] = [];
  let wake: (() => void) | null = null;
  const socket = {
    async read() {
      while (!replies.length) await new Promise<void>((r) => (wake = r));
      return replies.shift();
    },
    async write(text: string) {
      const m = JSON.parse(text);
      sent.push(m);
      replies.push(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: m.method === "hello" ? { protocol: "1.0.0" } : {} }));
      wake?.();
    },
    async close() {},
  };
  const { client } = await connectEarful({ exec: connectExec("ws://127.0.0.1:5/"), connect: async () => socket, bin: "earful", spawn: (c: { run(): Promise<void> }) => void c.run(), sleep: never, topics: ["state"] });
  assert.deepEqual(sent.find((m) => m.method === "events.subscribe")?.params.topics, ["state"]);
  client.close();
});

test("the mod asks for the protocol of the Earful its lock pins, and accepts newer minors", async () => {
  // The tables come from the newest schema, which may be a later minor than the pinned Earful speaks.
  const lock = JSON.parse(readFileSync(new URL("../../mod/earful.lock.json", import.meta.url), "utf8"));
  assert.equal(protocolFit(lock.protocol), "ok");
  assert.equal(protocolFit("1.1.0"), "ok");
  const hellos: string[] = [];
  const replies: string[] = [];
  let wake: (() => void) | null = null;
  const socket = {
    async read() {
      while (!replies.length) await new Promise<void>((r) => (wake = r));
      return replies.shift();
    },
    async write(text: string) {
      const m = JSON.parse(text);
      if (m.method === "hello") hellos.push(m.params.protocol);
      replies.push(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: m.method === "hello" ? { protocol: lock.protocol } : {} }));
      wake?.();
    },
    async close() {},
  };
  const { client } = await connectEarful({ exec: connectExec("ws://127.0.0.1:5/"), connect: async () => socket, bin: "earful", spawn: (c: { run(): Promise<void> }) => void c.run(), sleep: never, topics: ["state"] });
  client.close();
  // A service refuses a client that asks for a newer minor than it speaks.
  assert.equal(protocolFit(lock.protocol, hellos[0]), "ok", `hello asked for ${hellos[0]}`);
});

test("the version the mod says in hello is the version in mod.json", () => {
  const mod = JSON.parse(readFileSync(new URL("../../mod/mod.json", import.meta.url), "utf8"));
  assert.equal(MOD_VERSION, mod.version);
});

// @ts-expect-error -- the mod is plain JavaScript without types
import { RECONNECT_AFTER_MS, Reconnects, loadSettings, reconnectAfterDrop, serviceState, withReconnect } from "../../mod/lib/earful.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { CONNECTION_CLOSED, EarfulError, QUEUE_FULL } from "../../mod/lib/rpc.js";

test("loadSettings: an Earful that takes the connection but never answers times out (review of #51)", async () => {
  const silent = { call: () => never() };
  await assert.rejects(loadSettings(silent, now), (e: Error) => e instanceof TimeoutError);
});

test("loadSettings: the popup's first calls, with a missing device or model list read as empty", async () => {
  const answers: Record<string, unknown> = { "dictation.status": { sessions: [] }, "result.last": null, "config.get": { model: "base" } };
  const client = {
    call: (method: string) => (method in answers ? Promise.resolve(answers[method]) : Promise.reject(new Error(`${method} failed`))),
  };
  assert.deepEqual(await loadSettings(client, never), { state: { sessions: [] }, result: null, config: { model: "base" }, devices: [], models: [] });
});

test("a connection that dropped soon after it was made is not made again by itself; one that worked a while is", () => {
  assert.equal(reconnectAfterDrop(1_000, 1_000 + RECONNECT_AFTER_MS - 1), false);
  assert.equal(reconnectAfterDrop(1_000, 1_000 + RECONNECT_AFTER_MS), true);
  assert.equal(reconnectAfterDrop(null, 50_000), false);
});

test("serviceState: after a drop, whether the service runs, has stopped, or can't be told (#47 review, finding 3)", async () => {
  const asked: string[][] = [];
  const exec = (r: { code: number; stdout: string } | Error) => async (bin: string, args: string[]) => {
    asked.push([bin, ...args]);
    if (r instanceof Error) throw r;
    return { ...r, stderr: "" };
  };
  assert.equal(await serviceState(exec({ code: 0, stdout: '{"running": true, "pid": 7}' }), "/bin/earful"), "running");
  assert.deepEqual(asked[0], ["/bin/earful", "status", "--json"]);
  // `earful status` looked and found no service: that proves it stopped.
  assert.equal(await serviceState(exec({ code: 0, stdout: '{"running": false}' }), "/bin/earful"), "stopped");
  // No answer in time (a starved machine), a failed run, or output it can't read prove nothing.
  assert.equal(await serviceState(exec(new Error("timed out")), "/bin/earful"), "unknown");
  assert.equal(await serviceState(exec({ code: 1, stdout: "" }), "/bin/earful"), "unknown");
  assert.equal(await serviceState(exec({ code: 0, stdout: "not json" }), "/bin/earful"), "unknown");
  assert.equal(await serviceState(async () => ({ code: 0, stdout: "{}", stderr: "" }), null), "unknown");
});

test("Reconnects: each drop in a minute doubles the wait before connecting again, up to 5 s (#47 review, finding 7)", () => {
  const r = new Reconnects();
  const waits = [0, 2_000, 4_000, 6_000, 8_000, 10_000, 12_000].map((t) => r.dropped(t, { worked: true }));
  assert.deepEqual(waits, [250, 500, 1_000, 2_000, 4_000, 5_000, 5_000]);
  // A quiet minute later, a drop waits the shortest time again.
  assert.equal(r.dropped(80_000, { worked: true }), 250);
});

test("Reconnects: five connections in a row that dropped before they worked stop it, until Retry (#47 review, finding 7)", () => {
  const r = new Reconnects();
  // herdr-app dropping a slow reader still lets each connection load: it never stops for that.
  for (let t = 0; t < 20; t++) assert.notEqual(r.dropped(t * 3_000, { worked: true }), null);
  for (let i = 0; i < 4; i++) assert.notEqual(r.dropped(70_000 + i, { worked: false }), null);
  assert.equal(r.dropped(70_010, { worked: false }), null);
  r.reset();
  assert.equal(r.dropped(200_000, { worked: false }), 250);
});

const closed = () => new EarfulError(CONNECTION_CLOSED, "the connection closed");
const unsent = () => Object.assign(new EarfulError(CONNECTION_CLOSED, "the connection is closed"), { unsent: true });

test("withReconnect: an action that is not safe to repeat (Insert again) runs again only if it was never sent (review of #51)", async () => {
  let delivered = 0;
  const deliver = async () => {
    delivered += 1;
    if (delivered === 1) throw closed();
    return "inserted";
  };
  await assert.rejects(withReconnect(async () => ({}), deliver, { repeatable: false }), (e: { code: number }) => e.code === CONNECTION_CLOSED);
  assert.equal(delivered, 1);
  let tries = 0;
  const value = await withReconnect(
    async () => ({}),
    async () => {
      tries += 1;
      if (tries === 1) throw unsent();
      return "inserted";
    },
    { repeatable: false },
  );
  assert.equal(value, "inserted");
  assert.equal(tries, 2);
});

test("withReconnect: an action the dropped connection failed runs again on a new connection (#47)", async () => {
  const first = { name: "first" };
  const second = { name: "second" };
  const clients = [first, second];
  const used: string[] = [];
  const value = await withReconnect(
    async () => clients.shift() ?? null,
    async (c: { name: string }) => {
      used.push(c.name);
      if (c === first) throw closed();
      return "copied";
    },
  );
  assert.equal(value, "copied");
  assert.deepEqual(used, ["first", "second"]);
});

test("withReconnect: the connection that failed the call is closed before it asks for another, so it never gets the dead one back (#47)", async () => {
  // herdr-app refuses the write at once, before the connection's reader has noticed it closed: the popup would hand
  // back the same connection, and the call sent on it again never answered.
  const dead = { closed: false, close() { this.closed = true; } };
  const fresh = { closed: false, close() { this.closed = true; } };
  const used: string[] = [];
  const value = await withReconnect(
    async () => (dead.closed ? fresh : dead),
    async (c: typeof dead) => {
      used.push(c === dead ? "dead" : "fresh");
      if (c === dead) throw closed();
      return "copied";
    },
  );
  assert.equal(value, "copied");
  assert.deepEqual(used, ["dead", "fresh"]);
  assert.equal(fresh.closed, false);
});

test("withReconnect: on a machine so busy that the new connection drops too, Copy still gets through (#47)", async () => {
  // Under the stress path herdr-app dropped the connection every few seconds, and a Copy that took a second could
  // lose its connection twice.
  let tries = 0;
  const value = await withReconnect(
    async () => ({ close() {} }),
    async () => {
      tries += 1;
      if (tries < 3) throw closed();
      return "copied";
    },
  );
  assert.equal(value, "copied");
  assert.equal(tries, 3);
});

test("withReconnect: at most three tries, and only for a closed connection", async () => {
  let calls = 0;
  await assert.rejects(
    withReconnect(async () => ({}), async () => {
      calls += 1;
      throw closed();
    }),
    (e: { code: number }) => e.code === CONNECTION_CLOSED,
  );
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(
    withReconnect(async () => ({}), async () => {
      calls += 1;
      throw new Error("busy");
    }),
    /busy/,
  );
  assert.equal(calls, 1);
});

test("withReconnect: herdr's full command queue is tried again on the same, healthy connection (#47 review, finding 10)", async () => {
  const full = () => Object.assign(new EarfulError(QUEUE_FULL, "could not send result.copy: WebSocket command queue is full"), { unsent: true });
  let closedIt = false;
  let gets = 0;
  const client = { close: () => (closedIt = true) };
  let tries = 0;
  const slept: number[] = [];
  const value = await withReconnect(
    async () => (gets++, client),
    async () => {
      tries += 1;
      if (tries === 1) throw full();
      return "copied";
    },
    { repeatable: false, sleep: async (ms: number) => void slept.push(ms) },
  );
  assert.equal(value, "copied");
  assert.equal(closedIt, false);
  assert.equal(gets, 1);
  assert.equal(slept.length, 1);
});

test("withReconnect: no connection to be had gives null, and the action does not run", async () => {
  let ran = false;
  assert.equal(await withReconnect(async () => null, async () => (ran = true)), null);
  assert.equal(ran, false);
});

test("why Earful can't be reached is said in plain words, never the raw error (review of #60)", () => {
  assert.equal(unreachableDetail(new ConnectError("start", "Couldn't start Earful", "The service did not start within 10 seconds")), "it didn't start");
  // A protocol mismatch already says it in plain words.
  const old = new ConnectError("protocol_too_old", "Earful 1.0 is too old · needs protocol 2.0.0", "Protocol too old");
  assert.equal(unreachableDetail(old), "Earful 1.0 is too old · needs protocol 2.0.0");
  // Anything else names nothing: the raw text goes to the log.
  assert.equal(unreachableDetail(new ConnectError("hello", "Couldn't start Earful", "Invalid params: unknown field `x`")), "");
  assert.equal(unreachableDetail(new Error("WebSocket error: Connection refused (os error 111)")), "");
  assert.equal(unreachableDetail(undefined), "");
});

test("a setting a later protocol added is used only with an Earful that has it", () => {
  assert.equal(serviceHas("1.2.0", "clipboard_clear_s"), true);
  assert.equal(serviceHas("1.3.0", "clipboard_clear_s"), true);
  assert.equal(serviceHas("1.1.0", "clipboard_clear_s"), false, "an older Earful still running");
  assert.equal(serviceHas(null, "clipboard_clear_s"), false);
  assert.equal(serviceHas("1.2.0", "language"), false, "only settings listed in FIELDS_SINCE");
  assert.equal(serviceHas("1.3.0", "backend"), true);
  assert.equal(serviceHas("1.2.0", "backend"), false, "an rc.3 Earful has no backend setting");
});

test("a restart for a new backend reconnects as after any drop, and ends its step even when that fails", async () => {
  // Review of #132: a failed reconnect must not leave "Restarting Earful…" on screen.
  const steps: unknown[] = [];
  const stopped = await restartService({
    stop: async () => "stopped",
    reconnect: async () => {
      steps.push("reconnect");
      throw new Error("Earful did not come back");
    },
    step: (s: unknown) => steps.push(s),
  });
  assert.equal(stopped, "stopped");
  // The step ends before reconnecting, so the drop handling is not held up and its error state shows.
  assert.deepEqual(steps, ["restarting", null, "reconnect"]);
});

test("a restart a dictation holds up stays pending, and one that could not stop too", async () => {
  for (const [stop, want] of [[async () => "stopping", "stopping"], [async () => "failed", "failed"], [async () => { throw new Error("x"); }, "failed"]] as const) {
    const steps: unknown[] = [];
    const got = await restartService({ stop, reconnect: async () => steps.push("reconnect"), step: (s: unknown) => steps.push(s) });
    assert.equal(got, want);
    assert.deepEqual(steps, ["restarting", "pending"]);
  }
});

// @ts-expect-error -- the mod is plain JavaScript without types
import { configHome, dataHome, stateHome } from "../../mod/lib/earful.js";
import { execFile } from "node:child_process";

/** herdr's `exec`, running the real program with `env` only. */
function realExec(env: Record<string, string>) {
  return (cmd: string, args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(cmd, args, { env: { PATH: process.env.PATH ?? "", ...env } }, (err, stdout, stderr) => {
        resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr });
      });
    });
}

test("the XDG folders ignore a relative or empty value, as the XDG spec and Earful do", async () => {
  const cases: [Record<string, string>, string | null, string | null][] = [
    [{ HOME: "/home/p" }, "/home/p/.local/share", "/home/p/.config"],
    [{ HOME: "/home/p", XDG_DATA_HOME: "/x/data", XDG_CONFIG_HOME: "/x/config" }, "/x/data", "/x/config"],
    [{ HOME: "/home/p", XDG_DATA_HOME: "rel/data", XDG_CONFIG_HOME: "./config" }, "/home/p/.local/share", "/home/p/.config"],
    [{ HOME: "/home/p", XDG_DATA_HOME: "", XDG_CONFIG_HOME: "" }, "/home/p/.local/share", "/home/p/.config"],
    [{ HOME: "home/p", XDG_DATA_HOME: "rel" }, null, null],
    [{}, null, null],
  ];
  for (const [env, data, config] of cases) {
    assert.equal(await dataHome(realExec(env)), data, JSON.stringify(env));
    assert.equal(await configHome(realExec(env)), config, JSON.stringify(env));
  }
  // Earful's log folder (add-service-log design 4).
  assert.equal(await stateHome(realExec({ HOME: "/home/p" })), "/home/p/.local/state");
  assert.equal(await stateHome(realExec({ HOME: "/home/p", XDG_STATE_HOME: "/x/state" })), "/x/state");
  assert.equal(await stateHome(realExec({ HOME: "/home/p", XDG_STATE_HOME: "rel" })), "/home/p/.local/state");
});
