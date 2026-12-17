// First-run setup, shown in the popup (spec "Earful setup", "One-click Earful install", "Mod places the mic on
// request", "Keyboard toggle", "Guided first dictation"; design 10, 11 and 15). Five steps, each done or waiting
// for one click, in order: the dictation service (Earful), a speech model, the toggle key, the mic in the layout,
// and a practice dictation. Only the first step not done is active.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { WebSocket } from "websocket";
import { appHome, exec, keys, layout, readTextFile, run, setShared, shared, writeTextFile } from "herdr";
import { connectEarful, dataHome, journeySandbox, resolveEarful } from "./lib/earful.js";
import { InstallError, earfulStep, installEarful, parseLock } from "./lib/install.js";
import { keyLabel, keyStatus, withBinding } from "./lib/keys.js";
import { EVENT, NEED, OUTCOME, TOPIC } from "./lib/known.js";
import { PRACTICE_KEY, PRACTICE_MS } from "./lib/leader.js";
import { BUILT_IN, copyTitle, micIn, placeMic } from "./lib/placement.js";
import { deviceRows } from "./lib/devicetest.js";
import { FlatWatch, SENTENCE, acceptDevices, coach, downloadFailure, endPractice, largerModel, mayTestDevices } from "./lib/practice.js";

const ICON = (name) => `mods/herdr-voice/icons/${name}.svg`;
/** Set once setup has ended (practice done or skipped), so the popup then opens at the last result. */
export const SETUP_DONE_KEY = "herdr-voice.setup-done";
/** The model setup suggests: small, multilingual, good enough on a laptop CPU (design 6). */
const SUGGESTED_MODEL = "base";

const megabytes = (bytes) => (bytes >= 1_000_000 ? `${Math.round(bytes / 1_000_000)} MB` : `${Math.max(1, Math.round(bytes / 1000))} kB`);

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

export class SetupFlow {
  /** `owner.notify(cx)` redraws the popup. */
  constructor(owner) {
    this.owner = owner;
    this.found = null;
    this.lock = null;
    this.lockError = null;
    this.installing = null;
    this.error = null;
    this.client = null;
    this.models = null;
    this.needs = [];
    this.pick = null;
    this.progress = null;
    /** The last model download that failed: `{id, detail}` (setup then offers Retry). */
    this.failed = null;
    // `test`: the latest `event.devices` of the device test "We can't hear you" runs; `highlight`: the device the
    // arrow keys are on; `offer`: the larger model offered when the text looks wrong; `lead`: a line before the
    // coaching after a new microphone or model.
    this.practice = { phase: "idle", transcript: null, flat: false, devices: [], id: null, state: null, watch: null, test: null, testEnded: false, highlight: -1, offer: null, lead: null };
    this.loaded = false;
  }

  /** Looks at what is there: Earful, the lock file, and (with Earful) the models. */
  async load(cx) {
    this.found = await resolveEarful(exec);
    try {
      const text = await readTextFile(`${appHome()}/mods/herdr-voice/earful.lock.json`);
      this.lock = text === null ? null : parseLock(text, { loopback: await journeySandbox(exec) });
    } catch (e) {
      this.lock = null;
      this.lockError = e instanceof InstallError ? e.message : String(e);
    }
    if (this.found.ok) await this.connect(cx);
    this.loaded = true;
  }

