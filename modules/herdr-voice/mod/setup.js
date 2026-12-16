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
import { FlatWatch, SENTENCE, coach } from "./lib/practice.js";

const ICON = (name) => `mods/herdr-voice/icons/${name}.svg`;
/** Set once setup has ended (practice done or skipped), so the popup then opens at the last result. */
export const SETUP_DONE_KEY = "herdr-voice.setup-done";
/** The model setup suggests: small, multilingual, good enough on a laptop CPU (design 6). */
const SUGGESTED_MODEL = "base";

const megabytes = (bytes) => (bytes >= 1_000_000 ? `${Math.round(bytes / 1_000_000)} MB` : `${Math.max(1, Math.round(bytes / 1000))} kB`);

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
    this.practice = { phase: "idle", transcript: null, flat: false, devices: [], id: null, state: null, watch: null };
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
        topics: [TOPIC.state, TOPIC.level, TOPIC.result, TOPIC.models],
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

  async installModel(cx) {
    if (!this.client || !this.pick) return;
    this.error = null;
    this.progress = { id: this.pick, state: "downloading", received: 0, total: this.models.find((m) => m.id === this.pick)?.size_bytes ?? 0 };
    try {
      await this.client.call("models.install", { id: this.pick });
    } catch (e) {
      this.error = `Couldn't download ${this.pick}: ${e?.message ?? e}`;
      this.progress = null;
    }
    cx.notify();
  }

  onModels(p, cx) {
    if (!this.progress) return;
    if (p.id !== this.progress.id) return;
    this.progress = { id: p.id, state: p.state, received: p.received_bytes, total: p.total_bytes };
    if (p.state === "installed" || p.state === "failed" || p.state === "cancelled") {
      if (p.state === "failed") this.error = `The download of ${p.id} failed${p.detail ? `: ${p.detail}` : ""}`;
      this.progress = p.state === "installed" ? null : this.progress;
      cx.spawn(async (cx) => {
        await this.refreshModels().catch(() => {});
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
    if (!this.client) return;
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
        }
      }
    }
    cx.notify();
  }

  onLevel(level, cx) {
    const p = this.practice;
    if (!p.id || level?.id !== p.id || p.state !== "recording" || p.flat) return;
    if (p.watch?.level(level.levels)) {
      p.flat = true;
      cx.spawn(async (cx) => {
        p.devices = (await this.client.call("devices.list", {}).catch(() => [])) ?? [];
        cx.notify();
      });
      cx.notify();
    }
  }

  async useDevice(name, cx) {
    try {
      if (this.practice.id) await this.client.call("dictation.cancel", { id: this.practice.id });
      await this.client.call("config.set", { patch: { device: name } });
      Object.assign(this.practice, { flat: false, phase: "idle", devices: [] });
    } catch (e) {
      this.error = `Couldn't use ${name}: ${e?.message ?? e}`;
    }
    cx.notify();
  }

  finishSetup(how) {
    this.practice.phase = how;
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
    const out = [`step:${this.current()}`, `practice:${this.practice.flat ? "flat" : (this.practice.state ?? this.practice.phase)}`];
    for (const row of this.rows()) {
      out.push(row.title);
      if (row.text) out.push(row.text);
      for (const b of row.buttons ?? []) out.push(b.label);
      for (const item of row.list ?? []) out.push(item.label);
    }
    if (this.error) out.push(this.error);
    return out.filter(Boolean);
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
        modelRow.list = this.models
          .filter((m) => !m.companion)
          .map((m) => ({ id: m.id, label: `${m.id}${m.english_only ? " (English)" : ""} · ${megabytes(m.size_bytes)}${m.id === SUGGESTED_MODEL ? " · suggested" : ""}`, on: m.id === this.pick }));
        const companion = this.models.find((m) => m.companion && !m.installed);
        modelRow.text = companion ? `With it comes the voice activity model (${megabytes(companion.size_bytes)}).` : null;
        modelRow.buttons = [{ id: "hv-model-install", label: `Download ${this.pick ?? ""}`.trim(), primary: true, run: (cx) => this.installModel(cx) }];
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
    const practiceRow = { id: "practice", title: p.phase === "heard" || p.phase === "done" ? "That's it" : "Try it", state: state("practice") };
    if (state("practice") === "active") {
      if (p.phase === "heard") {
        practiceRow.text = `You said: “${p.transcript ?? ""}”`;
        practiceRow.buttons = [{ id: "hv-done", label: "Done", primary: true, run: () => this.finishSetup("done") }];
      } else if (p.flat) {
        practiceRow.text = "We can't hear you. Pick the microphone you speak into:";
        practiceRow.list = [{ id: "system", label: "System default", on: false }, ...p.devices.map((d) => ({ id: d.name, label: d.name, on: false }))];
        practiceRow.pickDevice = true;
      } else {
        practiceRow.text = `${coach(p.state, this.keyName())} “${SENTENCE}”`;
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
    if ((key === "down" || key === "up") && row.list?.length) {
      const i = row.list.findIndex((item) => item.on);
      const next = row.list[(Math.max(0, i) + (key === "down" ? 1 : row.list.length - 1)) % row.list.length];
      if (row.pickDevice) {
        cx.spawn(async (cx) => {
          await this.useDevice(next.id, cx);
          cx.notify();
        });
      } else this.pick = next.id;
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
        .when(Boolean(b.primary), (el) => el.child(div().pl(8).text_size(10.5).opacity(0.7).child("Enter")));
    const body = v_flex().gap(10);
    if (!this.loaded) return body.child(div().text_size(12.5).text_color(t.muted).child("Looking for Earful…"));
    for (const row of this.rows()) {
      const mark =
        row.state === "done"
          ? svg(ICON("check")).size(16).flex_none().text_color(t.done)
          : div().size(16).flex_none().rounded_full().border_1().border_color(row.state === "active" ? t.accent : t.border);
      const col = v_flex().flex_1().gap(6).child(div().text_size(13).font_medium().text_color(row.state === "waiting" ? t.dim : t.foreground).child(row.title));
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
                .child(div().text_size(12.5).child(item.label)),
            ),
          ),
        );
      }
      if (row.buttons?.length) col.child(h_flex().gap(6).flex_wrap().children(row.buttons.map(button)));
      body.child(h_flex().gap(10).items_start().child(mark).child(col));
    }
    if (this.error) body.child(div().text_size(12).text_color(t.blocked).whitespace_normal().child(this.error));
    if (now === "done") body.child(div().text_size(12.5).text_color(t.muted).child(`You're set. Press ${this.keyName()} in a terminal to dictate.`));
    return body;
  }
}
