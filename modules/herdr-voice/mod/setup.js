// First-run setup, shown in the popup (spec "Earful setup", "One-click Earful install", "Mod places the mic on
// request", "Keyboard toggle", "Guided first dictation"; design 10, 11 and 15). Five steps, each done or waiting
// for one click, in order: the dictation service (Earful), a speech model, the toggle key, the mic in the layout,
// and a practice dictation. Only the first step not done is active.
//
// The practice is made with the real mic and key: "Try it" closes the setup dialog and opens setup again as a small
// window by the mic (`window: true`), which does not dim herdr. The mic runs the practice dictation (main.js) and
// names it in shared `herdr-voice.practice-session`; setup follows it on its own connection and shows what it heard.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { WebSocket } from "websocket";
import { appHome, checking, exec, keys, layout, layouts, openOverlay, readTextFile, run, setShared, shared, writeTextFile } from "herdr";
import { Reconnects, connectEarful, connectFailure, dataHome, reconnectAfterDrop, resolveEarful, serviceState, withReconnect } from "./lib/earful.js";
import { EarfulUpdate, InstallError, earfulStep, lockPath, parseLock } from "./lib/install.js";
import { inUse, keyErrorText, keyLabel, keyPicks, keyStatus, writeToggleKey } from "./lib/keys.js";
import { EVENT, NEED, NOTE, OUTCOME, TOPIC } from "./lib/known.js";
import { PRACTICE_KEY, PRACTICE_MS, PRACTICE_SESSION_KEY } from "./lib/leader.js";
import { BUILT_IN, NOTICE, copyTitle, micIn, placeMic } from "./lib/placement.js";
import { readManifest, recordCopy, recordEarful, recordFloat, recordKey } from "./lib/manifest.js";
import { UNINSTALLING_KEY, dropOptions, uninstalling } from "./lib/uninstall.js";
import { deviceRows } from "./lib/devicetest.js";
import { LEVELS_MS, Redraw } from "./lib/redraw.js";
import { CONNECTION_CLOSED } from "./lib/rpc.js";
import { megabytes, modelLabel } from "./lib/settings.js";
import { FlatWatch, SENTENCE, acceptDevices, coach, doneLine, downloadFailure, endPractice, heardLine, largerModel, mayTestDevices, nextHold, pickUp, practiceArmed, releaseHold, sessionToEnd, backLine } from "./lib/practice.js";

const ICON = (name) => `mods/herdr-voice/icons/${name}.svg`;
/** Set once setup has ended (practice done or skipped), so the popup then opens at the last result. */
export const SETUP_DONE_KEY = "herdr-voice.setup-done";

/**
 * herdr's layouts as lib/placement.js uses them (placeMic, keepSlot, leaveOut): the commands, the layout files read
 * and written (only if unchanged since read), settings.json's text and the clearing of a copy's stale options
 * there, and the manifest (lib/manifest.js) the copies and floats are recorded in (add-uninstall design 1 and 2).
 */
export function placementIO(sleep) {
  const home = appHome();
  const path = (name) => `${home}/layouts/${name}.json`;
  const settingsPath = `${home}/settings.json`;
  const store = { shared, setShared };
  return {
    run,
    layout,
    layouts,
    shared,
    setShared,
    sleep,
    read: async (name) => {
      try {
        const text = await readTextFile(path(name));
        return text == null ? null : { text, tree: JSON.parse(text) };
      } catch {
        return null;
      }
    },
    write: (name, tree, expected) => writeTextFile(path(name), `${JSON.stringify(tree, null, 2)}\n`, expected),
    settingsText: () => readTextFile(settingsPath).catch(() => null),
    manifest: () => readManifest(shared),
    dropOptions: (name) => dropOptions({ readTextFile, writeTextFile }, settingsPath, name),
    record: (c) => (c.copy ? recordCopy(store, c.copy, c.base) : recordFloat(store, c.float)),
    openListener: (name) => openListener(false, name),
  };
}

/** Puts the toggle on `key` in keys.json and records it in the manifest, with whether keys.json had a `global`. */
export async function bindToggle(key) {
  const file = `${appHome()}/keys.json`;
  let hadGlobal = true;
  try {
    const text = await readTextFile(file);
    hadGlobal = Boolean(text && text.trim() && JSON.parse(text)?.global);
  } catch {
    // writeToggleKey says what is wrong with the file.
  }
  await writeToggleKey({ appHome, readTextFile, writeTextFile }, key);
  recordKey({ shared, setShared }, key, { createdGlobal: !hadGlobal });
}

/**
 * Opens the mod's kept, empty window that answers its commands where no mic runs (main.js Listener): until setup has
 * ended, or, with `layout`, in that layout said "Not here" to. The key is per layout, as opening a key again replaces
 * the window open under it; herdr opens a kept window again when its layout shows again.
 */
export function openListener(journey = false, layout = null) {
  const key = layout ? `herdr-voice-listener-${layout}` : "herdr-voice-listener";
  openOverlay({ mod: "herdr-voice", kind: "window", frame: "none", key, keep: true, props: { view: "listener", journey, ...(layout ? { layout } : {}) } });
}

/** The mod installed Earful into its data folder: recorded, so uninstall stops it (add-uninstall design 3). */
export function recordInstall() {
  recordEarful({ shared, setShared });
}
/** The model setup suggests: small, multilingual, good enough on a laptop CPU (design 6). */
const SUGGESTED_MODEL = "base";


/** A device's live level in the microphone list: eight 3 px bars, 2 px in silence, 14 px at full. */
export function levelBars(levels, color) {
  return h_flex()
    .h(16)
    .gap(2)
    .items_center()
    .flex_none()
    .children(
      levels.map((level, i) =>
        div()
          .id(`hv-device-bar-${i}`)
          .w(3)
          .h(Math.round(2 + 12 * Math.max(0, Math.min(1, Number(level) || 0))))
          .rounded(1)
          .bg(color),
      ),
    );
}

/** A setup view's id in the hold on the toggle key. */
export function newHoldId() {
  return `s-${Math.random().toString(36).slice(2, 10)}`;
}

