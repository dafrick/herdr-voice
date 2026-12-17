// Finding and reaching Earful (add-voice-dictation design 9, ADR 0016). Only Earful's public interface: the CLI
// (`earful version --json`, `earful service connect --json`) and the protocol over the local WebSocket.
//
// The herdr functions come in as arguments (`exec`, `connect`), so this file runs in Node for its tests.
import { ERROR, TOPIC } from "./known.js";
import { EarfulError, RpcClient } from "./rpc.js";

/**
 * The protocol the mod needs: the oldest version that has everything it uses (ADR 0010). It asks for this in
 * `hello` and accepts any Earful of this major and at least this minor. Not `PROTOCOL_VERSION` from `protocol.js`,
 * which is the schema the tables were generated from and may be newer than the Earful the lock pins.
 */
export const NEEDED_PROTOCOL = "1.0.0";

/** Who the mod says it is in `hello`; Earful shows it to other clients as the owner of a dictation. */
export const CLIENT_NAME = "herdr-voice";
/** `version` in mod.json; a test keeps the two equal (a mod cannot read its own mod.json cheaply). */
export const MOD_VERSION = "0.1.0-rc.1";

/** The events the mic follows; the popup follows only `state`. */
export const TOPICS = [TOPIC.state, TOPIC.level, TOPIC.result];

/** How long connecting, `hello` and `dictation.start` may take before the mod gives up (a wedged service). */
export const TIMEOUT_MS = 10_000;

/** A step that did not answer in time. */
export class TimeoutError extends Error {
  constructor(what) {
    super(`${what} did not answer within ${TIMEOUT_MS / 1000} s`);
    this.name = "TimeoutError";
  }
}

/**
 * `promise`, or a `TimeoutError` once `sleep(ms)` resolves first. `sleep` is the view's `cx.sleep`, so the wait
 * runs on herdr's executor (mods have no setTimeout).
 */
export function withTimeout(promise, what, sleep, ms = TIMEOUT_MS) {
  let done = false;
  const settled = promise.finally(() => (done = true));
  // Once `promise` settled, the race is decided and the timer's branch ends quietly.
  const timer = sleep(ms).then(() => {
    if (!done) throw new TimeoutError(what);
  });
  return Promise.race([settled, timer.then(() => new Promise(() => {}))]);
}

/** Whether `url` is Earful's loopback WebSocket (ADR 0009): `ws://127.0.0.1:<port>/` or `ws://[::1]:<port>/`. */
export function isLoopbackUrl(url) {
  return /^ws:\/\/(127\.0\.0\.1|\[::1\]):\d{1,5}(\/[^\s]*)?$/.test(String(url ?? ""));
}

function parseVersion(text) {
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(String(text ?? "").trim());
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] ?? 0) } : null;
}

/**
 * How a protocol version an Earful reports fits the one the mod needs (ADR 0010): `ok` for the same major with
 * at least our minor, `too_old` for an older one, `too_new` for a newer major, `unknown` when it cannot be read.
 */
export function protocolFit(reported, needed = NEEDED_PROTOCOL) {
  const r = parseVersion(reported);
  const n = parseVersion(needed);
  if (!r || !n) return "unknown";
  if (r.major > n.major) return "too_new";
  if (r.major < n.major || r.minor < n.minor) return "too_old";
  return "ok";
}

/** Runs `earful version --json` with `bin`; resolves `{version, protocol}` or null when it cannot run. */
async function version(exec, bin) {
  try {
    const r = await exec(bin, ["version", "--json"], { timeout: 10_000 });
    if (r.code !== 0) return null;
    const out = JSON.parse(r.stdout);
    return typeof out?.protocol === "string" ? { version: String(out.version ?? "?"), protocol: out.protocol } : null;
  } catch {
    return null;
  }
}

/** `$XDG_DATA_HOME` (or `~/.local/share`), read through `sh`, since a mod cannot read its environment. */
export async function dataHome(exec) {
  try {
    const r = await exec("sh", ["-c", 'printf %s "${XDG_DATA_HOME:-$HOME/.local/share}"'], { timeout: 5_000 });
    return r.code === 0 && r.stdout ? r.stdout : null;
  } catch {
    return null;
  }
}

/** Where the mod's own install puts Earful: `$XDG_DATA_HOME/earful/bin/current/earful` (design 10). */
async function dataCopy(exec) {
  const home = await dataHome(exec);
  return home ? `${home}/earful/bin/current/earful` : null;
}

