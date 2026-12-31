// Finding and reaching Earful (add-voice-dictation design 9, ADR 0016). Only Earful's public interface: the CLI
// (`earful version --json`, `earful service connect --json`) and the protocol over the local WebSocket.
//
// The herdr functions come in as arguments (`exec`, `connect`), so this file runs in Node for its tests.
import { ERROR, TOPIC } from "./known.js";
import { CONNECTION_CLOSED, EarfulError, QUEUE_FULL, RpcClient } from "./rpc.js";

/**
 * The protocol the mod needs: the oldest version that has everything it uses (ADR 0010). It asks for this in
 * `hello` and accepts any Earful of this major and at least this minor. Not `PROTOCOL_VERSION` from `protocol.js`,
 * which is the schema the tables were generated from and may be newer than the Earful the lock pins.
 */
export const NEEDED_PROTOCOL = "1.0.0";

/** Who the mod says it is in `hello`; Earful shows it to other clients as the owner of a dictation. */
export const CLIENT_NAME = "herdr-voice";
/** `version` in mod.json; a test keeps the two equal (a mod cannot read its own mod.json cheaply). */
export const MOD_VERSION = "0.1.8";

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

/**
 * The popup's first calls on a new connection: the state, the last result, the settings, the microphones and the
 * models (the last two read as empty when they fail). A service that took the connection but does not answer
 * rejects with a TimeoutError after TIMEOUT_MS, so the popup never stays at "Loading…".
 */
export async function loadSettings(client, sleep, ms = TIMEOUT_MS) {
  const [state, result, config, devices, models] = await withTimeout(
    Promise.all([
      client.call("dictation.status", {}),
      client.call("result.last", {}),
      client.call("config.get", {}),
      client.call("devices.list", {}).catch(() => []),
      client.call("models.list", {}).catch(() => []),
    ]),
    "loading the settings",
    sleep,
    ms,
  );
  return { state, result, config, devices: devices ?? [], models: models ?? [] };
}

/**
 * How long a connection must have worked before its drop is followed by connecting again on its own. One that
 * drops sooner (an Earful that answers `hello` and then dies) is left to the person's Retry, so a broken Earful is
 * not started again and again (review of #51).
 */
export const RECONNECT_AFTER_MS = 5_000;

/** Whether a connection made at `connectedAt` (ms) that dropped at `now` is made again on its own. */
export function reconnectAfterDrop(connectedAt, now) {
  return typeof connectedAt === "number" && now - connectedAt >= RECONNECT_AFTER_MS;
}

/**
 * Whether the service runs, after a drop (#47): `running`, `stopped`, or `unknown`. `earful status --json` connects to
 * a running service and starts nothing; when it finds none, the service has stopped. A status that takes too long (a
 * starved machine), fails, or says something unreadable proves nothing: `unknown`, never `stopped`.
 */