export class SetupFlow {
  /**
   * `owner`: the popup, which `tryIt(cx)` (setup steps aside for the practice), `backToSetup(cx)`, `closeSelf()` and
   * `journey`. `window`: this is setup's window by the mic, showing only the practice. `holdId`: this view's id in the
   * hold on the toggle key; the view that opened this one passes it, having taken the hold for it already.
   */
  constructor(owner, { window = false, holdId = null, rerun = false } = {}) {
    this.owner = owner;
    this.window = window;
    /**
     * Opened from "Voice: setup" after setup had ended: it shows the steps as "Run setup again" does, but setup counts
     * as ended until the person runs a step (proceed), so Esc changes nothing (review of #159).
     */
    this.rerun = rerun;
    // An uninstall that never ended (herdr quit mid-run) leaves a lease nobody renews: setup clears it, so a
    // reinstall is never left off (lib/uninstall.js).
    if (!checking() && shared(UNINSTALLING_KEY) != null && !uninstalling(shared)) setShared(UNINSTALLING_KEY, null);
    this.holdId = holdId ?? newHoldId();
    this.levelsRedraw = new Redraw(LEVELS_MS);
    /** When to connect again after a drop (#47), and the connection that last read the models (it had worked). */
    this.reconnects = new Reconnects();
    this.loadedClient = null;
    /** Texts of results by session id, so a practice picked up late still finds its transcript. */
    this.results = new Map();
    /** The last `event.state`, so a practice session named after its events is still picked up (render). */
    this.lastState = null;
    this.found = null;
    /** The version the service setup is connected to reported in `hello`. */
    this.service = null;
    this.lock = null;
    this.lockError = null;
    this.installing = null;
    /** Installing or updating Earful (lib/install.js): its step, why it failed, and how the old service stopped. */
    this.update = new EarfulUpdate();
    this.error = null;
    this.client = null;
    this.models = null;
    this.needs = [];
    this.pick = null;
    /** The key the key step's arrows are on (lib/keys.js, keyPicks). */
    this.keyPick = null;
    this.progress = null;
    /** The connection the download in `progress` was asked for on: a new one asks again (refreshModels). */
    this.progressSentOn = null;
    /** The last model download that failed: `{id, detail}` (setup then offers Retry). */
    this.failed = null;
    // `test`: the latest `event.devices` of the device test "We can't hear you" runs; `highlight`: the device the
    // arrow keys are on; `offer`: the larger model offered when the text looks wrong; `lead`: a line before the
    // coaching after a new microphone or model.
    // `levels`: the practice's latest levels, which setup draws itself when no mic is on screen.
    this.practice = { phase: "idle", transcript: null, flat: false, devices: [], id: null, state: null, watch: null, test: null, testEnded: false, highlight: -1, offer: null, lead: null, levels: [] };
    this.loaded = false;
    /** Setup's view has closed: its connection is not made again. */
    this.closed = false;
  }

  /** Looks at what is there: Earful, the lock file, and (with Earful) the models. */
  async load(cx) {
    try {
      const text = await readTextFile(lockPath(appHome()));
      this.lock = text === null ? null : parseLock(text);
    } catch (e) {
      this.lock = null;
      this.lockError = e instanceof InstallError ? e.message : String(e);
    }
    // The lock's version first: the copy in Earful's data folder older than it is offered an update (review of #57).
    this.found = await resolveEarful(exec, { pinned: this.lock?.version });
    if (this.found.ok) await this.connect(cx);
    this.loaded = true;
  }

  /** Connects to Earful, starting it; one at a time, so two callers never open two connections (review of #58). */
  connect(cx) {
    if (this.client && !this.client.closed) return Promise.resolve();
    this.connecting ??= this.connectOnce(cx).finally(() => (this.connecting = null));
    return this.connecting;
  }

  async connectOnce(cx) {
    try {
      const { client, hello } = await connectEarful({
        exec,
        connect: (url) => WebSocket.connect(url),
        bin: this.found.bin,
        sleep: (ms) => cx.sleep(ms),
        topics: [TOPIC.state, TOPIC.level, TOPIC.result, TOPIC.models, TOPIC.devices],
        spawn: (client) =>
          cx.spawn(async (cx) => {
            client.on(EVENT["event.state"], (state) => this.onState(state, cx));
            client.on(EVENT["event.level"], (level) => this.onLevel(level, cx));
            client.on(EVENT["event.result"], (result) => {
              // The result can come before or after the state that ends the dictation.
              if (result?.id) this.results.set(result.id, result.text);
              if (result?.id && (result.id === this.practice.id || result.id === this.practice.lastId)) this.practice.transcript = result.text;
              cx.notify();
            });
            client.on(EVENT["event.models"], (progress) => this.onModels(progress, cx));
            client.on(EVENT["event.devices"], (levels) => this.onDevices(levels, cx));
            await client.run();
            if (this.client === client) {
              this.client = null;
              // Earful went away: its models are unknown until setup starts it again (review of #46, new 2).
              this.models = null;
              cx.notify();
              // It stopped by itself (idle) or was stopped: setup connects again, which starts it again; only if
              // that fails does it show "Start the dictation service" (review of #46). After an update whose old
              // service still served a dictation, its exit is expected: connect to the new one however soon it came
              // (review of #58). Otherwise as the popup does (afterDrop).
              const handover = this.handover;
              this.handover = false;
              const p = this.practice;
              const testing = Boolean(p.testId && !p.testEnded);
              const worked = this.loadedClient === client;
              if (!this.closed && (await this.afterDrop(cx, { handover, worked }))) {
                await this.connect(cx);
                // The microphones' live levels ended with the old connection: they start again on the new one.
                if (testing && this.client) await this.testDevices(cx);
              }
            }
            cx.notify();
          }),
      });
      this.client = client;
      this.service = typeof hello?.service_version === "string" ? hello.service_version : null;
      this.connectedAt = Date.now();
      await this.refreshModels();
      this.loadedClient = client;
    } catch (e) {
      this.error = connectFailure(e);
    }
  }

