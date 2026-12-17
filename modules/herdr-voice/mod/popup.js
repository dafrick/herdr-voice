// The herdr-voice popup (spec "Result and settings popup"): the last result with its actions, then the settings
// Earful keeps (microphone, model, language, vocabulary, replacement rules, recording limit) and the toggle key.
// Settings are saved on request through `config.set` and apply to the next dictation; while a dictation is active
// the save button is disabled and says why. Save stays at the bottom while the settings above it scroll. The
// microphone and the toggle key are saved at once when picked. It has its own connection to Earful while it is open.
//
// Opened at "setup" (from the mic's setup badge, or from the palette before setup has ended) it shows setup instead
// (setup.js): install, model, key, mic and practice. The palette opens it with `mod.open`, which needs no copy of
// the mod in the layout, so setup can start before the mic is placed.
import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { WebSocket } from "websocket";
import { appHome, checking, closeOverlay, exec, keys, layout, nextCommand, openOverlay, props, readTextFile, run, setShared, shared, theme, writeTextFile } from "herdr";
import { connectEarful, journeySandbox, resolveEarful } from "./lib/earful.js";
import { ERROR, EVENT, OUTCOME, REASON, SINK, TOPIC } from "./lib/known.js";
import { isCopy, micIn, withoutMic } from "./lib/placement.js";
import { COACH, coachAt } from "./lib/practice.js";
import { SETUP_DONE_KEY, SetupFlow, levelBars, newHoldId } from "./setup.js";
import { PickerConnection, pickerKeyAction } from "./lib/devicetest.js";
import { HEARTBEAT_MS, PRACTICE_KEY, PRACTICE_MS } from "./lib/leader.js";
import { KeyError, keyChoices, keyErrorText, keyLabel, writeToggleKey } from "./lib/keys.js";
import { footerLines } from "./lib/footer.js";

/** In journeys the popup records the words it shows here, for `expect(herdr).toShowInMod("herdr-voice/popup", ...)`. */
const JOURNEY_KEY = "journey.shown.herdr-voice/popup";

/** Rules as the person edits them: one `from = to` per line. */
export function rulesToText(rules) {
  return (rules ?? []).map((r) => `${r.from} = ${r.to}`).join("\n");
}

/** Parses `from = to` lines; returns `{rules}` or `{error}` naming the first bad line. */
export function textToRules(text) {
  const rules = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const at = line.indexOf("=");
    if (at <= 0) return { error: `Rule on line ${i + 1} needs "from = to"` };
    rules.push({ from: line.slice(0, at).trim(), to: line.slice(at + 1).trim() });
  }
  return { rules };
}

/** Why the last result was not inserted, for the popup (ADR 0012: the reason is shown on request). */
export function outcomeNote(outcome) {
  const why = {
    [REASON.target_gone]: "its pane had closed",
    [REASON.insert_failed]: "the paste failed",
    [REASON.too_large]: "it was too long to paste",
    [REASON.clipboard_unavailable]: "there was no clipboard",
  }[outcome?.reason];
  if (outcome?.code === OUTCOME.fallback_copied) return `Copied to clipboard: ${why ?? "it could not be inserted"}`;
  if (outcome?.code === OUTCOME.kept) {
    // Kept means the clipboard failed too; the reason says what failed first.
    if (!why || outcome.reason === REASON.clipboard_unavailable) return "Kept here: there was no clipboard";
    return `Kept here: ${why}, and there was no clipboard`;
  }
  return null;
}

