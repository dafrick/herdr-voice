// "Voice: uninstall" (herdr-app-ui spec "Uninstall from the palette", add-uninstall design 5): a dialog that asks
// once, with "Also delete Earful and its speech models?", runs lib/uninstall.js, shows what it removed and what it
// left, and on closing deletes the mod's own folder, a second after its last copy has gone.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, checking, closeOverlay, exec, layouts, notify, openOverlay, props, readTextFile, run, setShared, shared, theme, writeTextFile } from "herdr";
import { dataHome, journeySandbox } from "./lib/earful.js";
import { UNINSTALLING_KEY, keepNote, removeModFolder, renewUninstalling, reportSummary, uninstall } from "./lib/uninstall.js";

/** In journeys the dialog records the words it shows here, for `toShowInMod("herdr-voice/uninstall", ...)`. */
const JOURNEY_KEY = "journey.shown.herdr-voice/uninstall";

/** Opens the uninstall dialog. */
export function openUninstall(journey = false) {
  openOverlay({ mod: "herdr-voice", kind: "dialog", modal: true, width: 460, height: 560, props: { view: "uninstall", journey } });
}

/** `$XDG_CONFIG_HOME`, as Earful resolves it, or null. */
async function configHome() {
  try {
    const r = await exec("sh", ["-c", 'printf %s "${XDG_CONFIG_HOME:-$HOME/.config}"'], { timeout: 5_000 });
    return r.code === 0 && r.stdout ? r.stdout : null;
  } catch {
    return null;
  }
}

/** The `earful` on PATH, or null: the person's, never removed (add-uninstall design 3). */
async function earfulOnPath() {
  try {
    const r = await exec("sh", ["-c", "command -v earful"], { timeout: 5_000 });
    const path = r.code === 0 ? r.stdout.trim() : "";
    return path.startsWith("/") ? path : null;
  } catch {
    return null;
  }
}

/** What the dialog says it removes, before it asks. */
export const WHAT = [
  "The toggle key in keys.json",
  "The layout copies setup made, and their options in settings.json",
  "The mic in your own layouts",
  "Earful's service, if setup installed Earful",
  "herdr-voice itself, last",
];
export const QUESTION = "Also delete Earful and its speech models?";

export class UninstallDialog {
  init(_props, cx) {
    const p = props() ?? {};
    this.overlay = p.overlay;
    /** `ask`, `running`, `done`. */
    this.phase = "ask";
    this.deleteData = false;
    this.step = null;
    this.report = null;
    this.finished = false;
    this.journey = false;
    this.recorded = "";
    /** The earful on PATH, the person's: the note says what yes does to it (keepNote). */
    this.onPath = null;
    this.handle = cx.focus_handle();
    if (checking()) return;
    cx.spawn(async (cx) => {
      this.onPath = await earfulOnPath();
      cx.notify();
    });
    // The lease on "uninstalling" lasts while the dialog is open (lib/uninstall.js).
    cx.timer.every(15_000, () => {
      if (this.phase !== "ask" && !this.finished && !this.abandoned) renewUninstalling(setShared);
    });
    this.handle.focus();
    cx.timer.after(300, () => this.handle.focus());
    if (p.journey === true) {
      cx.spawn(async (cx) => {
        this.journey = await journeySandbox(exec);
        cx.notify();
      });
    }
  }

  start(cx) {
    if (this.phase !== "ask") return;
    this.phase = "running";
    // The mod's windows close from now on (main.js), not once the first step has run.
    renewUninstalling(setShared);
    cx.spawn(async (cx) => {
      const io = {
        appHome,
        layouts,
        readTextFile,
        writeTextFile,
        exec,
        run,
        shared,
        setShared,
        sleep: (ms) => cx.sleep(ms),
        dataHome: () => dataHome(exec),
        configHome,
        earfulOnPath,
      };
      try {
        this.report = await uninstall(io, {
          deleteData: this.deleteData,
          step: (s) => {
            this.step = s;
            cx.notify();
          },
        });
      } catch (e) {
        this.report = { removed: [], kept: [], failed: [`The uninstall stopped: ${e?.message ?? e}`] };
      }
      if (this.abandoned) {
        setShared(UNINSTALLING_KEY, null);
        return;
      }
      this.phase = "done";
      this.handle.focus();
      cx.notify();
    });
  }

  /** Closing once it has run: the report as a notification, then the mod's folder goes (lib/uninstall.js). */
  finish() {
    if (this.phase !== "done" || this.finished) return;
    this.finished = true;
    notify({ title: "herdr-voice is uninstalled", body: reportSummary(this.report), level: this.report.failed.length ? "warning" : "success", timeout: 15_000 });
    removeModFolder({ appHome, exec, setShared });
  }

  close() {
    if (this.phase === "running" && !this.abandoned) {
      // Closed before it ended (herdr closing its dialogs, say): the mod is left as it is, and on (review of #159).
      this.abandoned = true;
      setShared(UNINSTALLING_KEY, null);
      notify({ title: "herdr-voice's uninstall stopped", body: "It stopped before it ended; run “Voice: uninstall” again to finish it.", level: "warning", timeout: 15_000 });
      return;
    }
    this.finish();
  }

  key(key, cx) {
    if (this.phase === "ask") {
      if (key === "enter") this.start(cx);
      else if (key === "y" || key === "n") this.deleteData = key === "y";
      else if (key === "escape") closeOverlay(this.overlay);
      else return false;
      cx.notify();
      return true;
    }
    // While it removes, every key is the dialog's: Esc reaching herdr would close it mid-run (review of #159).
    if (this.phase === "running") return true;
    if (this.phase === "done" && (key === "enter" || key === "escape")) {
      this.finish();
      closeOverlay(this.overlay);
      return true;
    }
    return false;
  }