  /**
   * After a drop (#47), whether to connect again now, as the popup decides (popup.js afterDrop): after a wait that
   * grows with each drop; not when the connections keep closing before they work, nor when one that dropped soon
   * after it was made came from a service that stopped. Then "Start Earful" shows, and starts over.
   */
  async afterDrop(cx, { handover, worked }) {
    if (handover) return true;
    const now = Date.now();
    const wait = this.reconnects.dropped(now, { worked });
    if (wait === null) return false;
    if (!reconnectAfterDrop(this.connectedAt, now) && (await serviceState(exec, this.found?.bin)) === "stopped") return false;
    await cx.sleep(wait);
    // A button may have connected meanwhile (ensureClient).
    return !this.closed && !this.client;
  }

  /** The connection, connecting again when there is none (a click during a reconnect waits for it, #47 review). */
  async ensureClient(cx) {
    if ((!this.client || this.client.closed) && this.found?.ok && !this.closed) await this.connect(cx);
    return this.client && !this.client.closed ? this.client : null;
  }

  /** Asks for download `id` again on a new connection (refreshModels); a refusal ends it as a failure. */
  async askAgain(client, id) {
    this.progressSentOn = client;
    try {
      await client.call("models.install", { id });
    } catch (e) {
      if (e?.code === CONNECTION_CLOSED || this.progress?.id !== id) return;
      this.progress = null;
      this.failed = { id, detail: e?.message ?? null };
    }
  }

  async refreshModels() {
    const [list, state] = await Promise.all([this.client.call("models.list", {}), this.client.call("dictation.status", {})]);
    this.models = list ?? [];
    // A download whose connection dropped may have ended meanwhile: the list says it is installed (#47 review).
    if (this.progress && this.models.find((m) => m.id === this.progress.id)?.installed) this.progress = null;
    // One not installed, on a new connection: it may run on, or have failed unheard, which Earful keeps no record
    // of (#69 review). Asked again, Earful does nothing while it runs and starts an ended one again; either way its
    // progress, and a failure, come on this connection.
    else if (this.progress && this.progressSentOn && this.progressSentOn !== this.client) await this.askAgain(this.client, this.progress.id);
    this.needs = state?.needs ?? [];
    const selected = this.models.find((m) => m.selected && !m.companion);
    this.pick ??= selected?.id ?? (this.models.some((m) => m.id === SUGGESTED_MODEL) ? SUGGESTED_MODEL : this.models.find((m) => !m.companion)?.id);
  }

  // ---- steps -------------------------------------------------------------------------------------------------

  earfulDone() {
    return Boolean(this.found?.ok) && this.running();
  }

  /** Whether setup reached Earful: until it has looked (load), an Earful it found counts as running. */
  running() {
    return !this.loaded || this.models !== null;
  }

  /** "Start Earful": an Earful installed but not running, started again (connectEarful starts the service). */
  async startEarful(cx) {
    this.error = null;
    this.reconnects.reset();
    this.installing = "Starting…";
    cx.notify();
    await this.connect(cx);
    this.installing = null;
    cx.notify();
  }

  modelDone() {
    return this.earfulDone() && this.models !== null && !this.needs.includes(NEED.model);
  }

  keyStatus() {
    return keyStatus(keys());
  }

  keyDone() {
    return Boolean(this.keyStatus().bound);
  }

  micPlaced() {
    return micIn(layout());
  }

  practiceDone() {
    return this.practice.phase === "done" || this.practice.phase === "skipped" || (!this.rerun && shared(SETUP_DONE_KEY) === true);
  }

  /** The person runs a step: setup runs again from here, so it has not ended until Done or Skip (rerun). */
  proceed() {
    if (!this.rerun) return;
    this.rerun = false;
    setShared(SETUP_DONE_KEY, false);
  }

  /** The first step that is not done: `earful`, `model`, `key`, `mic`, `practice`, or `done`. */
  current() {
    if (!this.earfulDone()) return "earful";
    if (!this.modelDone()) return "model";
    if (!this.keyDone()) return "key";
    if (!this.micPlaced()) return "mic";
    if (!this.practiceDone()) return "practice";
    return "done";
  }

  /** The toggle key as people read it. */
  keyName() {
    const k = this.keyStatus();
    return k.bound ? keyLabel(k.bound) : "the toggle key";
  }

  // ---- actions -----------------------------------------------------------------------------------------------

  /**
   * "Install", "Update Earful" and Retry: installs the locked release (lib/install.js `EarfulUpdate`, busy at once so
   * a second press starts nothing). An Earful in use (out of date) keeps serving while it downloads; afterwards the
   * old service is asked to stop once idle, and setup connects again, to the new one when the old has gone. A failed
   * update leaves dictation on the old copy.
   */
  async install(cx) {
    if (!this.lock || this.update.busy) return;
    this.error = null;
    const ok = await this.update.run({ exec, lock: this.lock, dataHome: () => dataHome(exec), found: this.found, notify: () => cx.notify() });
    if (!ok && !this.found?.ok) this.error = this.update.failed;
    if (ok) {
      recordInstall();
      this.found = await resolveEarful(exec, { pinned: this.lock.version });
      // Let go of the old service's connection, so its close starts no second one (connect's own reconnect).
      const old = this.client;
      this.client = null;
      this.service = null;
      old?.close();
      if (this.found.ok) await this.connect(cx);
      // The old service still serves a dictation: when it exits, setup connects to the new one (above).
      this.handover = this.update.stop === "stopping" && this.service !== this.update.version;
    }
    cx.notify();
  }

  async installModel(cx, id = this.pick) {
    if (!id || !this.found?.ok) return;
    this.error = null;
    this.failed = null;
    this.progress = { id, state: "downloading", received: 0, total: this.models?.find((m) => m.id === id)?.size_bytes ?? 0 };
    try {
      // While setup connects again it waits for the connection; sent twice it could download twice, so again only
      // when it was never sent (#47 review).
      const sent = await withReconnect(() => this.ensureClient(cx), (c) => ((this.progressSentOn = c), c.call("models.install", { id })), { repeatable: false, sleep: (ms) => cx.sleep(ms) });
      if (sent === null) this.progress = null;
    } catch (e) {
      // Sent, then the connection dropped: Earful downloads on; the new connection's progress and models settle it.
      if (e?.code === CONNECTION_CLOSED) return cx.notify();
      this.failed = { id, detail: e?.message ?? String(e) };
      this.progress = null;
    }
    cx.notify();
  }