/**
 * Finds the Earful to use: the one on PATH when its protocol fits, else the copy in Earful's data folder when
 * that one fits. Resolves `{ok: true, bin, version, protocol}`, or `{ok: false, need, found?}` where `need` is
 * `install` (none found) or `update` (only copies that are too old or too new; `found` says what was found).
 */
export async function resolveEarful(exec) {
  const found = [];
  const candidates = ["earful"];
  const data = await dataCopy(exec);
  if (data) candidates.push(data);
  for (const bin of candidates) {
    const v = await version(exec, bin);
    if (!v) continue;
    const fit = protocolFit(v.protocol);
    if (fit === "ok") return { ok: true, bin, version: v.version, protocol: v.protocol };
    found.push({ bin, ...v, fit });
  }
  return found.length ? { ok: false, need: "update", found: found[0] } : { ok: false, need: "install" };
}

/** Why connecting failed, for the person. */
export class ConnectError extends Error {
  constructor(kind, message, detail) {
    super(message);
    this.name = "ConnectError";
    /** `start` (the service did not start), `protocol_too_old`, `protocol_too_new` or `hello`. */
    this.kind = kind;
    this.detail = detail;
  }
}

/**
 * Connects to the service, starting it if needed: `earful service connect --json` gives `{url, token}`, then the
 * WebSocket, `hello` and the subscription. `connect(url)` opens the socket (herdr's `WebSocket.connect`).
 * Resolves `{client, hello}`. `spawn(client)` must run `client.run()` in a task of its own (and may register
 * event handlers first); it is called before the first call, so replies are read.
 */
export async function connectEarful({ exec, connect, bin, spawn, sleep, topics = TOPICS }) {
  let info;
  try {
    const r = await exec(bin, ["service", "connect", "--json"], { timeout: 15_000 });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `exit ${r.code}`);
    info = JSON.parse(r.stdout);
    if (typeof info?.url !== "string" || typeof info?.token !== "string") throw new Error("no url and token");
    // The token goes only to Earful's own loopback address.
    if (!isLoopbackUrl(info.url)) throw new Error(`not a loopback WebSocket: ${info.url}`);
  } catch (e) {
    throw new ConnectError("start", "Couldn't start Earful", e?.message ?? String(e));
  }
  let socket;
  try {
    socket = await withTimeout(connect(info.url), "connecting", sleep);
  } catch (e) {
    throw new ConnectError("start", "Couldn't start Earful", e?.message ?? String(e));
  }
  const client = new RpcClient(socket);
  spawn(client);
  try {
    const hello = await withTimeout(
      client.call("hello", { token: info.token, client: { name: CLIENT_NAME, version: MOD_VERSION }, protocol: NEEDED_PROTOCOL }),
      "hello",
      sleep,
    );
    await withTimeout(client.call("events.subscribe", { topics }), "subscribing", sleep);
    return { client, hello };
  } catch (e) {
    client.close();
    if (e instanceof TimeoutError) throw new ConnectError("start", "Couldn't start Earful", e.message);
    if (e instanceof EarfulError && (e.is(ERROR.protocol_too_old) || e.is(ERROR.protocol_too_new))) {
      const kind = e.is(ERROR.protocol_too_old) ? ERROR.protocol_too_old : ERROR.protocol_too_new;
      throw new ConnectError(kind, protocolMessage(kind, e.data?.service_protocol), e.message);
    }
    throw new ConnectError("hello", "Couldn't start Earful", e?.message ?? String(e));
  }
}

/** What the person reads when the running Earful speaks another protocol (ADR 0010; updates: add-earful-updates). */
export function protocolMessage(kind, serviceProtocol) {
  const theirs = serviceProtocol ? ` (protocol ${serviceProtocol})` : "";
  return kind === ERROR.protocol_too_old
    ? `Earful${theirs} is too old · needs protocol ${NEEDED_PROTOCOL}`
    : `Earful${theirs} is newer than herdr-voice · update the mod`;
}

/**
 * Whether this window runs in a journey sandbox: the journey fixture sets HERDR_JOURNEY_SANDBOX=1 for it (ADR
 * 0018). Journey mode needs this as well as the layout's `journey` prop, so neither alone changes the mod.
 */
export async function journeySandbox(exec) {
  try {
    const r = await exec("sh", ["-c", 'printf %s "${HERDR_JOURNEY_SANDBOX:-}"'], { timeout: 5_000 });
    return r.code === 0 && r.stdout === "1";
  } catch {
    return false;
  }
}