  /** The words shown, for journeys. */
  words() {
    if (this.phase === "ask") return ["Uninstall herdr-voice", ...WHAT, QUESTION, this.deleteData ? "on:Yes, delete them" : "on:No, keep them", "No, keep them", "Yes, delete them", keepNote(this.onPath), "Uninstall", "Cancel"];
    if (this.phase === "running") return ["Uninstall herdr-voice", `Removing · ${this.step ?? ""}`];
    const r = this.report;
    return ["herdr-voice is uninstalled", ...r.removed.map((x) => `removed:${x}`), ...r.kept.map((x) => `kept:${x}`), ...r.failed.map((x) => `failed:${x}`), "Close"];
  }

  record() {
    if (!this.journey) return;
    const shown = this.words();
    const text = JSON.stringify(shown);
    if (text === this.recorded) return;
    this.recorded = text;
    setShared(JOURNEY_KEY, { shown });
  }

  render(cx) {
    const t = theme();
    this.record();
    const button = (id, label, onClick, { primary = false, key = null } = {}) =>
      h_flex()
        .id(id)
        .h(28)
        .px(10)
        .gap(6)
        .items_center()
        .rounded(7)
        .border_1()
        .border_color(primary ? t.solid : t.input)
        .bg(primary ? t.solid : t.raised)
        .text_color(primary ? t.solid_foreground : t.foreground)
        .text_size(12)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.opacity(0.88))
        .on_click((_e, cx) => {
          onClick(cx);
          cx.notify();
        })
        .child(label)
        .when(Boolean(key), (el) => el.child(div().text_size(10.5).opacity(0.7).child(key ?? "")));
    const choice = (id, label, on, value) =>
      h_flex()
        .id(id)
        .h(30)
        .px(8)
        .gap(8)
        .items_center()
        .rounded(7)
        .border_1()
        .border_color(on ? t.accent : t.input)
        .cursor_pointer()
        .on_click((_e, cx) => {
          this.deleteData = value;
          cx.notify();
        })
        .child(div().size(8).rounded_full().bg(on ? t.accent : t.border))
        .child(div().flex_1().text_size(12.5).child(label))
        .child(div().text_size(11).text_color(t.dim).child(value ? "Y" : "N"));
    const line = (text, color = t.foreground) => div().text_size(12.5).text_color(color).whitespace_normal().child(text);
    const root = v_flex()
      .id("hv-uninstall")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (this.key(String(e.key).toLowerCase(), cx)) cx.stop_propagation();
      })
      .size_full()
      .bg(t.popover)
      .text_color(t.foreground);
    const done = this.phase === "done";
    root.child(
      h_flex()
        .flex_none()
        .px(16)
        .pt(16)
        .pb(8)
        .child(div().flex_1().text_size(15).font_semibold().child(done ? "herdr-voice is uninstalled" : "Uninstall herdr-voice")),
    );
    const body = v_flex().id("hv-uninstall-body").flex_1().min_h(0).px(16).pb(8).gap(8).overflow_y_scrollbar();
    let footer;
    if (this.phase === "ask") {
      body.child(line("This removes what setup added:", t.muted));
      body.child(v_flex().gap(4).pl(8).children(WHAT.map((w) => line(`· ${w}`))));
      body.child(div().pt(8).text_size(13).font_medium().child(QUESTION));
      body.child(choice("hv-keep-data", "No, keep them", !this.deleteData, false));
      body.child(choice("hv-delete-data", "Yes, delete them", this.deleteData, true));
      body.child(line(keepNote(this.onPath), t.muted));
      footer = h_flex()
        .gap(8)
        .child(button("hv-uninstall-cancel", "Cancel", () => closeOverlay(this.overlay), { key: "Esc" }))
        .child(button("hv-uninstall-go", "Uninstall", (cx) => this.start(cx), { primary: true, key: "Enter" }));
    } else if (this.phase === "running") {
      body.child(line(`Removing · ${this.step ?? ""}`, t.muted));
    } else {
      const r = this.report;
      if (r.removed.length) {
        body.child(line("Removed:", t.muted));
        body.child(v_flex().gap(4).pl(8).children(r.removed.map((x) => line(`· ${x}`))));
      } else body.child(line("Nothing of herdr-voice was left to remove but the mod itself.", t.muted));
      if (r.kept.length) {
        body.child(div().pt(6).child(line("Left in place:", t.muted)));
        body.child(v_flex().gap(4).pl(8).children(r.kept.map((x) => line(`· ${x}`))));
      }
      if (r.failed.length) {
        body.child(div().pt(6).child(line("To do by hand:", t.blocked)));
        body.child(v_flex().gap(4).pl(8).children(r.failed.map((x) => line(`· ${x}`, t.blocked))));
      }
      body.child(div().pt(6).child(line("Closing this removes herdr-voice itself.", t.muted)));
      footer = button(
        "hv-uninstall-close",
        "Close",
        () => {
          this.finish();
          closeOverlay(this.overlay);
        },
        { primary: true, key: "Enter" },
      );
    }
    root.child(body);
    if (footer) root.child(h_flex().id("hv-uninstall-footer").flex_none().px(16).py(12).gap(8).items_center().justify_end().border_t_1().border_color(t.border).child(footer));
    return root;
  }
}