  onModels(p, cx) {
    if (!this.progress) return;
    if (p.id !== this.progress.id) return;
    this.progress = { id: p.id, state: p.state, received: p.received_bytes, total: p.total_bytes };
    if (p.state === "installed" || p.state === "failed" || p.state === "cancelled") {
      // A failed download offers Retry (design 21); a cancelled one the list again.
      if (p.state === "failed") {
        this.failed = { id: p.id, detail: p.detail ?? null };
        // The reason as Earful gave it (an HTTP status) goes to the log; the person gets plain advice.
        console.error(`herdr-voice: the download of ${p.id} failed: ${p.detail ?? "no detail"}`);
      }
      if (p.state === "cancelled" && this.failed?.id === p.id) this.failed = null;
      this.progress = null;
      const offered = this.practice.offer?.id === p.id && p.state === "installed";
      cx.spawn(async (cx) => {
        await this.refreshModels().catch(() => {});
        // The larger model is selected: the practice starts over with it.
        if (offered) Object.assign(this.practice, { phase: "idle", transcript: null, offer: null, lead: "Now try again with the larger model." });
        cx.notify();
      });
    }
    cx.notify();
  }

  async bindKey(key, cx) {
    try {
      await bindToggle(key);
    } catch (e) {
      this.error = keyErrorText(e);
    }
    cx.notify();
  }

  /** Puts the mic (or, with `hidden`, the key-only copy) into the shown layout, copying a built-in one first. */
  async place(cx, { hidden = false } = {}) {
    this.error = null;
    try {
      // "Skip, use the key" says once, after setup, where dictation shows (design 24).
      const notice = hidden ? NOTICE.skipped : null;
      await placeMic(placementIO((ms) => cx.sleep(ms)), { hidden, notice, journey: Boolean(this.owner.journey) });
    } catch (e) {
      this.error = `Couldn't change the layout: ${e?.message ?? e}`;
    }
    cx.notify();
  }

  // ---- practice ----------------------------------------------------------------------------------------------

  /**
   * Holds the toggle key while this setup view is open (design 21, "Leader"; lib/practice.js, nextHold), so the key
   * never types into the terminal under setup: armed while setup's window waits for the key or the mic, so the mic
   * practises; not armed otherwise, so the key does nothing. Called from render and on the popup's heartbeat.
   */
  holdKey() {
    const p = this.practice;
    const armed = this.window && this.loaded && this.current() === "practice" && practiceArmed(p, { window: true });
    const write = nextHold(shared(PRACTICE_KEY), { by: this.holdId, window: this.window, armed });
    if (write !== undefined) setShared(PRACTICE_KEY, write);
  }

  /** The popup's heartbeat: keeps the hold while setup is open, so a popup that is gone frees the key soon. */
  renewHold() {
    this.holdKey();
  }

  /** This view closes: it gives up the hold if it owns it (lib/practice.js, releaseHold). */
  releaseKey() {
    if (releaseHold(shared(PRACTICE_KEY), this.holdId) === null) setShared(PRACTICE_KEY, null);
  }

  /**
   * Follows the practice dictation the mic named in shared `herdr-voice.practice-session` (lib/practice.js, pickUp),
   * whether its id came before or after the session's own events.
   */
  adopt({ sessions = [], last = null, level = null } = {}) {
    const p = this.practice;
    const id = shared(PRACTICE_SESSION_KEY)?.id;
    if (!this.window) return false;
    const found = pickUp(p, id, { sessions, last, level });
    if (!found) return false;
    const listed = sessions.find((s) => s.id === id);
    Object.assign(p, { id, phase: "running", transcript: this.results.get(id) ?? null, state: listed?.state ?? (level ? "recording" : "starting"), watch: new FlatWatch(), lastId: null, levels: [] });
    this.error = null;
    return true;
  }

  /**
   * Stops what the practice left running: the mic's practice dictation (Esc, Skip, Done) and the shared name of it.
   * Setup cancels it, so the mic shows no "Discarded" (lib/control.js).
   */
  endPracticeSession() {
    const { id, clear } = sessionToEnd({ window: this.window, own: this.practice.id ?? null, shared: shared(PRACTICE_SESSION_KEY) });
    if (id && (this.lastState?.sessions ?? []).some((s) => s.id === id)) this.client?.call("dictation.cancel", { id }).catch(() => {});
    if (clear) setShared(PRACTICE_SESSION_KEY, null);
  }

  onState(state, cx) {
    const p = this.practice;
    if (state?.needs) this.needs = state.needs;
    else this.needs = [];
    this.lastState = state;
    this.adopt({ sessions: state?.sessions ?? [], last: state?.last_outcome ?? null });
    if (p.id) {
      const s = (state?.sessions ?? []).find((x) => x.id === p.id);
      if (s) p.state = s.state;
      else if (state?.last_outcome?.id === p.id) {
        const code = state.last_outcome.code;
        p.lastId = p.id;
        p.id = null;
        p.state = null;
        // The practice is over: nothing follows it any more.
        if (shared(PRACTICE_SESSION_KEY)?.id === p.lastId) setShared(PRACTICE_SESSION_KEY, null);
        if (p.transcript === null && this.results.has(p.lastId)) p.transcript = this.results.get(p.lastId);
        if (code === OUTCOME.returned) {
          p.phase = "heard";
          // Should the result event be lost, the kept result has the same text.
          if (p.transcript === null) {
            cx.spawn(async (cx) => {
              const last = await this.client?.call("result.last", {}).catch(() => null);
              if (p.transcript === null && last?.id === p.lastId) p.transcript = last.text;
              cx.notify();
            });
          }
        }
        else if (p.phase !== "skipped" && p.phase !== "done") {
          // A practice that ends after setup did (Skip) says nothing: "You're set" stands alone.
          p.phase = "idle";
          const lost = (state.last_outcome.notes ?? []).some((n) => n.code === NOTE.mic_lost);
          this.error =
            code === OUTCOME.no_speech ? (lost ? "Lost the microphone. Try again." : "Didn't hear anything. Try again.") : code === OUTCOME.error_no_mic ? "No microphone found" : code === OUTCOME.cancelled ? null : "The practice dictation failed. Try again.";
          // "We can't hear you": with the practice over, the microphones are free. A microphone picked meanwhile is
          // used now; otherwise each one is tested, unless setup ended meanwhile (Skip).
          if (p.pendingDevice) {
            const id = p.pendingDevice;
            p.pendingDevice = null;
            cx.spawn(async (cx) => this.useDevice(id, cx));
          } else if (mayTestDevices(p)) cx.spawn(async (cx) => this.testDevices(cx));
        }
      }
    }
    cx.notify();
  }

