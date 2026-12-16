// The herdr-voice popup (spec "Result and settings popup"): the last result with its actions, then the settings
// Earful keeps (microphone, model, language, vocabulary, replacement rules, recording limit) and the toggle key.
// Settings are saved on request through `config.set` and apply to the next dictation; while a dictation is active
// the save button is disabled and says why. It has its own connection to Earful while it is open.
//
// Opened at "setup" (from the mic's setup badge, or from the palette before setup has ended) it shows setup instead
// (setup.js): install, model, key, mic and practice. The palette opens it with `mod.open`, which needs no copy of
// the mod in the layout, so setup can start before the mic is placed.
import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { WebSocket } from "websocket";
import { checking, closeOverlay, exec, keys, layout, nextCommand, props, run, setShared, shared, theme } from "herdr";
import { connectEarful, journeySandbox, resolveEarful } from "./lib/earful.js";
import { ERROR, EVENT, OUTCOME, REASON, SINK, TOPIC } from "./lib/known.js";
import { isCopy, micIn, withoutMic } from "./lib/placement.js";
import { SETUP_DONE_KEY, SetupFlow } from "./setup.js";
import { HEARTBEAT_MS } from "./lib/leader.js";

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
    this.setupFlow = this.section === "setup" ? new SetupFlow(this) : null;
    this.client = null;
    this.result = null;
    this.config = null;
    this.devices = [];
    this.models = [];
    this.sessions = [];
    this.message = null;
    this.vocabulary = TextareaState.new({ placeholder: "One term per line", rows: 3 });
    this.rules = TextareaState.new({ placeholder: "from = to, one per line", rows: 3 });
    this.language = InputState.new({ placeholder: "auto" });
    this.limit = InputState.new({ placeholder: "seconds" });
    this.journey = false;
    this.recorded = "";
    this.handle = cx.focus_handle();
    if (checking()) return;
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
    // While setup's practice runs, the toggle key comes here (the mic leaves it to the popup, lib/leader.js).
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "toggle" && this.setupFlow?.practiceActive()) await this.setupFlow.togglePractice(cx);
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

  async close() {
    this.setupFlow?.close();
    this.client?.close();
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
      const { client } = await connectEarful({
        exec,
        connect: (url) => WebSocket.connect(url),
        bin: found.bin,
        sleep: (ms) => cx.sleep(ms),
        // Only the state: the popup disables Save while a dictation is active, and needs no levels or results.
        topics: [TOPIC.state],
        spawn: (client) =>
          cx.spawn(async (cx) => {
            client.on(EVENT["event.state"], (state) => {
              this.sessions = state?.sessions ?? [];
              cx.notify();
            });
            await client.run();
          }),
      });
      this.client = client;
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
    const c = this.client;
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
    if (!this.client || this.sessions.length) return;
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
      this.setConfig(await this.client.call("config.set", { patch }));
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
          this.result ? `result:${this.result.text}` : "no result",
          ...(this.result ? ["Copy", "Copy without replacements", "Insert again", "Clear"] : []),
          outcomeNote(this.result?.outcome),
          this.config && (this.sessions.length ? "Save disabled" : "Save"),
          this.message?.text,
        ].filter(Boolean);
    const text = JSON.stringify(shown);
    if (text === this.recorded) return;
    this.recorded = text;
    setShared(JOURNEY_KEY, { shown });
  }

  render() {
    const t = theme();
    const p = props() ?? {};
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

    const root = v_flex()
      .id("hv-popup")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeOverlay(p.overlay);
          cx.stop_propagation();
        } else if (this.setupFlow?.key(e.key, cx)) cx.stop_propagation();
      })
      .size_full()
      .p(16)
      .bg(t.popover)
      .text_color(t.foreground)
      .overflow_y_scrollbar();
    root.child(
      h_flex()
        .items_center()
        .child(div().flex_1().text_size(15).font_semibold().child("Dictation"))
        .child(div().id("hv-close").text_size(11).text_color(t.dim).cursor_pointer().on_click(() => closeOverlay(p.overlay)).child("Esc")),
    );
    if (this.setupFlow) {
      root.child(div().pt(4).pb(10).text_size(12).text_color(t.muted).child("Set up dictation")).child(this.setupFlow.render(t));
      root.child(
        h_flex()
          .pt(14)
          .gap(8)
          .justify_end()
          .child(button("hv-settings", "Settings", (cx) => this.showSettings(cx))),
      );
      return root;
    }
    if (this.message) {
      const color = { error: t.blocked, warning: t.working }[this.message.level] ?? t.muted;
      root.child(div().pt(8).text_size(12).text_color(color).child(this.message.text));
    }

    root.child(heading("Last result"));
    if (this.result) {
      root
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
      root.child(div().text_size(12.5).text_color(t.muted).child(this.client ? "Nothing dictated yet" : "Loading…"));
    }

    if (!this.config) return root;
    const active = this.sessions.length > 0;
    const devices = [{ value: "system", label: "System default" }, ...this.devices.map((d) => ({ value: d.name, label: d.name }))];
    const models = this.models.length ? this.models.map((m) => ({ value: m.id, label: m.id })) : [{ value: this.model, label: this.model }];
    const toggleKey = keys().find((k) => k.action === "herdr-voice.toggle")?.keys ?? "not bound";
    root
      .child(heading("Microphone"))
      .child(choice("hv-device", "Microphone", devices, this.device, (v) => (this.device = v)))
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
                  this.setupFlow = new SetupFlow(this);
                  cx.spawn(async (cx) => {
                    await this.setupFlow.load(cx);
                    cx.notify();
                  });
                }),
          ),
      )
      .child(heading("Toggle key"))
      .child(div().text_size(12.5).child(toggleKey).child(div().text_size(11).text_color(t.dim).child("Change it in keys.json")))
      .child(heading("Vocabulary"))
      .child(field(Textarea.new(this.vocabulary).h(64).py(4)))
      .child(heading("Replacement rules"))
      .child(field(Textarea.new(this.rules).h(64).py(4)))
      .child(heading("Recording limit (seconds)"))
      .child(field(Input.new(this.limit).h(30)))
      .child(
        h_flex()
          .pt(14)
          .gap(8)
          .items_center()
          .justify_end()
          .when(active, (el) => el.child(div().flex_1().text_size(11.5).text_color(t.dim).child("Settings apply once the dictation ends")))
          .child(button("hv-save", "Save", (cx) => this.save(cx), { primary: true, disabled: active })),
      );
    return root;
  }
}