  async connect(cx) {
    if (this.client && !this.client.closed) return;
    try {
      const { client } = await connectEarful({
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
              if (result?.id && (result.id === this.practice.id || result.id === this.practice.lastId)) this.practice.transcript = result.text;
              cx.notify();
            });
            client.on(EVENT["event.models"], (progress) => this.onModels(progress, cx));
            client.on(EVENT["event.devices"], (levels) => this.onDevices(levels, cx));
            await client.run();
            if (this.client === client) this.client = null;
            cx.notify();
          }),
      });
      this.client = client;
      await this.refreshModels();
    } catch (e) {
      this.error = `Couldn't start Earful: ${e?.message ?? e}`;
    }
  }

  async refreshModels() {
    const [list, state] = await Promise.all([this.client.call("models.list", {}), this.client.call("dictation.status", {})]);
    this.models = list ?? [];
    this.needs = state?.needs ?? [];
    const selected = this.models.find((m) => m.selected && !m.companion);
    this.pick ??= selected?.id ?? (this.models.some((m) => m.id === SUGGESTED_MODEL) ? SUGGESTED_MODEL : this.models.find((m) => !m.companion)?.id);
  }

  // ---- steps -------------------------------------------------------------------------------------------------

  earfulDone() {
    return Boolean(this.found?.ok);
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
    return this.practice.phase === "done" || this.practice.phase === "skipped" || shared(SETUP_DONE_KEY) === true;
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

  async install(cx) {
    if (!this.lock || this.installing) return;
    this.error = null;
    const home = await dataHome(exec);
    const words = { download: "Downloading…", verify: "Verifying…", unpack: "Installing…", check: "Checking…", done: "Installed" };
    try {
      await installEarful({
        exec,
        lock: this.lock,
        dataHome: home,
        step: (s) => {
          this.installing = words[s] ?? s;
          cx.notify();
        },
      });
      // An older service may still run from the copy that was too old; it stops once idle.
      if (this.found?.found?.bin) await exec(this.found.found.bin, ["service", "stop"], { timeout: 10_000 }).catch(() => {});
      this.found = await resolveEarful(exec);
      if (this.found.ok) await this.connect(cx);
    } catch (e) {
      this.error = e instanceof InstallError ? e.message : `The install failed: ${e?.message ?? e}`;
    }
    this.installing = null;
    cx.notify();
  }

  async installModel(cx, id = this.pick) {
    if (!this.client || !id) return;
    this.error = null;
    this.failed = null;
    this.progress = { id, state: "downloading", received: 0, total: this.models.find((m) => m.id === id)?.size_bytes ?? 0 };
    try {
      await this.client.call("models.install", { id });
    } catch (e) {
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
    const file = `${appHome()}/keys.json`;
    try {
      const text = await readTextFile(file);
      await writeTextFile(file, withBinding(text, key), text);
    } catch (e) {
      this.error = `Couldn't change keys.json: ${e?.message ?? e}`;
    }
    cx.notify();
  }

  /** Puts the mic (or, with `hidden`, the key-only copy) into the shown layout, copying a built-in one first. */
  async place(cx, { hidden = false } = {}) {
    this.error = null;
    try {
      await placeMic({ run, layout, shared, sleep: (ms) => cx.sleep(ms) }, { hidden });
    } catch (e) {
      this.error = `Couldn't change the layout: ${e?.message ?? e}`;
    }
    cx.notify();
  }

  // ---- practice ----------------------------------------------------------------------------------------------

  practiceActive() {
    return this.current() === "practice";
  }

  /** Takes the toggle key from the mic while practice runs (design 15): the popup answers it instead. */
  holdKey(on) {
    if (this.holding === on) return;
    this.holding = on;
    setShared(PRACTICE_KEY, on ? { until: Date.now() + PRACTICE_MS } : null);
  }

  /** The popup's heartbeat: keeps the hold while practice runs, so a popup that is gone frees the key soon. */
  renewHold() {
    if (this.holding) setShared(PRACTICE_KEY, { until: Date.now() + PRACTICE_MS });
  }

  async togglePractice(cx) {
    const p = this.practice;
    // While the microphones are tested the key waits for a pick (or Skip).
    if (!this.client || p.flat) return;
    if (p.id && (p.state === "starting" || p.state === "recording")) {
      await this.client.call("dictation.finish", { id: p.id }).catch(() => {});
      return;
    }
    if (p.id) return;
    Object.assign(p, { phase: "running", transcript: null, flat: false, state: "starting", watch: new FlatWatch(), lastId: null });
    try {
      const { id } = await this.client.call("dictation.start", { sink: "return" });
      p.id = id;
    } catch (e) {
      p.phase = "idle";
      p.state = null;
      this.error = e?.data?.owner ? `Busy · ${e.data.owner}` : `Couldn't start: ${e?.message ?? e}`;
    }
    cx.notify();
  }

  onState(state, cx) {
    const p = this.practice;
    if (state?.needs) this.needs = state.needs;
    else this.needs = [];
    if (p.id) {
      const s = (state?.sessions ?? []).find((x) => x.id === p.id);
      if (s) p.state = s.state;
      else if (state?.last_outcome?.id === p.id) {
        const code = state.last_outcome.code;
        p.lastId = p.id;
        p.id = null;
        p.state = null;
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
        else {
          p.phase = "idle";
          this.error =
            code === OUTCOME.no_speech ? "Didn't hear anything. Try again." : code === OUTCOME.error_no_mic ? "No microphone found" : code === OUTCOME.cancelled ? null : "The practice dictation failed. Try again.";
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
    if (!p.id || level?.id !== p.id || p.state !== "recording" || p.flat) return;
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
    if (acceptDevices(this.practice, levels)) cx.notify();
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
    await this.client?.call("models.cancel", { id }).catch(() => {});
    cx.notify();
  }

  finishSetup(how) {
    const testing = this.practice.flat;
    // Forget the microphone list first, so a practice that ends later never starts a device test (endPractice).
    endPractice(this.practice, how);
    if (testing) this.client?.call("devices.unmonitor", {}).catch(() => {});
    this.holdKey(false);
    setShared(SETUP_DONE_KEY, true);
  }

  close() {
    if (this.practice.id) this.client?.call("dictation.cancel", { id: this.practice.id }).catch(() => {});
    this.holdKey(false);
    this.client?.close();
  }

  // ---- what it shows -----------------------------------------------------------------------------------------

  /** The words setup shows, for journeys (`herdr-voice/popup`). */
  words() {
    const p = this.practice;
    const out = [`step:${this.current()}`, `practice:${p.flat ? "flat" : (p.state ?? p.phase)}`, `session:${p.id ? (p.state ?? "starting") : "none"}`];
    for (const row of this.rows()) {
      out.push(row.title);
      if (row.text) out.push(row.text);
      for (const b of row.buttons ?? []) out.push(b.label);
      for (const item of row.list ?? []) {
        out.push(item.label);
        if (item.detail) out.push(`${item.label}: ${item.detail}`);
        if (item.heard) out.push(`heard:${item.id}`);
      }
    }
    if (this.error) out.push(this.error);
    if (this.current() === "done") out.push(this.doneLine());
    return out.filter(Boolean);
  }

  /** The line under the steps once setup has ended. */
  doneLine() {
    return `You're set. Press ${this.keyName()} in a terminal to dictate.`;
  }

  /** The steps as rows: `{id, title, state: "done" | "active" | "waiting", text?, buttons?, list?}`. */
  rows() {
    const now = this.current();
    const order = ["earful", "model", "key", "mic", "practice"];
    const state = (id) => (order.indexOf(id) < order.indexOf(now) || now === "done" ? "done" : id === now ? "active" : "waiting");
    const rows = [];

    // 1. Earful
    const e = earfulStep(this.found, this.lock);
    rows.push({
      id: "earful",
      title: e.done ? e.text : e.action === "Update Earful" ? "Update Earful" : "Install the dictation service",
      state: state("earful"),
      text: e.done ? null : this.installing ?? (this.lockError ?? e.text),
      buttons: !e.done && e.action && !this.installing ? [{ id: "hv-install", label: e.action, primary: true, run: (cx) => this.install(cx) }] : [],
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
          .map((m) => ({ id: m.id, label: `${m.id}${m.english_only ? " (English)" : ""} · ${megabytes(m.size_bytes)}${m.id === SUGGESTED_MODEL ? " · suggested" : ""}`, on: m.id === this.pick }));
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
      keyRow.text = k.taken ? `Ctrl+Space already runs ${k.taken.action}; pick another key.` : "Press it in a terminal to start and to finish.";
      keyRow.buttons = k.free.slice(0, k.taken ? 3 : 1).map((key, i) => ({ id: `hv-key-${i}`, label: `Use ${keyLabel(key)}`, primary: i === 0, run: (cx) => this.bindKey(key, cx) }));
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
            { id: "hv-keep", label: `Keep ${offer.now}`, key: "k", run: () => this.finishSetup("done") },
          ];
        }
      } else if (p.phase === "heard") {
        practiceRow.text = `You said: “${p.transcript ?? ""}”`;
        const selected = this.models?.find((m) => m.selected && !m.companion);
        practiceRow.buttons = [{ id: "hv-done", label: "Done", primary: true, run: () => this.finishSetup("done") }];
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
      } else {
        practiceRow.text = `${p.lead && !p.id ? `${p.lead} ` : ""}${coach(p.state, this.keyName())} “${SENTENCE}”`;
        practiceRow.buttons = [
          { id: "hv-practice", label: p.id ? "Finish" : "Start", primary: true, run: (cx) => this.togglePractice(cx) },
          { id: "hv-skip", label: "Skip", run: () => this.finishSetup("skipped") },
        ];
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
    const row = this.rows().find((r) => r.state === "active");
    if (!row) return false;
    const run = (b) => {
      if (!b) return false;
      cx.spawn(async (cx) => {
        await b.run(cx);
        cx.notify();
      });
      return true;
    };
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
    this.holdKey(now === "practice");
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
    for (const row of this.rows()) {
      const mark =
        row.state === "done"
          ? svg(ICON("check")).size(16).flex_none().text_color(t.done)
          : row.state === "skipped"
            ? div().size(16).flex_none().flex().items_center().justify_center().child(div().w(10).h(2).rounded(1).bg(t.dim))
            : div().size(16).flex_none().rounded_full().border_1().border_color(row.state === "active" ? t.accent : t.border);
      const col = v_flex().flex_1().min_w_0().gap(6).child(div().text_size(13).font_medium().text_color(row.state === "waiting" ? t.dim : t.foreground).child(row.title));
      if (row.text) col.child(div().text_size(12).text_color(t.muted).whitespace_normal().child(row.text));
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
      body.child(h_flex().gap(10).items_start().child(mark).child(col));
    }
    if (this.error) body.child(div().text_size(12).text_color(t.blocked).whitespace_normal().child(this.error));
    if (now === "done") body.child(div().text_size(12.5).text_color(t.muted).child(this.doneLine()));
    return body;
  }
}