  onLevel(level, cx) {
    const p = this.practice;
    // A level of the mic's practice before its id reached setup: follow it from here.
    if (!p.id && level?.id) this.adopt({ level: level.id });
    if (!p.id || level?.id !== p.id || p.state !== "recording" || p.flat) return;
    // Drawn by setup itself only with the key alone; the mic draws them otherwise.
    p.levels = Array.isArray(level.levels) ? level.levels : [];
    if (this.micPlaced() === "hidden") cx.notify();
    if (p.watch?.level(level.levels)) {
      // Flat for 4 s: the practice stops, and once it has ended each microphone is tested (onState).
      Object.assign(p, { flat: true, test: null, testEnded: false, highlight: -1, lead: null });
      const id = p.id;
      cx.spawn(async (cx) => {
        p.devices = (await this.client.call("devices.list", {}).catch(() => [])) ?? [];
        await this.client?.call("dictation.cancel", { id }).catch(() => {});
        cx.notify();
      });
      cx.notify();
    }
  }

  /** Starts (or restarts) the live level of each microphone (`devices.monitor`); it ends by itself after 60 s. */
  async testDevices(cx) {
    const p = this.practice;
    if (!this.client || !mayTestDevices(p)) return;
    Object.assign(p, { testEnded: false, test: null, testId: null });
    try {
      const started = await this.client.call("devices.monitor", {});
      p.testId = started?.test_id ?? null;
      // Setup ended while the test started: close the microphones again at once.
      if (!mayTestDevices(p)) await this.client.call("devices.unmonitor", {}).catch(() => {});
    } catch {
      p.testEnded = true;
    }
    cx.notify();
  }

  onDevices(levels, cx) {
    // Redrawn at most 5 times a second, so herdr-app hands the mod its messages fast enough (#47).
    if (acceptDevices(this.practice, levels)) this.levelsRedraw.request((c = cx) => c.notify(), (ms, fn) => cx.timer.after(ms, fn));
  }

  /** Picks the microphone the person speaks into (`system` for the default); the practice starts over with it. */
  async useDevice(id, cx) {
    const p = this.practice;
    const row = deviceRows(p.devices, p.test).find((r) => r.id === id);
    // The cancelled practice has not ended yet (onLevel cancelled it): the pick is used once it has (onState),
    // as settings cannot change while a dictation is active.
    if (p.id) {
      p.pendingDevice = id;
      p.highlight = deviceRows(p.devices, p.test).findIndex((r) => r.id === id);
      cx.notify();
      return;
    }
    try {
      await this.client.call("devices.unmonitor", {}).catch(() => {});
      await this.client.call("config.set", { patch: { device: id } });
      Object.assign(p, { flat: false, phase: "idle", devices: [], test: null, testEnded: false, highlight: -1, lead: `Microphone: ${row?.label ?? id}.` });
    } catch (e) {
      // The test was stopped for the pick: offer to listen again rather than leave the bars frozen.
      p.testEnded = true;
      this.error = `Couldn't use ${row?.label ?? id}: ${e?.message ?? e}`;
    }
    cx.notify();
  }

  /** "The text looks wrong": offers the next model up (spec "Guided first dictation"). */
  offerLarger() {
    const selected = this.models?.find((m) => m.selected && !m.companion);
    const larger = largerModel(this.models, selected?.id);
    if (larger) this.practice.offer = { id: larger.id, size: larger.size_bytes, now: selected.id };
  }

  /** Cancels the download of the larger model the practice offered. */
  async cancelDownload(cx, id) {
    // Cancelling twice does no harm: after a drop it goes again on the new connection (#47 review).
    await withReconnect(() => this.ensureClient(cx), (c) => c.call("models.cancel", { id }), { sleep: (ms) => cx.sleep(ms) }).catch(() => {});
    cx.notify();
  }

  /** Done: setup has ended and closes. */
  done() {
    if (this.current() !== "done") this.finishSetup("done");
    this.owner.closeSelf();
  }

  finishSetup(how) {
    const testing = this.practice.flat;
    // Forget the microphone list first, so a practice that ends later never starts a device test (endPractice).
    endPractice(this.practice, how);
    // A failed practice's note would contradict "You're set" (gallery dry run).
    this.error = null;
    if (testing) this.client?.call("devices.unmonitor", {}).catch(() => {});
    this.endPracticeSession();
    setShared(SETUP_DONE_KEY, true);
  }

  close() {
    this.closed = true;
    this.endPracticeSession();
    this.releaseKey();
    this.client?.close();
  }

  // ---- what it shows -----------------------------------------------------------------------------------------

  /** The words setup shows, for journeys (`herdr-voice/popup`). */
  words() {
    const p = this.practice;
    const out = [`view:${this.window ? "window" : "dialog"}`, `step:${this.current()}`, `practice:${p.flat ? "flat" : (p.state ?? p.phase)}`, `session:${p.id ? (p.state ?? "starting") : "none"}`];
    if (this.pointsAtMic()) out.push("arrow:mic");
    if (this.showsBars()) out.push("bars");
    for (const row of this.shownRows()) {
      out.push(row.title);
      if (row.text) out.push(row.text);
      if (row.sentence) out.push(`“${row.sentence}”`);
      for (const b of row.buttons ?? []) out.push(b.label);
      for (const item of row.list ?? []) {
        out.push(item.label);
        if (item.detail) out.push(`${item.label}: ${item.detail}`);
        if (item.heard) out.push(`heard:${item.id}`);
      }
    }
    if (this.error) out.push(this.error, this.missing());
    if (this.current() === "done") out.push(this.doneLine(), "Done");
    return out.filter(Boolean);
  }