export async function serviceState(exec, bin) {
  if (!bin) return "unknown";
  try {
    const r = await exec(bin, ["status", "--json"], { timeout: 10_000 });
    if (r.code !== 0) return "unknown";
    const running = JSON.parse(r.stdout)?.running;
    return running === true ? "running" : running === false ? "stopped" : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * When to connect again after drops (#47 review): the wait doubles with each drop in the last minute, from 250 ms up
 * to 5 s, so drops never become a reconnect storm. A connection that dropped before it worked (answered its first
 * calls) counts towards giving up: after five in a row it stops (null), and the person's Retry (`reset`) starts over.
 * herdr-app dropping a slow reader lets each connection work first, so that alone never stops it.
 */
export class Reconnects {
  constructor({ first = 250, cap = 5_000, window = 60_000, giveUp = 5 } = {}) {
    Object.assign(this, { first, cap, window, giveUp });
    this.reset();
  }

  /** A connection dropped at `now` (ms); `worked`: it had answered its first calls. The ms to wait, or null to stop. */
  dropped(now, { worked }) {
    this.drops = this.drops.filter((t) => now - t < this.window);
    this.drops.push(now);
    this.failedInARow = worked ? 0 : this.failedInARow + 1;
    if (this.failedInARow >= this.giveUp) return null;
    return Math.min(this.first * 2 ** (this.drops.length - 1), this.cap);
  }

  reset() {
    this.drops = [];
    this.failedInARow = 0;
  }
}

/** How often an action runs at most when its connection keeps closing under it (withReconnect). */
export const ACTION_TRIES = 3;

/**
 * Runs `action(client)` on the connection `getClient()` gives (connecting when there is none). When the connection
 * closed under it, it runs again on a new one, up to ACTION_TRIES in all: on a busy machine herdr-app can drop the
 * new connection too (#47). Any other error, or a close on the last try, rejects. `repeatable` false (Insert again,
 * which would paste twice): again only while the request was never sent (rpc.js `unsent`), as one sent may have run
 * before the close. A connection that closed is closed for good before the next try. Null when no connection could
 * be had (the action did not run).
 */
export async function withReconnect(getClient, action, { repeatable = true, sleep = async () => {} } = {}) {
  let client = await getClient();
  if (!client) return null;
  for (let tries = 1; ; tries++) {
    try {
      return await action(client);
    } catch (e) {
      // herdr-app's command queue was full: nothing was sent and the connection is fine; a moment later, again on it.
      if (e?.code === QUEUE_FULL && tries < ACTION_TRIES) {
        await sleep(50 * tries);
        continue;
      }
      if (e?.code !== CONNECTION_CLOSED || (!repeatable && e.unsent !== true) || tries >= ACTION_TRIES) throw e;
      // herdr-app can refuse the write before the connection's reader has seen it close: closed here, it is let go
      // (and its close handlers run), so `getClient` connects again instead of handing back the dead one.
      client.close?.();
      client = await getClient();
      if (!client) throw e;
    }
  }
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

/**
 * The settings a later protocol minor added, with that minor. The mod needs only `NEEDED_PROTOCOL`, so it still
 * works with an older Earful that is still running; it shows and sends such a setting only to an Earful whose
 * `hello` protocol has it (`serviceHas`). `protocol-needs-check` accepts a field above `NEEDED_PROTOCOL` only
 * when it is listed here.
 */
export const FIELDS_SINCE = { clipboard_clear_s: "1.2", backend: "1.3" };

/** Whether an Earful that reported `protocol` in `hello` has the setting `field` (FIELDS_SINCE). */
export function serviceHas(protocol, field) {
  const since = FIELDS_SINCE[field];
  return !!since && protocolFit(protocol, since) === "ok";
}

/**
 * Restarts Earful so a setting it reads only at start applies (`backend`, add-backend-setting design 4). `step`
 * shows "restarting" while `stop` (`earful service stop`) runs. A stop a dictation holds up, or one that failed,
 * leaves the change "pending" for the next start. Once stopped, the step ends before `reconnect` runs, which
 * connects again as after any drop and shows its own error state when Earful does not come back (review of #132).
 * Resolves what the stop said: `stopped`, `stopping` or `failed`.
 */
export async function restartService({ stop, reconnect, step }) {
  step("restarting");
  let stopped;
  try {
    stopped = await stop();
  } catch {
    stopped = "failed";
  }
  if (stopped !== "stopped") {
    step("pending");
    return stopped;
  }
  step(null);
  try {
    await reconnect();
  } catch (e) {
    console.error(`herdr-voice: couldn't connect after the restart: ${e?.message ?? e}`);
  }
  return stopped;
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

/**
 * An XDG base folder: `$<name>` when it is an absolute path, else `$HOME/<fallback>`; null when neither is. The
 * XDG spec says to ignore a relative value, and Earful does (its paths.rs), so the mod finds the same folders.
 * Read through `sh`, since a mod cannot read its environment; `sh` gets no value from the mod.
 */
async function xdgHome(exec, name, fallback) {
  const script = `case "\${${name}:-}" in /*) printf %s "$${name}" ;; *) case "\${HOME:-}" in /*) printf %s "$HOME/${fallback}" ;; esac ;; esac`;
  try {
    const r = await exec("sh", ["-c", script], { timeout: 5_000 });
    return r.code === 0 && r.stdout.startsWith("/") ? r.stdout : null;
  } catch {
    return null;
  }
}

/** `$XDG_DATA_HOME`, or `~/.local/share` (`xdgHome`). */
export function dataHome(exec) {
  return xdgHome(exec, "XDG_DATA_HOME", ".local/share");
}

/** `$XDG_CONFIG_HOME`, or `~/.config` (`xdgHome`). */
export function configHome(exec) {
  return xdgHome(exec, "XDG_CONFIG_HOME", ".config");
}

/** `$XDG_STATE_HOME`, or `~/.local/state` (`xdgHome`): Earful's log is in its `earful/` (add-service-log). */
export function stateHome(exec) {
  return xdgHome(exec, "XDG_STATE_HOME", ".local/state");
}

/** Where the mod's own install puts Earful: `$XDG_DATA_HOME/earful/bin/current/earful` (design 10). */
async function dataCopy(exec) {
  const home = await dataHome(exec);
  return home ? `${home}/earful/bin/current/earful` : null;
}

/**
 * A version in the semver grammar (the lock's and `earful version`'s): numbers without leading zeros and dot-separated
 * pre-release identifiers, none empty, a numeric one without leading zeros; build metadata is ignored. Else null.
 */
function parseSemver(text) {
  const num = "(0|[1-9]\\d*)";
  const id = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
  const m = new RegExp(`^${num}\\.${num}\\.${num}(?:-(${id}(?:\\.${id})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`).exec(String(text ?? "").trim());
  return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split(".") : [] } : null;
}

/**
 * Compares two versions in semver order: -1, 0 or 1, or null when either cannot be read. A pre-release comes
 * before its release (0.1.0-rc.1 < 0.1.0-rc.2 < 0.1.0); numeric identifiers compare as numbers (rc.2 < rc.10).
 */
export function compareVersions(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] < y.core[i] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/**
 * Finds the Earful to use: the one on PATH when its protocol fits, else the copy in Earful's data folder when
 * that one fits. Resolves `{ok: true, bin, version, protocol}`, or `{ok: false, need, found?}` where `need` is
 * `install` (none found) or `update` (only copies that are too old or too new; `found` says what was found).
 *
 * `pinned`: the version in the mod's lock file. The copy in Earful's data folder, when older than that, is still
 * used (its protocol fits, so dictation keeps working), marked `outdated: {pinned}`: setup and the settings offer
 * the update (review of #57 and #58). One on PATH is the person's: used whatever its version, never marked. A data
 * copy newer than the lock (an older mod put back) is used as it is (design 10).
 */
export async function resolveEarful(exec, { pinned = null } = {}) {
  const found = [];
  const candidates = ["earful"];
  const data = await dataCopy(exec);
  if (data) candidates.push(data);
  for (const bin of candidates) {
    const v = await version(exec, bin);
    if (!v) continue;
    const fit = protocolFit(v.protocol);
    if (fit !== "ok") {
      found.push({ bin, ...v, fit });
      continue;
    }
    const outdated = bin === data && pinned && compareVersions(v.version, pinned) === -1;
    return { ok: true, bin, version: v.version, protocol: v.protocol, ...(outdated ? { outdated: { pinned } } : {}) };
  }
  return found.length ? { ok: false, need: "update", found: found[0] } : { ok: false, need: "install" };
}

/** What the mic and the popup say when `resolveEarful` found no Earful to use; setup says more. */
export function setupMessage(found) {
  if (found?.need !== "update") return "Earful, the dictation service, is not installed";
  const f = found.found ?? {};
  return protocolMessage(f.fit === "too_new" ? ERROR.protocol_too_new : ERROR.protocol_too_old, f.protocol);
}

/**
 * What follows "Couldn't reach Earful: " for a failed connection: "it didn't start", a protocol mismatch in its own
 * plain words, or nothing; the raw error is for the log, never the popup (review of #60).
 */
export function unreachableDetail(e) {
  if (!(e instanceof ConnectError)) return "";
  if (e.kind === "start") return "it didn't start";
  return e.kind === ERROR.protocol_too_old || e.kind === ERROR.protocol_too_new ? e.message : "";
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
export async function connectEarful({ exec, connect, bin, spawn, sleep, topics = TOPICS, onHello = () => {} }) {
  let info;
  try {
    const r = await exec(bin, ["service", "connect", "--json"], { timeout: 15_000 });
    if (r.code !== 0) throw new Error(cliError(r));
    info = JSON.parse(r.stdout);
    if (typeof info?.url !== "string" || typeof info?.token !== "string") throw new Error("no url and token");
    // The token goes only to Earful's own loopback address.
    if (!isLoopbackUrl(info.url)) throw new Error(`not a loopback WebSocket: ${info.url}`);
  } catch (e) {
    throw new ConnectError("start", "Couldn't start Earful", e?.message ?? String(e));
  }
  // A service that closes the connection before answering `hello` is busy, or another program's connections pushed
  // this one out of its pending places (harden-dependency-use design 5): connect again, a few times. The same goes
  // for a WebSocket handshake it dropped (#71 review), but not for one that did not open within the mod's timeout.
  for (let attempt = 1; ; attempt++) {
    try {
      return await openAndHello(info, { connect, spawn, sleep, topics, onHello: (ms) => onHello(ms, attempt) });
    } catch (e) {
      if (!(e instanceof HelloClosed) || attempt >= HELLO_ATTEMPTS) throw e instanceof HelloClosed ? e.failure : e;
      await sleep(HELLO_RETRY_MS);
    }
  }
}

/**
 * Logs how long `hello` took on the open socket, in the journey sandbox only: the stress paths measure it under load
 * (#47, #71 review). Elsewhere a connection leaves no line.
 */
export function helloTime(journey, ms, attempt) {
  if (journey) console.error(`herdr-voice: hello answered in ${ms} ms (attempt ${attempt})`);
}

/** How often `connectEarful` opens the WebSocket and says `hello` before it gives up, and the wait in between. */
export const HELLO_ATTEMPTS = 3;
const HELLO_RETRY_MS = 200;

/** The connection closed before `hello` was answered: worth another try; `failure` is what to report if not. */
class HelloClosed extends Error {
  constructor(failure) {
    super(failure.message);
    this.failure = failure;
  }
}

/**
 * One attempt of `connectEarful`: the WebSocket, `hello` and the subscription. `onHello(ms)` hears how long `hello`
 * took to be answered on the open socket (the stress journey logs it, #47).
 */
async function openAndHello(info, { connect, spawn, sleep, topics, onHello }) {
  let socket;
  try {
    socket = await withTimeout(connect(info.url), "connecting", sleep);
  } catch (e) {
    const failure = new ConnectError("start", "Couldn't start Earful", e?.message ?? String(e));
    throw e instanceof TimeoutError ? failure : new HelloClosed(failure);
  }
  const client = new RpcClient(socket);
  spawn(client);
  let hello;
  const opened = Date.now();
  try {
    hello = await withTimeout(
      client.call("hello", { token: info.token, client: { name: CLIENT_NAME, version: MOD_VERSION }, protocol: NEEDED_PROTOCOL }),
      "hello",
      sleep,
    );
  } catch (e) {
    client.close();
    if (e instanceof TimeoutError) throw new ConnectError("start", "Couldn't start Earful", e.message);
    if (e instanceof EarfulError && (e.is(ERROR.protocol_too_old) || e.is(ERROR.protocol_too_new))) {
      const kind = e.is(ERROR.protocol_too_old) ? ERROR.protocol_too_old : ERROR.protocol_too_new;
      throw new ConnectError(kind, protocolMessage(kind, e.data?.service_protocol), e.message);
    }
    const failure = new ConnectError("hello", "Couldn't start Earful", e?.message ?? String(e));
    throw e?.code === CONNECTION_CLOSED ? new HelloClosed(failure) : failure;
  }
  onHello(Date.now() - opened);
  try {
    await withTimeout(client.call("events.subscribe", { topics }), "subscribing", sleep);
    return { client, hello };
  } catch (e) {
    client.close();
    if (e instanceof TimeoutError) throw new ConnectError("start", "Couldn't start Earful", e.message);
    throw new ConnectError("hello", "Couldn't start Earful", e?.message ?? String(e));
  }
}

/** Why an Earful command failed: the message of its `--json` error, else its error output, else its exit code. */
function cliError(r) {
  try {
    const message = JSON.parse(r.stdout)?.error?.message;
    if (typeof message === "string" && message) return message;
  } catch {
    // Not Earful's JSON (a crash, or not Earful at all).
  }
  return (r.stderr || r.stdout).trim() || `exit ${r.code}`;
}

/**
 * What setup says when connecting failed: "Couldn't start Earful" and why, once. A ConnectError's message is
 * already "Couldn't start Earful" and its detail is why (Earful's own message, such as that it did not start in
 * time); a protocol mismatch says itself what is wrong.
 */
export function connectFailure(e) {
  if (e instanceof ConnectError) {
    if (e.kind !== "start" && e.kind !== "hello") return `Couldn't start Earful: ${e.message}`;
    return e.detail ? `${e.message}: ${e.detail}` : e.message;
  }
  return `Couldn't start Earful: ${e?.message ?? e}`;
}

/** What the person reads when the running Earful speaks another protocol (ADR 0010; updates: add-earful-updates). */
export function protocolMessage(kind, serviceProtocol) {
  const theirs = serviceProtocol ? ` (protocol ${serviceProtocol})` : "";
  return kind === ERROR.protocol_too_old
    ? `Earful${theirs} is too old · needs protocol ${NEEDED_PROTOCOL}`
    : `Earful${theirs} is newer than herdr-voice · update the mod`;
}