export class Popup {
  init(_props, cx) {
    const p = props() ?? {};
    // From `mod.open` (the palette) there is no section: setup until it has ended, then the result.
    this.section = p.section ?? (shared(SETUP_DONE_KEY) === true ? "result" : "setup");
    // "practice": setup's window by the mic, opened by "Try it" (setup.js).
    // `hold`: the hold on the toggle key the view that opened this one took for it (tryIt, backToSetup).
    this.setupFlow = this.section === "setup" || this.section === "practice" ? new SetupFlow(this, { window: this.section === "practice", holdId: p.hold ?? null }) : null;
    this.result = null;
    this.config = null;
    this.devices = [];
    // The connection to Earful, and the microphone list with a live level per device while it is open (spec
    // "Choosing a microphone").
    this.link = new PickerConnection();
    this.picker = this.link.picker;
    this.call = this.link.call;
    this.models = [];
    this.sessions = [];
    // The toggle key's list of free keys (spec "Change the key"): open or not, and the one the arrow keys are on.
    this.keyList = { open: false, highlight: null };
    this.message = null;
    this.vocabulary = TextareaState.new({ placeholder: "One term per line", rows: 3 });
    this.rules = TextareaState.new({ placeholder: "from = to, one per line", rows: 3 });
    this.language = InputState.new({ placeholder: "auto" });
    this.limit = InputState.new({ placeholder: "seconds" });
    this.journey = false;
    this.recorded = "";
    this.handle = cx.focus_handle();
    if (checking()) return;
    // Setup holds the toggle key from its first moment, so the key never types into the terminal under it.
    this.setupFlow?.holdKey();
    // Setup answers keys (Enter, S, arrows), so the dialog takes the keyboard.
    this.handle.focus();
    cx.timer.after(300, () => this.handle.focus());
    // The popup also opens through `mod.open`, which passes no props, so here the journey sandbox's variable
    // alone turns recording on; it only records words and holds nothing.
    cx.spawn(async (cx) => {
      this.journey = await journeySandbox(exec);
      cx.notify();
    });
    // Setup's hold on the toggle key lasts while the popup runs (lib/leader.js, PRACTICE_MS).
    cx.timer.every(HEARTBEAT_MS, () => this.setupFlow?.renewHold());
    // Commands reach the popup too; the mic acts on them, also for setup's practice (main.js). At the practice step
    // the setup dialog that holds the key takes the toggle key as "Try it".
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        const s = this.setupFlow;
        if (command === "toggle" && s && !s.window && s.loaded && s.current() === "practice" && shared(PRACTICE_KEY)?.by === s.holdId) this.tryIt(cx);
        cx.notify();
      }
    });
    if (this.setupFlow) {
      cx.spawn(async (cx) => {
        await this.setupFlow.load(cx);
        cx.notify();
      });
      return;
    }
    cx.spawn(async (cx) => {
      await this.load(cx);
      cx.notify();
    });
  }

  /**
   * "Try it": setup steps aside for the practice with the real mic and key. It opens again as a window by the mic
   * (no dimming, the mic stays clickable) and this dialog closes. The hold on the toggle key passes to the window
   * before either happens, so no moment is left in which the key types into the terminal (review of #45).
   */
  tryIt(_cx) {
    const mic = micIn(layout()) === "shown";
    const at = coachAt(this.viewport, { mic });
    this.handOff({ section: "practice", window: true }, { kind: "window", width: COACH.width, height: COACH.height, ...(at ? { at } : {}) });
  }

  /** "Back to setup": setup's window gives way to the setup dialog, at the step that needs doing. */
  backToSetup(_cx) {
    this.handOff({ section: "setup", window: false }, { kind: "dialog", width: 460, height: 560 });
  }

  /** Opens setup's other view with the hold on the toggle key already its own, then closes this one. */
  handOff({ section, window }, overlay) {
    const hold = newHoldId();
    setShared(PRACTICE_KEY, { until: Date.now() + PRACTICE_MS, armed: false, by: hold, window });
    openOverlay({ mod: "herdr-voice", ...overlay, props: { view: "popup", section, journey: this.journey, hold } });
    this.closeSelf();
  }

  /** Closes this overlay (setup's Done). */
  closeSelf() {
    closeOverlay(props()?.overlay);
  }

  /**
   * "Run setup again" (S): setup from the start, its done steps ticked; until it ends again (Done, or Skip at the
   * practice) the palette opens setup too.
   */
  runSetup(cx) {
    this.link.hidePicker();
    setShared(SETUP_DONE_KEY, false);
    this.setupFlow = new SetupFlow(this);
    cx.spawn(async (cx) => {
      await this.setupFlow.load(cx);
      cx.notify();
    });
  }

  /** Leaves setup for the result and settings (its Done, or "Settings" while it runs). */
  showSettings(cx) {
    this.setupFlow?.close();
    this.setupFlow = null;
    cx.spawn(async (cx) => {
      await this.load(cx);
      cx.notify();
    });
  }

  /** "Remove the mic": out of the layout; our copy of a built-in layout switches back to the original. */
  removeMic(cx) {
    try {
      const l = layout();
      run("layout.set", { layout: withoutMic(l) });
      const name = shared("layout");
      if (isCopy(name) && l?.cloned_from?.name) run("layout.switch", { name: l.cloned_from.name });
    } catch (e) {
      this.message = { level: "error", text: `Couldn't change the layout: ${e?.message ?? e}` };
    }
    cx.notify();
  }

  /** Opens or closes the microphone list; its test runs while it is open. */
  togglePicker(cx) {
    this.handle.focus();
    this.keyList = { open: false, highlight: null };
    cx.spawn(async (cx) => {
      if (this.picker.open) await this.link.hidePicker();
      else await this.showPicker();
      cx.notify();
    });
  }

  /** Opens the microphone list on the current device and starts its test (none during a dictation). */
  async showPicker() {
    const at = this.picker.rows(this.devices).findIndex((r) => r.id === (this.device ?? "system"));
    await this.link.showPicker(this.sessions.length > 0, at);
  }

  /**
   * Picks a microphone from the list and saves it at once, as setup does; the other settings wait for Save. The
   * list closes and its test stops.
   */
  pickDevice(id, cx) {
    cx.spawn(async (cx) => {
      await this.picker.pick(this.call, id);
      try {
        const config = await this.link.client.call("config.set", { patch: { device: id } });
        this.device = config?.device ?? id;
        if (this.config) this.config.device = this.device;
        this.message = { level: "info", text: "Saved · applies to the next dictation" };
      } catch (e) {
        this.message = { level: "error", text: e?.is?.(ERROR.busy) ? "Settings apply once the dictation ends" : (e?.data?.detail ?? e?.message ?? String(e)) };
      }
      cx.notify();
    });
  }

  /** The microphone list's keys: ↑/↓ move through it, Enter picks, L listens again. Returns whether it took the key. */
  pickerKey(key, cx) {
    const p = this.picker;
    // Only while the popup itself has the keyboard, not a text field in it.
    if (this.setupFlow || !p.open || !this.handle.is_focused()) return false;
    const rows = p.rows(this.devices);
    const action = pickerKeyAction(key);
    if (action === "down" || action === "up") {
      p.move(rows.length, action === "down");
      cx.notify();
      return true;
    }
    if (action === "pick" && rows[p.highlight]) {
      this.pickDevice(rows[p.highlight].id, cx);
      return true;
    }
    if (action === "listen" && this.micWords().listenAgain) {
      this.listenAgain(cx);
      return true;
    }
    if (action === "close") {
      this.togglePicker(cx);
      return true;
    }
    return false;
  }

  /** "Listen again": a new test, after the last one ended. */
  listenAgain(cx) {
    cx.spawn(async (cx) => {
      await this.picker.listen(this.call, this.sessions.length > 0);
      cx.notify();
    });
  }

  /** Whether the toggle key may change now: not while a dictation is active, as settings apply to the next one. */
  keyLocked() {
    return this.sessions.length > 0;
  }

  /** Opens or closes the list of free keys for the toggle; the microphone list closes meanwhile. */
  toggleKeyList(cx) {
    this.handle.focus();
    if (!this.keyList.open && this.keyLocked()) {
      this.message = { level: "info", text: "The toggle key can change once the dictation ends" };
      cx.notify();
      return;
    }
    const open = !this.keyList.open && !keyChoices(keys()).blocked;
    this.keyList = { open, highlight: null };
    if (open && this.picker.open) {
      cx.spawn(async (cx) => {
        await this.link.hidePicker();
        cx.notify();
      });
    }
    cx.notify();
  }

  /**
   * Moves the toggle to `key`, as setup's key step binds it (lib/keys.js): only a free key, written into keys.json
   * at once. The old key goes back to the terminal once herdr has reloaded keys.json.
   */
  pickKey(key, cx) {
    if (this.keyLocked()) return;
    const before = keyChoices(keys()).current;
    this.keyList = { open: false, highlight: null };
    this.message = null;
    cx.spawn(async (cx) => {
      try {
        await writeToggleKey({ appHome, readTextFile, writeTextFile }, key);
        // herdr reloads keys.json by itself; wait for it, so the popup shows the new key.
        for (let i = 0; i < 20 && keyChoices(keys()).current !== key; i++) await cx.sleep(100);
        if (keyChoices(keys()).current !== key) {
          this.message = { level: "warning", text: `keys.json is saved, but herdr hasn't loaded it yet; ${keyLabel(key)} works once it has` };
        } else {
          this.message = { level: "info", text: before ? `Toggle key: ${keyLabel(key)} · ${keyLabel(before)} goes back to the terminal` : `Toggle key: ${keyLabel(key)}` };
        }
      } catch (e) {
        // Another edit got in first twice: offer to try again; the edit is computed from the file as it is then.
        const retry = e instanceof KeyError && e.kind === "changed" ? { label: "Try again", run: (cx) => this.pickKey(key, cx) } : null;
        this.message = { level: "error", text: keyErrorText(e), action: retry };
      }
      cx.notify();
    });
  }

  /** The key list's keys: K opens it, ↑/↓ move, Enter picks, Esc closes. Returns whether it took the key. */
  keyListKey(key, cx) {
    if (this.setupFlow || !this.handle.is_focused()) return false;
    const k = String(key ?? "").toLowerCase();
    if (!this.keyList.open) {
      if (k !== "k") return false;
      this.toggleKeyList(cx);
      return true;
    }
    const rows = this.keyWords().rows;
    const at = rows.findIndex((r) => r.on);
    if ((k === "down" || k === "up") && rows.length) {
      const n = rows.length;
      // The highlight is a key, not a place in the list, so a list that changes meanwhile picks what was shown.
      this.keyList.highlight = rows[(at + (k === "down" ? 1 : n - 1)) % n].key;
      cx.notify();
      return true;
    }
    if (k === "enter" && rows[at]) {
      this.pickKey(rows[at].key, cx);
      return true;
    }
    if (k === "escape" || k === "k") {
      this.toggleKeyList(cx);
      return true;
    }
    return false;
  }

  /** The toggle key section's words, as the popup shows them (record and render). */
  keyWords() {
    const { current, free, blocked } = keyChoices(keys());
    const open = this.keyList.open && !blocked && !this.keyLocked();
    // The first free key is highlighted until the arrows move, or when the highlighted one is no longer free.
    const on = free.includes(this.keyList.highlight) ? this.keyList.highlight : free[0];
    return {
      current: current ? keyLabel(current) : "Not bound",
      locked: this.keyLocked(),
      blocked,
      rows: open ? free.map((key) => ({ key, label: `Use ${keyLabel(key)}`, on: key === on })) : [],
      none: open && free.length === 0 ? "No free key to offer; change it in keys.json" : null,
    };
  }

  /** The words of the microphone section, as the popup shows them (record and render). */
  micWords() {
    const active = this.sessions.length > 0;
    const p = this.picker;
    return {
      current: this.device && this.device !== "system" ? this.device : "System default",
      rows: p.open ? p.rows(this.devices).map((r, i) => ({ ...r, on: i === p.highlight })) : [],
      // Whether the bars move now (`live`), stand still after the test (`stopped`), or are not shown (`none`).
      levels: p.testId && !p.testEnded ? (p.test ? "live" : "starting") : p.test ? "stopped" : "none",
      waiting: p.open && active && p.testEnded ? "Levels show once the dictation ends" : null,
      listenAgain: p.listenAgain(active),
    };
  }

  async close() {
    // The test stops and the connection closes, also when it connects only after this.
    this.link.close();
    this.setupFlow?.close();
    for (const s of [this.vocabulary, this.rules, this.language, this.limit]) s.release();
  }

  async load(cx) {
    const found = await resolveEarful(exec);
    if (!found.ok) {
      this.setupFlow = new SetupFlow(this);
      await this.setupFlow.load(cx);
      return;
    }
    try {
      const client = await this.link.connect(async () => (await connectEarful({
        exec,
        connect: (url) => WebSocket.connect(url),
        bin: found.bin,
        sleep: (ms) => cx.sleep(ms),
        // The state (Save is disabled while a dictation is active) and the microphone picker's levels.
        topics: [TOPIC.state, TOPIC.devices],
        spawn: (client) =>
          cx.spawn(async (cx) => {
            client.on(EVENT["event.state"], (state) => {
              this.sessions = state?.sessions ?? [];
              cx.notify();
            });
            client.on(EVENT["event.devices"], (levels) => {
              if (this.picker.accept(levels)) cx.notify();
            });
            await client.run();
          }),
      })).client);
      // The popup closed while it connected.
      if (!client) return;
      const [state, result, config, devices, models] = await Promise.all([
        client.call("dictation.status", {}),
        client.call("result.last", {}),
        client.call("config.get", {}),
        client.call("devices.list", {}).catch(() => []),
        client.call("models.list", {}).catch(() => []),
      ]);
      this.sessions = state?.sessions ?? [];
      this.result = result;
      this.devices = devices ?? [];
      this.models = (models ?? []).filter((m) => m.installed && !m.companion);
      this.setConfig(config);
      // "Choose microphone", "Change" and a right-click on the mic open the popup at the microphone list.
      if (this.section === "microphone") await this.showPicker();
    } catch (e) {
      this.message = { level: "error", text: `Couldn't reach Earful: ${e?.message ?? e}` };
    }
  }

  setConfig(config) {
    this.config = config;
    this.device = config.device;
    this.model = config.model;
    this.vocabulary.set_value((config.vocabulary ?? []).join("\n"));
    this.rules.set_value(rulesToText(config.rules));
    this.language.set_value(config.language ?? "");
    this.limit.set_value(String(config.limit_s ?? ""));
  }

  async act(cx, what) {
    const c = this.link.client;
    if (!c) return;
    this.message = null;
    try {
      if (what === "copy" || what === "copy-raw") {
        await c.call("result.copy", { variant: what === "copy" ? "final" : "raw" });
        this.message = { level: "info", text: "Copied to clipboard" };
      } else if (what === "insert") {
        const d = await c.call("result.deliver", { sink: SINK["herdr-terminal"] });
        this.message = d?.code === OUTCOME.inserted ? { level: "info", text: "Inserted" } : { level: "warning", text: d?.code === OUTCOME.fallback_copied ? "Copied to clipboard" : "Couldn't insert" };
      } else if (what === "clear") {
        await c.call("result.clear", {});
        this.result = null;
      }
    } catch (e) {
      this.message = { level: "error", text: e?.is?.(ERROR.clipboard_unavailable) ? "Couldn't copy: no clipboard" : (e?.message ?? String(e)) };
    }
    cx.notify();
  }

  async save(cx) {
    if (!this.link.client || this.sessions.length) return;
    const rules = textToRules(this.rules.value());
    if (rules.error) {
      this.message = { level: "error", text: rules.error };
      return;
    }
    const limit = Number(this.limit.value().trim());
    const patch = {
      device: this.device,
      model: this.model,
      language: this.language.value().trim() || "auto",
      vocabulary: this.vocabulary.value().split("\n").map((s) => s.trim()).filter(Boolean),
      rules: rules.rules,
    };
    if (Number.isFinite(limit) && limit > 0) patch.limit_s = Math.round(limit);
    try {
      this.setConfig(await this.link.client.call("config.set", { patch }));
      this.message = { level: "info", text: "Saved · applies to the next dictation" };
    } catch (e) {
      this.message = { level: "error", text: e?.is?.(ERROR.busy) ? "Settings apply once the dictation ends" : (e?.data?.detail ?? e?.message ?? String(e)) };
    }
    cx.notify();
  }

  /** In journeys: the words the popup shows, as a test checks them (ADR 0018). */
  record() {
    if (!this.journey) return;
    const shown = this.setupFlow
      ? this.setupFlow.words()
      : [
          "Run setup again",
          this.result ? `result:${this.result.text}` : "no result",
          ...(this.result ? ["Copy", "Copy without replacements", "Insert again", "Clear"] : []),
          outcomeNote(this.result?.outcome),
          ...(this.config ? this.recordMic() : []),
          ...this.recordKey(),
          this.config && (this.sessions.length ? "Save disabled" : "Save"),
          // Exactly the footer's lines, as render draws them.
          ...this.footer().flatMap((line) => [line.text, line.action?.label]),
        ].filter(Boolean);
    const text = JSON.stringify(shown);
    if (text === this.recorded) return;
    this.recorded = text;
    setShared(JOURNEY_KEY, { shown });
  }

  /** The footer's lines (lib/footer.js): the last message, and the lock note while a dictation is active. */
  footer() {
    return footerLines({ active: this.sessions.length > 0, config: Boolean(this.config), message: this.message });
  }

  /** The toggle key section's words for journeys: the key, and the free keys while the list is open. */
  recordKey() {
    const k = this.keyWords();
    const out = [`Toggle key: ${k.current}`];
    if (k.blocked) out.push(k.blocked);
    else out.push(k.locked ? "Change disabled" : "Change");
    for (const r of k.rows) {
      out.push(r.label);
      if (r.on) out.push(`on:${r.label}`);
    }
    if (k.none) out.push(k.none);
    return out;
  }

  /** The microphone section's words for journeys: each device listed and which hear something now. */
  recordMic() {
    const m = this.micWords();
    const out = [`microphone:${m.current}`];
    if (this.picker.open) out.push(`levels:${m.levels}`);
    // Whether this popup holds a device test, list open or not, so a journey can check that it stopped.
    if (this.picker.starting || (this.picker.testId && !this.picker.testEnded)) out.push("device test running");
    for (const r of m.rows) {
      out.push(r.label);
      if (r.on) out.push(`on:${r.id}`);
      if (r.heard) out.push(`heard:${r.id}`);
      if (r.detail) out.push(`${r.label}: ${r.detail}`);
    }
    if (m.waiting) out.push(m.waiting);
    if (m.listenAgain) out.push("Listen again");
    return out;
  }

  render(cx) {
    const t = theme();
    const p = props() ?? {};
    // herdr's window size, for where setup's window goes during the practice (lib/practice.js, coachAt).
    try {
      this.viewport = globalThis.window?.viewport_size?.() ?? this.viewport;
    } catch {
      // Not drawn in a window (herdr-app check).
    }
    this.record();
    const heading = (text) => div().pt(14).pb(6).text_size(11.5).font_medium().text_color(t.dim).child(text);
    const button = (id, text, onClick, { primary = false, disabled = false } = {}) =>
      h_flex()
        .id(id)
        .h(28)
        .px(10)
        .items_center()
        .rounded(7)
        .border_1()
        .border_color(primary ? t.solid : t.input)
        .bg(primary ? t.solid : t.raised)
        .text_color(primary ? t.solid_foreground : t.foreground)
        .text_size(12)
        .font_medium()
        .when(disabled, (el) => el.opacity(0.5))
        .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)).on_click((_e, cx) => onClick(cx)))
        .child(text);
    const field = (el) => el.px(8).rounded(7).border_1().border_color(t.input).bg(t.background).text_size(12.5).text_color(t.foreground);
    const choice = (id, label, values, current, set) => {
      const i = Math.max(0, values.findIndex((v) => v.value === current));
      return h_flex()
        .id(id)
        .h(30)
        .px(8)
        .items_center()
        .justify_between()
        .rounded(7)
        .border_1()
        .border_color(t.input)
        .bg(t.background)
        .cursor_pointer()
        .on_click((_e, cx) => {
          set(values[(i + 1) % values.length].value);
          cx.notify();
        })
        .child(div().text_size(12.5).truncate().child(values[i]?.label ?? current ?? label))
        .child(div().text_size(11).text_color(t.dim).child(values.length > 1 ? "Change" : ""));
    };

    // The header and the footer (Save) stay put; the body between them scrolls.
    const root = v_flex()
      .id("hv-popup")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (this.pickerKey(e.key, cx) || this.keyListKey(e.key, cx)) cx.stop_propagation();
        else if (e.key === "escape") {
          closeOverlay(p.overlay);
          cx.stop_propagation();
        } else if (this.setupFlow?.key(e.key, cx)) cx.stop_propagation();
        else if (!this.setupFlow && e.key === "s" && this.handle.is_focused()) {
          this.runSetup(cx);
          cx.stop_propagation();
        }
      })
      .size_full()
      .bg(t.popover)
      .text_color(t.foreground);
    root.child(
      h_flex()
        .flex_none()
        .px(16)
        .pt(16)
        .pb(4)
        .items_center()
        .child(div().flex_1().text_size(15).font_semibold().child("Voice"))
        // Settings: setup can always run again (S).
        .when(!this.setupFlow, (el) =>
          el.child(
            div()
              .id("hv-run-setup")
              .mr(10)
              .px(8)
              .py(3)
              .rounded(6)
              .border_1()
              .border_color(t.input)
              .bg(t.raised)
              .text_size(11.5)
              .cursor_pointer()
              .hover((s) => s.opacity(0.88))
              .on_click((_e, cx) => this.runSetup(cx))
              .child("Run setup again"),
          ),
        )
        .child(div().id("hv-close").text_size(11).text_color(t.dim).cursor_pointer().on_click(() => closeOverlay(p.overlay)).child("Esc")),
    );
    const body = v_flex().id("hv-body").flex_1().min_h(0).px(16).pb(8).overflow_y_scrollbar();
    // Elements are single-use values: the body goes into the root once it is complete, then the footer.
    const finish = (footer) => {
      root.child(body);
      if (footer) root.child(h_flex().id("hv-footer").flex_none().px(16).py(12).gap(8).items_center().justify_end().border_t_1().border_color(t.border).child(footer));
      return root;
    };
    if (this.setupFlow) {
      if (this.setupFlow.window) {
        body.child(this.setupFlow.render(t, cx));
        return finish(this.setupFlow.renderArrow(t));
      }
      body.child(div().pt(4).pb(10).text_size(12).text_color(t.muted).child("Set up voice")).child(this.setupFlow.render(t, cx));
      const settings = button("hv-settings", "Settings", (cx) => this.showSettings(cx));
      // Setup has ended: Done closes it (spec "A clear end to setup").
      if (this.setupFlow.current() !== "done") return finish(settings);
      return finish(h_flex().gap(8).child(settings).child(button("hv-setup-done", "Done", () => this.closeSelf(), { primary: true })));
    }

    body.child(heading("Last result"));
    if (this.result) {
      body
        .child(div().max_h(96).overflow_y_scrollbar().p(8).rounded(7).bg(t.raised).text_size(12.5).whitespace_normal().child(this.result.text))
        .when(Boolean(outcomeNote(this.result.outcome)), (el) => el.child(div().pt(6).text_size(11.5).text_color(t.dim).child(outcomeNote(this.result.outcome))))
        .child(
          h_flex()
            .pt(8)
            .gap(6)
            .flex_wrap()
            .child(button("hv-copy", "Copy", (cx) => this.act(cx, "copy")))
            .child(button("hv-copy-raw", "Copy without replacements", (cx) => this.act(cx, "copy-raw")))
            .child(button("hv-insert", "Insert again", (cx) => this.act(cx, "insert")))
            .child(button("hv-clear", "Clear", (cx) => this.act(cx, "clear"))),
        );
    } else {
      body.child(div().text_size(12.5).text_color(t.muted).child(this.link.client ? "Nothing dictated yet" : "Loading…"));
    }

    // The footer's lines (the last message, the lock note) sit beside Save, so they show wherever the body is
    // scrolled; record() lists the same lines.
    const active = this.sessions.length > 0;
    const color = (level) => ({ error: t.blocked, warning: t.working })[level] ?? t.dim;
    const lines = this.footer();
    const status = h_flex()
      .flex_1()
      .min_w_0()
      .gap(8)
      .items_center()
      .justify_end()
      .when(lines.length > 0, (el) =>
        el.child(
          v_flex()
            .flex_1()
            .min_w_0()
            .gap(2)
            .children(
              lines.map((line, i) =>
                h_flex()
                  .gap(8)
                  .items_center()
                  .child(div().flex_1().min_w_0().text_size(11.5).whitespace_normal().text_color(color(line.level)).child(line.text))
                  .when(Boolean(line.action), (row) => row.child(button(`hv-footer-action-${i}`, line.action.label, (cx) => line.action.run(cx)))),
              ),
            ),
        ),
      );

    // The toggle key needs only keys.json, not Earful: it shows even when Earful's settings could not be loaded.
    const key = this.keyWords();
    const keyRow = h_flex()
      .id("hv-key")
      .h(30)
      .px(8)
      .items_center()
      .justify_between()
      .rounded(7)
      .border_1()
      .border_color(this.keyList.open ? t.accent : t.input)
      .bg(t.background)
      .child(div().text_size(12.5).truncate().child(key.current))
      .when(!key.blocked, (row) =>
        row
          .when(!key.locked, (r) => r.cursor_pointer())
          .on_click((_e, cx) => this.toggleKeyList(cx))
          .child(
            h_flex()
              .gap(6)
              .text_size(11)
              .text_color(t.dim)
              .when(key.locked, (el) => el.opacity(0.5))
              .child(this.keyList.open ? "Close" : "Change")
              .child(div().opacity(0.7).child("K")),
          ),
      );
    const keySection = (el) =>
      el
        .child(heading("Toggle key"))
        .child(keyRow)
        .when(Boolean(key.blocked), (e) => e.child(div().pt(4).text_size(11.5).text_color(t.dim).whitespace_normal().child(key.blocked ?? "")))
        .when(this.keyList.open, (e) =>
          e.child(
            v_flex()
              .pt(6)
              .gap(4)
              .children(
                key.rows.map((r, i) =>
                  h_flex()
                    .id(`hv-key-${i}`)
                    .h(28)
                    .px(8)
                    .gap(8)
                    .items_center()
                    .rounded(7)
                    .border_1()
                    .border_color(r.on ? t.accent : t.input)
                    .cursor_pointer()
                    .on_click((_e, cx) => this.pickKey(r.key, cx))
                    .child(div().flex_1().min_w_0().text_size(12.5).truncate().child(r.label)),
                ),
              )
              .when(Boolean(key.none), (list) => list.child(div().pt(2).text_size(11.5).text_color(t.dim).child(key.none ?? ""))),
          ),
        );
    if (!this.config) {
      keySection(body);
      return finish(lines.length ? status : null);
    }
    const footer = status.child(button("hv-save", "Save", (cx) => this.save(cx), { primary: true, disabled: active }));
    const mic = this.micWords();
    const models = this.models.length ? this.models.map((m) => ({ value: m.id, label: m.id })) : [{ value: this.model, label: this.model }];
    body
      .child(heading("Microphone"))
      .child(
        h_flex()
          .id("hv-device")
          .h(30)
          .px(8)
          .items_center()
          .justify_between()
          .rounded(7)
          .border_1()
          .border_color(this.picker.open ? t.accent : t.input)
          .bg(t.background)
          .cursor_pointer()
          .on_click((_e, cx) => this.togglePicker(cx))
          .child(div().text_size(12.5).truncate().child(mic.current))
          .child(div().text_size(11).text_color(t.dim).child(this.picker.open ? "Close" : "Change")),
      )
      .when(this.picker.open, (el) =>
        el.child(
          v_flex()
            .pt(6)
            .gap(4)
            .children(
              mic.rows.map((r, i) =>
                h_flex()
                  .id(`hv-mic-${i}`)
                  .h(28)
                  .px(8)
                  .gap(8)
                  .items_center()
                  .rounded(7)
                  .border_1()
                  .border_color(r.on ? t.accent : t.input)
                  .cursor_pointer()
                  .on_click((_e, cx) => this.pickDevice(r.id, cx))
                  .child(div().size(8).flex_none().rounded_full().bg(r.id === (this.device ?? "system") ? t.accent : t.border))
                  .child(div().flex_1().min_w_0().text_size(12.5).truncate().child(r.label))
                  .when(Boolean(r.detail), (row) => row.child(div().text_size(11).text_color(t.dim).child(r.detail)))
                  .when(Array.isArray(r.levels), (row) => row.child(levelBars(r.levels, r.heard ? t.done : t.dim))),
              ),
            )
            .when(Boolean(mic.waiting), (list) => list.child(div().pt(2).text_size(11.5).text_color(t.dim).child(mic.waiting)))
            .when(mic.listenAgain, (list) => list.child(h_flex().pt(2).child(button("hv-listen", "Listen again", (cx) => this.listenAgain(cx))))),
        ),
      );
    keySection(body);
    body
      .child(heading("Model"))
      .child(choice("hv-model", "Model", models, this.model, (v) => (this.model = v)))
      .child(heading("Language"))
      .child(field(Input.new(this.language).h(30)))
      .child(heading("Mic"))
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().flex_1().text_size(12.5).child({ shown: "At the bottom right of the terminal area", hidden: "Hidden; the key dictates" }[micIn(layout())] ?? "Not in this layout"))
          .child(
            micIn(layout())
              ? button("hv-remove-mic", "Remove the mic", (cx) => this.removeMic(cx))
              : button("hv-setup", "Set up…", (cx) => {
                  // Setup has its own connection and device test: this one's stops first.
                  this.link.hidePicker();
                  this.setupFlow = new SetupFlow(this);
                  cx.spawn(async (cx) => {
                    await this.setupFlow.load(cx);
                    cx.notify();
                  });
                }),
          ),
      )
      .child(heading("Vocabulary"))
      .child(field(Textarea.new(this.vocabulary).h(64).py(4)))
      .child(heading("Replacement rules"))
      .child(field(Textarea.new(this.rules).h(64).py(4)))
      .child(heading("Recording limit (seconds)"))
      .child(field(Input.new(this.limit).h(30)));
    return finish(footer);
  }
}