  /** What this system lacks, under the install check's error while that error shows (#254 review). */
  missing() {
    return this.error && this.error === this.update.failed ? this.update.missing : null;
  }

  /** The line under the steps once setup has ended. */
  doneLine() {
    return doneLine(this.keyName());
  }

  /**
   * The rows this view shows: every step in the dialog, the practice alone in the window. Should an earlier step need
   * doing again while the window is open (the mic removed, Earful or the model gone), the window says which and
   * offers "Back to setup" (review of #45).
   */
  shownRows() {
    const rows = this.rows();
    if (!this.window) return rows;
    const now = this.current();
    if (this.loaded && now !== "practice" && now !== "done") {
      const step = rows.find((r) => r.id === now);
      return [
        {
          id: "back",
          title: "Try it",
          state: "active",
          text: backLine(step?.title ?? now),
          buttons: [{ id: "hv-back", label: "Back to setup", primary: true, run: (cx) => this.owner.backToSetup(cx) }],
        },
      ];
    }
    return rows.filter((r) => r.id === "practice");
  }

  /** The window points down at the mic while it waits for it to be used. */
  pointsAtMic() {
    const p = this.practice;
    return this.window && this.micPlaced() === "shown" && this.current() === "practice" && (p.phase === "idle" || p.phase === "running") && !p.flat;
  }

  /** With the key alone, setup draws the practice's live level bars itself. */
  showsBars() {
    const p = this.practice;
    return this.window && this.micPlaced() === "hidden" && Boolean(p.id) && p.state === "recording" && !p.flat;
  }

  /** The steps as rows: `{id, title, state: "done" | "active" | "waiting", text?, buttons?, list?}`. */
  rows() {
    const now = this.current();
    const order = ["earful", "model", "key", "mic", "practice"];
    const state = (id) => (order.indexOf(id) < order.indexOf(now) || now === "done" ? "done" : id === now ? "active" : "waiting");
    const rows = [];

    // 1. Earful
    const e = earfulStep(this.found, this.lock, { running: this.running(), service: this.service, update: this.update });
    const busy = this.installing ?? this.update.step;
    rows.push({
      id: "earful",
      title: e.done ? e.text : (e.title ?? (e.action === "Update Earful" ? "Update Earful" : "Install the dictation service")),
      state: state("earful"),
      text: e.done ? (e.note ?? null) : busy ?? (this.lockError ?? e.text),
      buttons: e.done
        ? // Beside a done step, not its main action: Enter stays with the step that is active; U updates.
          e.action
          ? [{ id: "hv-update", label: e.action, key: "u", run: (cx) => this.install(cx) }]
          : []
        : e.action && !busy
          ? [{ id: "hv-install", label: e.action, primary: true, run: (cx) => (e.action === "Start Earful" ? this.startEarful(cx) : this.install(cx)) }]
          : [],
    });

    // 2. Model
    const selected = this.models?.find((m) => m.selected && !m.companion);
    const modelRow = { id: "model", title: state("model") === "done" ? `Speech model: ${selected?.id ?? "installed"}` : "Pick a speech model", state: state("model") };
    if (state("model") === "active" && this.models) {
      const p = this.progress;
      if (p) {
        modelRow.text = p.state === "verifying" ? `Verifying ${p.id}…` : `Downloading ${p.id} · ${p.total ? Math.floor((100 * p.received) / p.total) : 0}%`;
      } else {
        // The list stays up after a failed download too, so another model can be picked (spec "Earful setup").
        modelRow.list = this.models
          .filter((m) => !m.companion)
          .map((m) => ({ id: m.id, label: modelLabel(m, m.id === SUGGESTED_MODEL ? " · suggested" : ""), on: m.id === this.pick }));
        const companion = this.models.find((m) => m.companion && !m.installed);
        const f = this.failed;
        modelRow.text = f
          ? `Dictation unavailable: the speech model ${f.id} couldn't be downloaded. ${downloadFailure(f.detail).advice}`
          : companion
            ? `With it comes the voice activity model (${megabytes(companion.size_bytes)}).`
            : null;
        const retry = f && f.id === this.pick;
        modelRow.buttons = [
          { id: "hv-model-install", label: retry ? "Retry" : `Download ${this.pick ?? ""}`.trim(), primary: true, run: (cx) => this.installModel(cx) },
        ];
      }
    }
    rows.push(modelRow);

    // 3. Key
    const k = this.keyStatus();
    const keyRow = { id: "key", title: k.bound ? `Toggle key: ${keyLabel(k.bound)}` : "Choose the toggle key", state: state("key") };
    if (!k.bound && state("key") === "active") {
      // A picker of every free key, as the popup offers (owner feedback on rc.1); Ctrl+Space suggested.
      const picks = keyPicks(k, this.keyPick);
      keyRow.text = `${k.taken ? `${inUse(k.taken.keys)} ` : ""}Press it in a terminal to start and to finish. Click one, or use ↑/↓ and Enter.`;
      keyRow.list = picks.rows;
      keyRow.pickKey = true;
      keyRow.buttons = picks.pick ? [{ id: "hv-key", label: `Use ${keyLabel(picks.pick)}`, primary: true, run: (cx) => this.bindKey(picks.pick, cx) }] : [];
      if (!picks.pick) keyRow.text = "No free key to offer; bind herdr-voice.toggle in keys.json.";
    }
    rows.push(keyRow);

    // 4. Mic
    const placed = this.micPlaced();
    const name = shared("layout");
    const micRow = {
      id: "mic",
      title: placed === "shown" ? "The mic is at the bottom right" : placed === "hidden" ? "No mic: the key dictates" : "Add the mic",
      state: state("mic"),
    };
    if (!placed && state("mic") === "active") {
      const builtIn = BUILT_IN.includes(name);
      micRow.text = builtIn
        ? `Herdr's own layouts can't be changed, so herdr-voice makes your copy, “${copyTitle(name)}”, and switches to it.`
        : "It goes at the bottom right of the terminal area. Nothing else in your layout changes.";
      micRow.buttons = [
        { id: "hv-place", label: builtIn ? "Make my copy with the mic" : "Add the mic", primary: true, run: (cx) => this.place(cx) },
        { id: "hv-skip-mic", label: "Skip, use the key", run: (cx) => this.place(cx, { hidden: true }) },
      ];
    }
    rows.push(micRow);

    // 5. Practice
    const p = this.practice;
    const offer = p.phase === "heard" ? p.offer : null;
    const practiceRow = {
      id: "practice",
      title: offer ? "Try a larger model" : p.phase === "heard" || p.phase === "done" ? "That's it" : p.phase === "skipped" ? "Practice skipped" : "Try it",
      // A skipped practice gets no check mark: it was not done.
      state: p.phase === "skipped" ? "skipped" : state("practice"),
    };
    if (state("practice") === "active") {
      if (offer) {
        const pr = this.progress?.id === offer.id ? this.progress : null;
        const failed = this.failed?.id === offer.id ? downloadFailure(this.failed.detail) : null;
        if (pr) {
          practiceRow.text = `Downloading ${offer.id} · ${pr.total ? Math.floor((100 * pr.received) / pr.total) : 0}%`;
          practiceRow.buttons = [{ id: "hv-larger-cancel", label: "Cancel", key: "c", run: (cx) => this.cancelDownload(cx, offer.id) }];
        } else {
          practiceRow.text = failed
            ? `Couldn't download the larger model ${offer.id}. ${failed.cause === "refused" ? "The download server refused it." : "Check your connection."} Retry, or keep ${offer.now}.`
            : `A larger model, ${offer.id} (${megabytes(offer.size)}), understands speech better than ${offer.now} but is slower. Download it and try again?`;
          practiceRow.buttons = [
            { id: "hv-larger", label: failed ? "Retry" : `Download ${offer.id}`, primary: true, run: (cx) => this.installModel(cx, offer.id) },
            { id: "hv-keep", label: `Keep ${offer.now}`, key: "k", run: () => this.done() },
          ];
        }
      } else if (p.phase === "heard") {
        practiceRow.text = heardLine(p.transcript);
        const selected = this.models?.find((m) => m.selected && !m.companion);
        practiceRow.buttons = [{ id: "hv-done", label: "Done", primary: true, run: () => this.done() }];
        if (largerModel(this.models, selected?.id)) practiceRow.buttons.push({ id: "hv-wrong", label: "The text looks wrong", key: "w", run: () => this.offerLarger() });
      } else if (p.flat) {
        practiceRow.text = p.testEnded
          ? "We can't hear you. The test has stopped: listen again, then speak and watch which bars move."
          : "We can't hear you. Speak and watch which bars move, then pick that microphone: click it, or use ↑/↓ and Enter.";
        practiceRow.list = deviceRows(p.devices, p.test).map((r, i) => ({ ...r, on: i === p.highlight }));
        practiceRow.pickDevice = true;
        const picked = practiceRow.list[p.highlight];
        practiceRow.buttons = [
          ...(picked ? [{ id: "hv-use-mic", label: `Use ${picked.label}`, primary: true, run: (cx) => this.useDevice(picked.id, cx) }] : []),
          ...(p.testEnded ? [{ id: "hv-listen", label: "Listen again", primary: !picked, run: (cx) => this.testDevices(cx) }] : []),
          { id: "hv-skip", label: "Skip", run: () => this.finishSetup("skipped") },
        ];
      } else if (!this.window) {
        // In the dialog: the practice is made with the real mic and key, so setup steps aside for it.
        const mic = this.micPlaced() === "shown";
        practiceRow.text = mic
          ? "Dictate once with the real mic and key. Setup steps aside and shows you where the mic is."
          : `Dictate once with the real key, ${this.keyName()}. Setup steps aside while you do.`;
        practiceRow.buttons = [
          { id: "hv-try", label: "Try it", primary: true, run: (cx) => this.owner.tryIt(cx) },
          { id: "hv-skip", label: "Skip", run: () => this.finishSetup("skipped") },
        ];
      } else {
        practiceRow.text = `${p.lead && !p.id ? `${p.lead} ` : ""}${coach(p.state, this.keyName(), { mic: this.micPlaced() === "shown" })}`;
        if (p.state !== "transcribing" && p.state !== "delivering") practiceRow.sentence = SENTENCE;
        practiceRow.buttons = [{ id: "hv-skip", label: "Skip", run: () => this.finishSetup("skipped") }];
      }
    }
    rows.push(practiceRow);
    return rows;
  }

  /**
   * Keys in setup, so it works without a mouse: Enter runs the active step's main button, S its "Skip" button, and
   * the arrow keys move through a list. Returns true when it used the key.
   */
  key(key, cx) {
    if (this.current() === "done" && key === "enter") {
      this.owner.closeSelf();
      return true;
    }
    const run = (b) => {
      if (!b) return false;
      this.proceed();
      cx.spawn(async (cx) => {
        await b.run(cx);
        cx.notify();
      });
      return true;
    };
    // U: the update beside the done Earful step, whichever step is active.
    if (key === "u" && !this.window) {
      const update = this.rows().find((r) => r.id === "earful")?.buttons?.find((b) => b.key === "u");
      if (update) return run(update);
    }
    const row = this.shownRows().find((r) => r.state === "active");
    if (!row) return false;
    if (key === "enter") return run(row.buttons?.find((b) => b.primary));
    if (key === "s") return run(row.buttons?.find((b) => b.label.startsWith("Skip")));
    const keyed = row.buttons?.find((b) => b.key === key);
    if (keyed) return run(keyed);
    if ((key === "down" || key === "up") && row.list?.length) {
      const n = row.list.length;
      if (row.pickDevice) {
        // The arrows move through the microphones; Enter uses the one they are on.
        const i = this.practice.highlight;
        this.practice.highlight = i < 0 ? (key === "down" ? 0 : n - 1) : (i + (key === "down" ? 1 : n - 1)) % n;
      } else if (row.pickKey) {
        const i = row.list.findIndex((item) => item.on);
        this.keyPick = row.list[(Math.max(0, i) + (key === "down" ? 1 : n - 1)) % n].id;
      } else {
        const i = row.list.findIndex((item) => item.on);
        this.pick = row.list[(Math.max(0, i) + (key === "down" ? 1 : n - 1)) % n].id;
      }
      cx.notify();
      return true;
    }
    return false;
  }

  render(t, cx) {
    const now = this.current();
    this.holdKey();
    // The mic's practice id may have come after the session's events: pick the session up from the last state.
    if (cx && this.window && !this.practice.id && pickUp(this.practice, shared(PRACTICE_SESSION_KEY)?.id, { sessions: this.lastState?.sessions, last: this.lastState?.last_outcome })) {
      this.onState(this.lastState, cx);
    }
    const button = (b) =>
      h_flex()
        .id(b.id)
        .h(28)
        .px(10)
        .items_center()
        .rounded(7)
        .border_1()
        .border_color(b.primary ? t.solid : t.input)
        .bg(b.primary ? t.solid : t.raised)
        .text_color(b.primary ? t.solid_foreground : t.foreground)
        .text_size(12)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.opacity(0.88))
        .on_click((_e, cx) => {
          this.proceed();
          cx.spawn(async (cx) => {
            await b.run(cx);
            cx.notify();
          });
        })
        .child(b.label)
        .when(Boolean(b.primary), (el) => el.child(div().pl(8).text_size(10.5).opacity(0.7).child("Enter")))
        .when(!b.primary && Boolean(b.key), (el) => el.child(div().pl(8).text_size(10.5).opacity(0.7).child(b.key.toUpperCase())));
    const body = v_flex().gap(10);
    if (!this.loaded) return body.child(div().text_size(12.5).text_color(t.muted).child("Looking for Earful…"));
    for (const row of this.shownRows()) {
      const mark =
        row.state === "done"
          ? svg(ICON("check")).size(16).flex_none().text_color(t.done)
          : row.state === "skipped"
            ? div().size(16).flex_none().flex().items_center().justify_center().child(div().w(10).h(2).rounded(1).bg(t.dim))
            : div().size(16).flex_none().rounded_full().border_1().border_color(row.state === "active" ? t.accent : t.border);
      const col = v_flex().flex_1().min_w_0().gap(6).child(div().text_size(13).font_medium().text_color(row.state === "waiting" ? t.dim : t.foreground).child(row.title));
      if (row.text) col.child(div().text_size(12).text_color(t.muted).whitespace_normal().child(row.text));
      if (row.sentence) {
        col.child(div().p(8).rounded(7).bg(t.raised).text_size(13).text_color(t.foreground).whitespace_normal().child(`“${row.sentence}”`));
      }
      if (row.id === "practice" && this.showsBars()) {
        // The mic's own meter, as it would show it (main.js): eight bars, 3 px in silence, 16 px at full.
        const levels = this.practice.levels.length ? this.practice.levels : new Array(8).fill(0);
        col.child(
          h_flex()
            .h(20)
            .gap(4)
            .items_center()
            .children(levels.map((l, i) => div().id(`hv-practice-bar-${i}`).w(4).h(Math.round(3 + 13 * Math.max(0, Math.min(1, Number(l) || 0)))).rounded(2).bg(t.foreground))),
        );
      }
      if (row.list) {
        col.child(
          v_flex().gap(4).children(
            row.list.map((item, i) =>
              h_flex()
                .id(`hv-${row.id}-item-${i}`)
                .h(28)
                .px(8)
                .gap(8)
                .items_center()
                .rounded(7)
                .border_1()
                .border_color(item.on ? t.accent : t.input)
                .cursor_pointer()
                .on_click((_e, cx) => {
                  if (row.pickDevice) {
                    cx.spawn(async (cx) => {
                      await this.useDevice(item.id, cx);
                      cx.notify();
                    });
                  } else if (row.pickKey) {
                    this.keyPick = item.id;
                    cx.notify();
                  } else {
                    this.pick = item.id;
                    cx.notify();
                  }
                })
                .child(div().size(8).rounded_full().bg(item.on ? t.accent : t.border))
                .child(div().flex_1().text_size(12.5).child(item.label))
                .when(Boolean(item.detail), (el) => el.child(div().text_size(11).text_color(t.dim).child(item.detail)))
                .when(Array.isArray(item.levels), (el) => el.child(levelBars(item.levels, item.heard ? t.done : t.dim))),
            ),
          ),
        );
      }
      if (row.buttons?.length) col.child(h_flex().gap(6).flex_wrap().children(row.buttons.map(button)));
      // The window shows one step: no step marks.
      body.child(this.window ? col : h_flex().gap(10).items_start().child(mark).child(col));
    }
    if (this.error) body.child(div().text_size(12).text_color(t.blocked).whitespace_normal().child(this.error));
    if (this.missing()) body.child(div().text_size(11.5).text_color(t.dim).whitespace_normal().child(this.missing()));
    if (now === "done") {
      body.child(div().text_size(12.5).text_color(t.muted).whitespace_normal().child(this.doneLine()));
      // In the dialog Done is in the footer, beside Settings (popup.js).
      if (this.window) body.child(h_flex().child(button({ id: "hv-finish-setup", label: "Done", primary: true, run: () => this.done() })));
    }
    return body;
  }

  /** The window's footer while it points at the mic: an arrow down to it, at the window's bottom right corner. */
  renderArrow(t) {
    if (!this.pointsAtMic()) return null;
    return h_flex()
      .flex_1()
      .justify_end()
      .items_center()
      .gap(6)
      .text_size(11.5)
      .text_color(t.accent)
      .child("The mic")
      .child(svg(ICON("arrow-down")).size(16).flex_none().text_color(t.accent));
  }
}
