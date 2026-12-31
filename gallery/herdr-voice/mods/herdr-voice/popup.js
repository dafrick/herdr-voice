// The herdr-voice popup (spec "Result and settings popup"): the last result with its actions, then the settings
// Earful keeps (microphone, model, language, vocabulary, replacement rules, recording limit) and the toggle key.
// Settings are saved on request through `config.set` and apply to the next dictation; while a dictation is active
// the save button is disabled and says why, and while nothing is unsaved it is off. Save stays at the bottom while
// the settings above it scroll. The microphone and the toggle key are saved at once when picked. Closing it with
// unsaved settings asks "Save changes?" first (design 22). It has its own connection to Earful while it is open.
//
// Opened at "setup" (from the mic's setup badge, or from the palette's "Voice: setup") it shows setup instead
// (setup.js): install, model, key, mic and practice. The palette opens it with `mod.open`, which needs no copy of
// the mod in the layout, so setup can start before the mic is placed.
import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { WebSocket } from "websocket";
import { appHome, checking, closeOverlay, exec, focused, keys, layout, nextCommand, openOverlay, props, readTextFile, setShared, settings, shared, theme, writeTextFile } from "herdr";
import { Reconnects, connectEarful, dataHome, helloTime, loadSettings, reconnectAfterDrop, resolveEarful, restartService, serviceHas, serviceState, setupMessage, unreachableDetail, withReconnect } from "./lib/earful.js";
import { JOURNEY } from "./lib/journey.js";
import { EarfulUpdate, lockPath, parseLock, stopService, updateOffer } from "./lib/install.js";
import { CONNECTION_CLOSED } from "./lib/rpc.js";
import { ERROR, EVENT, NOTE, OUTCOME, REASON, TOPIC } from "./lib/known.js";
import { NOTICE, PlacementError, micIn, placeMic } from "./lib/placement.js";
import { insertAgain } from "./lib/result.js";
import { COACH, coachAt } from "./lib/practice.js";
import { SETUP_DONE_KEY, SetupFlow, levelBars, newHoldId, openListener, placementIO, recordInstall } from "./setup.js";
import { PickerConnection, pickerKeyAction } from "./lib/devicetest.js";
import { LEVELS_MS, Redraw } from "./lib/redraw.js";
import { HEARTBEAT_MS, POPUP_OPEN_KEY, PRACTICE_KEY, PRACTICE_MS, popupLease, popupLeaseLow } from "./lib/leader.js";
import { KeyError, keyChoices, keyErrorText, keyLabel, writeToggleKey } from "./lib/keys.js";
import { footerLines } from "./lib/footer.js";
import { downloadFailure } from "./lib/practice.js";
import { BACKEND_CHOICES, GPU_FALLBACK, NO_GPU_SUPPORT, afterGpuFallback, backendToSave, fellBack, gpuSupport, FLASH_MS, FOOTER_MS, afterAnswer, backendApplied, backendName, buttonLabel, clearChoices, clearName, closeQuestion, languageChoices, limitError, languageName, modelChoices, questionLines, rulesToText, saveErrorText, textToRules, textToVocabulary, unsavedChanges, withClear } from "./lib/settings.js";

/** In journeys the popup records the words it shows here, for `expect(herdr).toShowInMod("herdr-voice/popup", ...)`. */
const JOURNEY_KEY = "journey.shown.herdr-voice/popup";

/**
 * What the footer says when the connection dropped after Save or Insert again was sent, so the mod can't tell whether
 * it happened (#47 review). Never "Couldn't reach Earful": the request did reach it.
 */
/** `downloadSentOn` while the download pickModel asked for waits for a connection to go out on. */
const UNSENT = Symbol("unsent");

/** The heading over what went wrong, when the popup was opened from a failure's Show (#243). */
const FAILURE_HEADING = "What went wrong";

const UNCONFIRMED = {
  save: "Couldn't confirm the save: check the settings and try again",
  insert: "Couldn't confirm the insert: check the pane before you insert again",
};

/** Why the last result was not inserted, for the popup (ADR 0012: the reason is shown on request). */
export function outcomeNote(outcome) {
  const gpu = (outcome?.notes ?? []).some((n) => n.code === NOTE.gpu_fallback) ? GPU_FALLBACK : null;
  const other = deliveryNote(outcome);
  return other && gpu ? `${other}. ${gpu}` : (other ?? gpu);
}

/** Why the last result was not inserted, if it was not. */
function deliveryNote(outcome) {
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
    // From `mod.open` (the palette's "Voice: setup") there is no section: setup, before setup has ended and after it,
    // as "Run setup again" (lib/palette.js, add-uninstall design 6).
    // After setup has ended it shows the steps again, as "Run setup again" does, but setup has ended until the person
    // runs a step there (SetupFlow rerun): Esc changes nothing.
    const fromPalette = p.section === undefined && p.view === undefined;
    this.section = p.section ?? (fromPalette ? "setup" : "result");
    // "practice": setup's window by the mic, opened by "Try it" (setup.js).
    // `hold`: the hold on the toggle key the view that opened this one took for it (tryIt, backToSetup).
    const rerun = fromPalette && shared(SETUP_DONE_KEY) === true;
    this.setupFlow = this.section === "setup" || this.section === "practice" ? new SetupFlow(this, { window: this.section === "practice", holdId: p.hold ?? null, rerun }) : null;
    this.result = null;
    // What went wrong in the dictation whose Show opened the popup (#243): the note's words and Earful's detail.
    this.failure = typeof p.failure?.title === "string" && typeof p.failure?.detail === "string" ? { title: p.failure.title, detail: p.failure.detail } : null;
    this.config = null;
    this.devices = [];
    // The connection to Earful, and the microphone list with a live level per device while it is open (spec
    // "Choosing a microphone").
    // A connection that closes by itself (Earful stopped, or herdr-app dropped the mod as a slow reader, #47) is let
    // go; the popup connects again by itself, waiting longer after each drop, and offers Retry when Earful stopped or
    // the connections keep closing before they work (afterDrop).
    this.link = new PickerConnection({ onDrop: () => (this.dropped = true) });
    this.reconnects = new Reconnects();
    /** The connection that last loaded the settings: one that dropped later had worked (Reconnects). */
    this.loadedClient = null;
    this.levelsRedraw = new Redraw(LEVELS_MS);
    this.dropped = false;
    /** Connecting and loading the settings now. */
    this.loading = null;
    this.picker = this.link.picker;
    this.call = this.link.call;
    this.models = [];
    this.sessions = [];
    /** The Earful in use (`resolveEarful`), the version its service reported, the lock, and an update (lib/install.js). */
    this.found = null;
    this.service = null;
    this.lock = null;
    this.update = new EarfulUpdate();
    // The toggle key's list of free keys (spec "Change the key"): open or not, and the one the arrow keys are on.
    this.keyList = { open: false, highlight: null };
    // The language and model lists, the same way (design 22).
    this.languageList = { open: false, highlight: null };
    this.modelList = { open: false, highlight: null };
    // How soon Earful clears what it copied (`clipboard_clear_s`), the same way; null when the service has no such
    // setting (an older Earful still running).
    this.clearList = { open: false, highlight: null };
    this.clearS = null;
    // "Run on" (`backend`, add-backend-setting design 6), the same way; null with an Earful without it.
    this.backendList = { open: false, highlight: null };
    this.backendChoice = null;
    /** What the connected Earful runs on (`hello`'s `backend`), and what it can run on (`backends`). */
    this.running = null;
    this.backends = null;
    /** After a Save that changed `backend`: "restarting" while Earful restarts, "pending" while it waits to. */
    this.backendStep = null;
    /** The outcome whose `gpu_fallback` note the popup has acted on (afterGpuFallback). */
    this.fallbackSeen = null;
    /** The protocol the connected Earful reported in `hello`. */
    this.protocol = null;
    this.languageCode = "auto";
    /** A model being downloaded from the list: `{id, state, received, total}`, or null. */
    this.download = null;
    /** The connection `download` was asked for on (pickModel): a new connection asks again (connectAndLoad). */
    this.downloadSentOn = null;
    /** What closing asks now (design 22): `save`, `download`, or null. */
    this.confirm = null;
    /** What asked it, and what an answer other than Keep editing goes on to: "close", or "setup" (Run setup again). */
    this.then = "close";
    /** Closing on purpose (Save or Discard from "Save changes?"): close() then asks nothing. */
    this.leaving = false;
    /** The button that just worked and says so ("Copied ✓"), or null. */
    this.flashed = null;
    /** From a close that would have lost unsaved settings: the values to restore, and ask again. */
    this.draft = p.draft ?? null;
    this.message = null;
    this.vocabulary = TextareaState.new({ placeholder: "One term per line", rows: 3 });
    this.rules = TextareaState.new({ placeholder: "from = to, one per line", rows: 3 });
    this.limit = InputState.new({ placeholder: "seconds" });
    // Enter in the recording limit saves, as it does where the popup has the keyboard (the text areas keep Enter
    // for new lines).
    this.limit.on("submit", (_e, cx) => this.run(cx, (cx) => this.save(cx)));
    this.journey = false;
    this.recorded = "";
    this.handle = cx.focus_handle();
    if (checking()) return;
    this.overlay = p.overlay ?? null;
    this.renewOpen();
    // Until setup has ended, a kept empty window answers the mod's commands where no mic runs yet, so "Voice:
    // settings" and the others open setup instead of herdr's error (add-uninstall design 6, main.js Listener).
    if (shared(SETUP_DONE_KEY) !== true) openListener(p.journey === true);
    // From a layout's listener (a layout said "Not here" to, main.js Listener): 0.1.4's note, with the way back.
    if (p.noMic === true) {
      this.message = { level: "info", text: "This layout has no mic, so dictation can't start here", action: { label: "Add the mic", run: (cx) => this.placeMic(cx, { hidden: false }) } };
    }
    // Setup holds the toggle key from its first moment, so the key never types into the terminal under it.
    this.setupFlow?.holdKey();
    // Setup answers keys (Enter, S, arrows), so the dialog takes the keyboard.
    this.handle.focus();
    cx.timer.after(300, () => this.handle.focus());
    // The popup also opens through `mod.open`, which passes no props, so here the journeys' copy of the mod alone
    // turns recording on (lib/journey.js); it only records words and holds nothing.
    this.journey = JOURNEY;
    // Setup's hold on the toggle key lasts while the popup runs (lib/leader.js, PRACTICE_MS).
    cx.timer.every(HEARTBEAT_MS, () => {
      this.setupFlow?.renewHold();
      this.renewOpen();
    });
    // Commands reach the popup too; the mic acts on them, also for setup's practice (main.js). At the practice step
    // the setup dialog that holds the key takes the toggle key as "Try it".
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        const s = this.setupFlow;
        if (command === "toggle" && s && !s.window && s.loaded && s.current() === "practice" && shared(PRACTICE_KEY)?.by === s.holdId) this.tryIt(cx);
        // Journeys hold "Copied ✓" and the like until the step that asserted them ends, as the mic holds its forms.
        // A footer confirmation stays in journeys: releases meant for the mic reach the popup too.
        if (command === "journey-release" && this.journey) this.flashed = null;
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
    const at = coachAt(this.viewport, { mic, zoom: Number(settings()?.zoom) || 1 });
    const size = at ? { width: at.width, height: at.height } : COACH;
    this.handOff({ section: "practice", window: true }, { kind: "window", ...size, ...(at ? { at: { x: at.x, y: at.y } } : {}) });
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
    // Setup takes the popup's place: unsaved settings or a download under way are asked about first (design 22).
    const ask = this.question();
    if (ask) return this.ask(ask, cx, { then: "setup" });
    this.startSetup(cx);
  }

  /** Setup takes the popup's place, nothing left to ask. */
  startSetup(cx) {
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

  /**
   * "Remove the mic" (`hidden`) and "Add the mic": setup's placement (lib/placement.js). Removing leaves the hidden
   * copy, so the key still has a copy to answer it; on a built-in layout, adding makes our copy first (design 22).
   */
  placeMic(cx, { hidden }) {
    this.message = null;
    cx.spawn(async (cx) => {
      try {
        // The hidden copy says once, after the settings close, that the key still dictates (design 24).
        await placeMic(placementIO((ms) => cx.sleep(ms)), { hidden, notice: hidden ? NOTICE.removed : null, journey: this.journey });
        // It takes effect at once, so Save has nothing to do: the footer says it worked, for a few seconds.
        this.flashMessage({ level: "info", text: hidden ? "Mic removed ✓ · the key still dictates" : "Mic added ✓" }, cx);
      } catch (e) {
        console.error(`herdr-voice: couldn't change the layout: ${e?.message ?? e}`);
        // The mod's own reasons are plain words; herdr's are not shown.
        this.message = { level: "error", text: e instanceof PlacementError ? `Couldn't change the layout: ${e.message}` : "Couldn't change the layout; try again" };
      }
      cx.notify();
    });
  }

  /** The settings that wait for Save, as the popup holds them now. */
  fields() {
    return { model: this.model, language: this.languageCode, vocabulary: this.vocabulary.value(), rules: this.rules.value(), limit: this.limit.value(), clear: this.clearShown() ? this.clearS : undefined, backend: this.backendChoosable() ? this.backendChoice : undefined };
  }

  /** Whether settings wait for Save (the microphone and the key never do: they are saved at once). */
  unsaved() {
    return unsavedChanges(this.config, this.fields());
  }

  /** What closing asks first: `save`, `download` or null (lib/settings.js). */
  question() {
    return closeQuestion({ unsaved: this.unsaved(), download: this.download });
  }

  /** The close button: closes, or asks first while settings are unsaved or a model downloads. */
  requestClose(cx) {
    const ask = this.question();
    if (!ask) return this.leave();
    this.ask(ask, cx);
  }

  /** Asks `question` in the footer. The popup takes the keyboard, so D and Enter never reach a text field. */
  ask(question, cx, { then = "close" } = {}) {
    this.confirm = question;
    this.then = then;
    this.languageList.open = false;
    this.modelList.open = false;
    this.clearList.open = false;
    this.backendList.open = false;
    this.handle.focus();
    cx.notify();
  }

  /** Closes the popup on purpose: nothing is asked again, and a download it started stops. */
  leave() {
    this.leaving = true;
    this.cancelDownload();
    closeOverlay((props() ?? {}).overlay);
  }

  /**
   * The question answered: `save`, `discard`, `stop` (the download) or `keep` (editing). Other than Keep editing, it
   * goes on to what asked: closing, or setup for "Run setup again"; either stops a download under way.
   */
  answer(choice, cx) {
    const { save, go } = afterAnswer(choice, { then: this.then });
    this.confirm = null;
    this.then = "close";
    const proceed = (cx) => {
      if (go === "close") return this.leave();
      this.cancelDownload(cx);
      this.startSetup(cx);
    };
    if (go && !save) proceed(cx);
    if (go && save) {
      cx.spawn(async (cx) => {
        if (await this.save(cx)) proceed(cx);
        cx.notify();
      });
    }
    cx.notify();
  }

  /** Stops the model download this popup started (`models.cancel`), as setup's Cancel does. */
  cancelDownload(cx) {
    const d = this.download;
    if (!d) return;
    this.download = null;
    if (!cx) {
      this.link.client?.call("models.cancel", { id: d.id }).catch(() => {});
      return;
    }
    // Asked for while the popup connects again, it waits for the connection; cancelling twice does no harm (#47 review).
    cx.spawn(async (cx) => {
      await withReconnect(() => this.client(cx), (c) => c.call("models.cancel", { id: d.id }), { sleep: (ms) => cx.sleep(ms) }).catch(() => {});
    });
    cx.notify();
  }

  /** A button worked: it says so for about 1.5 s (in journeys, until the step ends). */
  flash(id, cx) {
    this.flashed = id;
    // The timer runs in journeys too, so they use `cx` as a person's popup does; there the label stays until the
    // step that asserted it releases it.
    cx.timer.after(FLASH_MS, (cx) => {
      if (!this.journey && this.flashed === id) this.flashed = null;
      cx.notify();
    });
  }

  /**
   * Runs `body` with a `cx` that stays valid across its awaits, then redraws. A handler's own `cx` ends with the
   * handler: kept across an await, herdr throws "cx is no longer valid" (rc.2's error after Save).
   */
  run(cx, body) {
    cx.spawn(async (cx) => {
      try {
        await body(cx);
      } catch (e) {
        // Never herdr's or the protocol's own words: those go to the log.
        console.error(`herdr-voice: ${e?.message ?? e}`);
        this.message = { level: "error", text: "Something went wrong; try again" };
      }
      cx.notify();
    });
  }

  /** Shows `message` in the footer for a few seconds (FOOTER_MS), unless another replaces it meanwhile. */
  flashMessage(message, cx) {
    const shown = { ...message, flash: true };
    this.message = shown;
    cx.timer.after(FOOTER_MS, (cx) => {
      if (!this.journey && this.message === shown) this.message = null;
      cx.notify();
    });
  }

  /**
   * Opens or closes the language list (`which` = "languageList"), the model list ("modelList"), the clear list
   * ("clearList") or the "Run on" list ("backendList").
   */
  toggleList(which, cx) {
    this.handle.focus();
    // While a model downloads, the model row shows its progress and Cancel, not the list.
    const open = !this[which].open && !(which === "modelList" && this.download);
    this.languageList.open = false;
    this.modelList.open = false;
    this.clearList.open = false;
    this.backendList.open = false;
    this.keyList = { open: false, highlight: null };
    this[which] = { open, highlight: null };
    if (open && this.picker.open) {
      cx.spawn(async (cx) => {
        await this.link.hidePicker();
        cx.notify();
      });
    }
    cx.notify();
  }

  /** The language list's rows, with the one the arrow keys are on. */
  languageRows() {
    const on = this.languageList.highlight ?? this.languageCode;
    return languageChoices().map((r) => ({ ...r, on: r.value === on }));
  }

  /** The model list's rows, with the one the arrow keys are on. */
  modelRows() {
    const on = this.modelList.highlight ?? this.model;
    return modelChoices(this.models).map((r) => ({ ...r, on: r.value === on }));
  }

  /** Whether the connected Earful has the clear setting, so the popup shows it. */
  clearShown() {
    return serviceHas(this.protocol, "clipboard_clear_s") && typeof this.clearS === "number";
  }

  /** The clear list's rows, with the one the arrow keys are on. */
  clearRows() {
    const on = this.clearList.highlight ?? this.clearS;
    return clearChoices(this.clearS).map((r) => ({ ...r, on: r.value === on }));
  }

  pickClear(seconds, cx) {
    this.clearS = seconds;
    this.clearList = { open: false, highlight: null };
    cx.notify();
  }

  /** Whether the connected Earful has the `backend` setting, so the popup shows "Run on". */
  backendShown() {
    return serviceHas(this.protocol, "backend") && typeof this.backendChoice === "string";
  }

  /**
   * Whether "Run on" offers a choice: only with GPU support (`hello`'s `backends`). Without it the popup shows
   * NO_GPU_SUPPORT and sends no `backend` (review of #132).
   */
  backendChoosable() {
    return this.backendShown() && gpuSupport(this.backends);
  }

  /** The "Run on" list's rows, with the one the arrow keys are on. */
  backendRows() {
    const on = this.backendList.highlight ?? this.backendChoice;
    return BACKEND_CHOICES.map((r) => ({ ...r, on: r.value === on }));
  }

  pickBackend(value, cx) {
    this.backendChoice = value;
    this.backendList = { open: false, highlight: null };
    cx.notify();
  }

  /** The line under "Run on" (lib/settings.js `backendApplied`). */
  backendLine() {
    const selected = this.models.find((m) => m.selected && !m.companion);
    return backendApplied({ running: this.running, restarting: this.backendStep === "restarting", pending: this.backendStep === "pending", cpuOnly: selected?.cpu_only ? selected.id : null });
  }

  /**
   * After a Save that changed `backend`: Earful picks its build when it starts, so it is stopped and the popup
   * connects again as after any drop, which starts it (lib/earful.js `restartService`, add-backend-setting design 4).
   * When it does not come back, the footer says "Couldn't reach Earful" with Retry, as after any drop. Save is
   * refused during a dictation; one another client started since keeps the old service until it ends ("pending"),
   * and that drop then connects again at once.
   */
  async restartForBackend(cx) {
    const bin = this.found?.bin;
    if (!bin) return;
    const stop = await restartService({
      stop: () => stopService(exec, bin),
      step: (step) => {
        this.backendStep = step;
        cx.notify();
      },
      reconnect: () => {
        this.link.drop();
        this.service = null;
        this.running = null;
        return this.afterDrop(cx, { handover: true, connectedAt: this.connectedAt, worked: true });
      },
    });
    if (stop === "stopping") this.handover = true;
    cx.notify();
  }

  /** The delay after which what Earful copies now is cleared, as saved (0: it stays). */
  savedClear() {
    return serviceHas(this.protocol, "clipboard_clear_s") ? (this.config?.clipboard_clear_s ?? 0) : 0;
  }

  pickLanguage(code, cx) {
    this.languageCode = code;
    this.languageList = { open: false, highlight: null };
    cx.notify();
  }

  /**
   * Picks a model: an installed one waits for Save; one that is not installed is downloaded at once, checked and
   * selected by Earful (`models.install`), as setup does, but not during a dictation (settings are locked then) and
   * not while another download runs.
   */
  pickModel(id, cx) {
    this.modelList = { open: false, highlight: null };
    if (this.download) return;
    const model = this.models.find((m) => m.id === id);
    if (!model || model.installed) {
      this.model = id;
      cx.notify();
      return;
    }
    if (this.sessions.length) {
      this.message = { level: "info", text: "The model can change once the dictation ends" };
      cx.notify();
      return;
    }
    this.message = null;
    this.download = { id, state: "downloading", received: 0, total: model.size_bytes ?? 0 };
    // Not sent yet: the connection it waits for does not ask for it as well (connectAndLoad).
    this.downloadSentOn = UNSENT;
    cx.spawn(async (cx) => {
      try {
        // Asked for while the popup connects again: it waits for the connection (#47 review). Sent twice it could
        // start the download twice, so again only when it was never sent.
        const sent = await withReconnect(() => this.client(cx), (c) => ((this.downloadSentOn = c), c.call("models.install", { id })), { repeatable: false, sleep: (ms) => cx.sleep(ms) });
        if (sent === null && this.download?.id === id) this.download = null;
      } catch (e) {
        // Sent, then the connection dropped: Earful downloads on. Its progress comes on the new connection, and the
        // model list read there says when it is installed (connectAndLoad).
        if (e?.code === CONNECTION_CLOSED) return cx.notify();
        this.download = null;
        this.message = { level: "error", text: e?.is?.(ERROR.busy) ? "The model can change once the dictation ends" : `Couldn't download ${id}. ${downloadFailure(e?.message).advice}` };
      }
      cx.notify();
    });
    cx.notify();
  }

  /**
   * A download on screen that the new connection's model list does not show installed: it may run on, or have
   * failed while no connection heard of it, and Earful keeps no failure to read back (#69 review). Asking again
   * settles it: Earful's install does nothing while the download runs, and starts an ended one again; either way
   * its progress, and a failure, come on this connection.
   */
  async askAgain(client, id) {
    this.downloadSentOn = client;
    try {
      await client.call("models.install", { id });
    } catch (e) {
      // Dropped again: the next connection asks.
      if (e?.code === CONNECTION_CLOSED || this.download?.id !== id) return;
      this.download = null;
      if (this.confirm === "download") this.confirm = null;
      this.message = { level: "error", text: e?.is?.(ERROR.busy) ? "The model can change once the dictation ends" : `Couldn't download ${id}. ${downloadFailure(e?.message).advice}` };
    }
  }

  /** `event.models`: the download's progress; once installed, Earful has selected the model. */
  onModels(p, cx) {
    if (!this.download || p?.id !== this.download.id) return;
    // A popup opened again subscribes anew, and may first hear an older progress: the shown one never goes back.
    const received = p.state === this.download.state ? Math.max(this.download.received ?? 0, p.received_bytes ?? 0) : p.received_bytes;
    this.download = { id: p.id, state: p.state, received, total: p.total_bytes || this.download.total };
    if (p.state !== "installed" && p.state !== "failed" && p.state !== "cancelled") return;
    const id = p.id;
    this.download = null;
    if (this.confirm === "download") this.confirm = null;
    if (p.state === "failed") {
      console.error(`herdr-voice: the download of ${id} failed: ${p.detail ?? "no detail"}`);
      this.message = { level: "error", text: `Couldn't download ${id}. ${downloadFailure(p.detail).advice}` };
      return;
    }
    cx.spawn(async (cx) => {
      try {
        const [models, config] = await Promise.all([this.link.client.call("models.list", {}), this.link.client.call("config.get", {})]);
        this.models = models ?? [];
        // Only the model changed: the other fields keep what the person typed.
        if (this.config) this.config.model = config.model;
        this.model = config.model;
      } catch (e) {
        console.error(`herdr-voice: couldn't reload the models: ${e?.message ?? e}`);
        this.message = { level: "error", text: "Couldn't reach Earful" };
      }
      cx.notify();
    });
  }

  /** Download progress, as setup words it. */
  downloadText() {
    const d = this.download;
    if (!d) return null;
    return d.state === "verifying" ? `Verifying ${d.id}…` : `Downloading ${d.id} · ${d.total ? Math.floor((100 * d.received) / d.total) : 0}%`;
  }

  /**
   * The question on closing ("Save changes?": Enter saves, D discards; "Stop downloading?": Enter stops), the
   * language and model lists (↑/↓, Enter, Esc closes the list), and the popup's own keys: G the language list, M the
   * model list, C copy (or, while a model downloads, cancel it), I insert again, Enter save, A or R add or remove the mic.
   * Only while the popup itself has the keyboard, not a text field. Returns whether it took the key.
   */
  settingsKey(key, cx) {
    if (this.setupFlow || !this.config || !this.handle.is_focused()) return false;
    const k = String(key ?? "").toLowerCase();
    // Esc is herdr's: it closes the popup whatever the mod does, and close() opens it again (design 22).
    if (this.confirm === "save") {
      if (k === "enter") this.answer("save", cx);
      else if (k === "d") this.answer("discard", cx);
      else return false;
      return true;
    }
    if (this.confirm === "download") {
      if (k !== "enter") return false;
      this.answer("stop", cx);
      return true;
    }
    for (const which of ["languageList", "modelList", "clearList", "backendList"]) {
      if (!this[which].open) continue;
      const rows = { languageList: () => this.languageRows(), modelList: () => this.modelRows(), clearList: () => this.clearRows(), backendList: () => this.backendRows() }[which]();
      const at = Math.max(0, rows.findIndex((r) => r.on));
      if ((k === "down" || k === "up") && rows.length) {
        const n = rows.length;
        this[which].highlight = rows[(at + (k === "down" ? 1 : n - 1)) % n].value;
        cx.notify();
        return true;
      }
      if (k === "enter" && rows[at]) {
        if (which === "languageList") this.pickLanguage(rows[at].value, cx);
        else if (which === "clearList") this.pickClear(rows[at].value, cx);
        else if (which === "backendList") this.pickBackend(rows[at].value, cx);
        else this.pickModel(rows[at].value, cx);
        return true;
      }
      if (k === "escape") {
        this.toggleList(which, cx);
        return true;
      }
      return false;
    }
    const mic = micIn(layout());
    const actions = {
      g: () => this.toggleList("languageList", cx),
      m: () => this.toggleList("modelList", cx),
      b: () => this.clearShown() && this.toggleList("clearList", cx),
      o: () => this.backendChoosable() && this.toggleList("backendList", cx),
      c: () => (this.download ? this.cancelDownload(cx) : this.result && this.run(cx, (cx) => this.act(cx, "copy"))),
      i: () => this.result && this.run(cx, (cx) => this.act(cx, "insert")),
      // S is "Run setup again"; Enter saves, as it does when the popup asks.
      enter: () => this.run(cx, (cx) => this.save(cx)),
      a: () => mic !== "shown" && this.placeMic(cx, { hidden: false }),
      r: () => mic === "shown" && this.placeMic(cx, { hidden: true }),
    };
    // Enter picks in the key list and the microphone list.
    if (k === "enter" && (this.keyList.open || this.picker.open)) return false;
    if (!actions[k]) return false;
    actions[k]();
    return true;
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
        // Choosing the same microphone twice does no harm: it goes again on a new connection after a drop.
        const config = await withReconnect(() => this.client(cx), (c) => c.call("config.set", { patch: { device: id } }), { sleep: (ms) => cx.sleep(ms) });
        if (config === null) return cx.notify();
        this.device = config?.device ?? id;
        if (this.config) this.config.device = this.device;
        this.message = { level: "info", text: "Saved · applies to the next dictation" };
      } catch (e) {
        console.error(`herdr-voice: couldn't save the microphone: ${e?.message ?? e}${e?.data?.detail ? ` (${e.data.detail})` : ""}`);
        this.message = { level: "error", text: saveErrorText(e) };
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
    this.closedAt = Date.now();
    if (this.overlay && shared(POPUP_OPEN_KEY)?.id === this.overlay) setShared(POPUP_OPEN_KEY, null);
    // herdr closes a popup on Esc, a click beside it or a second `mod.open` without asking the mod. Unsaved settings
    // are not lost then: the popup opens again with them and asks "Save changes?"; closed while it asks, it opens
    // again without asking, which is "Keep editing" (design 22).
    // A download under way comes along, so its progress and Cancel stay in view.
    if (!this.leaving && !this.setupFlow && this.question()) {
      openOverlay({
        mod: "herdr-voice",
        kind: "dialog",
        modal: true,
        // As wide as the palette's dialog (mod.json), so it comes back where it was.
        width: 460,
        height: 560,
        props: { view: "popup", section: "result", journey: this.journey, draft: this.fields(), download: this.download, ask: !this.confirm },
      });
    }
    // The test stops and the connection closes, also when it connects only after this.
    this.link.close();
    this.setupFlow?.close();
    for (const s of [this.vocabulary, this.rules, this.limit]) s.release();
  }

  /**
   * Connects and loads the last result and the settings. `again`: after a dropped connection or Retry, settings the
   * person has not saved yet stay as they are. A failure says "Couldn't reach Earful" with Retry.
   */
  load(cx, { again = false } = {}) {
    if (this.link.closed) return Promise.resolve();
    // One at a time: a caller during a reconnect waits for it (client(), so an action is not lost).
    this.loading ??= this.connectAndLoad(cx, { again }).finally(() => (this.loading = null));
    return this.loading;
  }

  async connectAndLoad(cx, { again }) {
    this.lock = await this.readLock();
    const found = await resolveEarful(exec, { pinned: this.lock?.version });
    this.found = found;
    if (!found.ok) {
      if (again) {
        // An update can leave an Earful that does not fit (main.js resolve() says the same).
        this.message = this.unreachable(found.found ? setupMessage(found) : "Earful is not installed", { from: "load" });
        return;
      }
      this.setupFlow = new SetupFlow(this);
      await this.setupFlow.load(cx);
      return;
    }
    // Connecting again clears what the last connection said about itself; what an action said stays (#47 review).
    if (again && this.message?.from === "load") this.message = null;
    const sleep = (ms) => cx.sleep(ms);
    try {
      const client = await this.link.connect(async () => {
        const { client, hello } = await connectEarful({
        exec,
        connect: (url) => WebSocket.connect(url),
        bin: found.bin,
        sleep: (ms) => cx.sleep(ms),
        onHello: (ms, attempt) => helloTime(this.journey, ms, attempt),
        // The state (Save is disabled while a dictation is active) and the microphone picker's levels.
        topics: [TOPIC.state, TOPIC.devices, TOPIC.models],
        spawn: (client) =>
          cx.spawn(async (cx) => {
            client.on(EVENT["event.state"], (state) => {
              this.sessions = state?.sessions ?? [];
              // Earful moved to the CPU and saved it: the settings shown are read again (task 4.8).
              if (fellBack(state?.last_outcome, this.fallbackSeen)) {
                this.fallbackSeen = state.last_outcome.id;
                cx.spawn(async (cx) => this.afterGpuFallback(client, cx));
              }
              cx.notify();
            });
            client.on(EVENT["event.models"], (progress) => {
              this.onModels(progress, cx);
              cx.notify();
            });
            client.on(EVENT["event.devices"], (levels) => {
              // Redrawn at most 5 times a second, so herdr-app hands the mod its messages fast enough (#47).
              if (this.picker.accept(levels)) this.levelsRedraw.request((c = cx) => c.notify(), (ms, fn) => cx.timer.after(ms, fn));
            });
            await client.run();
            // The connection dropped (PickerConnection let it go): it is made again, quietly (afterDrop).
            if (this.dropped) {
              this.dropped = false;
              this.sessions = [];
              const connectedAt = this.connectedAt;
              const worked = this.loadedClient === client;
              await this.loading;
              if (this.link.client || this.link.closed) return;
              // After an update whose old service still served a dictation, its exit is expected (as in setup.js).
              const handover = this.handover;
              this.handover = false;
              await this.afterDrop(cx, { handover, connectedAt, worked });
              // The microphone list the drop left open: its test runs again, or the list closes without a connection.
              // While a button's connection is still loading, that load does it.
              if (!this.loading) await this.link.resume(this.sessions.length > 0);
            }
            cx.notify();
          }),
        });
        this.service = typeof hello?.service_version === "string" ? hello.service_version : null;
        this.protocol = typeof hello?.protocol === "string" ? hello.protocol : null;
        this.running = typeof hello?.backend === "string" ? hello.backend : null;
        this.backends = Array.isArray(hello?.backends) ? hello.backends : null;
        // A new service picked its build from the saved `backend`: a restart it waited for is done.
        if (this.backendStep === "pending") this.backendStep = null;
        return client;
      });
      // The popup closed while it connected.
      if (!client) return;
      this.connectedAt = Date.now();
      // A service that took the connection but does not answer must not leave the popup at "Loading…".
      const { state, result, config, devices, models } = await loadSettings(client, sleep).catch((e) => {
        this.link.drop();
        throw e;
      });
      this.sessions = state?.sessions ?? [];
      // Settings read now already hold what an earlier GPU fallback saved.
      this.fallbackSeen = state?.last_outcome?.id ?? null;
      this.result = result;
      this.devices = devices;
      this.models = models;
      // Settings typed but not saved stay when the popup connects again.
      const typed = again && this.config && this.unsaved() ? this.fields() : null;
      this.setConfig(config);
      if (typed) this.setFields(typed);
      // Opened again by a close that would have lost unsaved settings: restore them and ask.
      if (this.draft) {
        this.setFields(this.draft);
        const p = props() ?? {};
        // A download that ended while the popup was away is not shown again.
        const d = p.download;
        if (d && !this.models.find((m) => m.id === d.id)?.installed) this.download = d;
        const ask = this.question();
        if (p.ask === true && ask) this.ask(ask, cx);
        this.draft = null;
      }
      // A model download whose connection dropped may have ended meanwhile: the model list says it is installed.
      const d = this.download;
      if (d && this.models.find((m) => m.id === d.id)?.installed && !this.draft) {
        this.download = null;
        if (this.confirm === "download") this.confirm = null;
        this.model = config.model;
      } else if (d && this.downloadSentOn !== client && this.downloadSentOn !== UNSENT) await this.askAgain(client, d.id);
      // A Save sent as the connection dropped: the settings now read back say whether it arrived (#47 review).
      if (this.message?.unconfirmed === "save" && !this.unsaved()) {
        this.message = null;
        this.flash("save", cx);
      }
      this.loadedClient = client;
      // "Choose microphone", "Change" and a right-click on the mic open the popup at the microphone list.
      if (this.section === "microphone" && !again) await this.showPicker();
      // Connected again after a drop: a microphone list left open runs its test again.
      else await this.link.resume(this.sessions.length > 0);
    } catch (e) {
      console.error(`herdr-voice: couldn't reach Earful: ${e?.message ?? e}${e?.detail ? ` (${e.detail})` : ""}`);
      // The service that did not start says why in `earful status`; the README sends people there.
      this.message = this.unreachable(unreachableDetail(e), { from: "load" });
      // A microphone list a drop left open closes: there is no connection for its test.
      await this.link.resume(this.sessions.length > 0);
    }
  }

  /**
   * A connection that dropped by itself (#47): connects again after a wait that grows with each drop (Reconnects),
   * so drops never become a reconnect storm. Offers Retry instead when the connections keep closing before they work,
   * or when one that dropped soon after it was made came from a service that stopped (`earful status`); a status
   * that does not answer in time proves nothing, so the popup connects. `handover`: an update's old service exited.
   */
  async afterDrop(cx, { handover, connectedAt, worked }) {
    // Stopped on purpose for "Run on": restartForBackend connects again once the old service has exited.
    if (this.backendStep === "restarting") return;
    const now = Date.now();
    const wait = handover ? 0 : this.reconnects.dropped(now, { worked });
    const say = (detail) => {
      if (!this.message || this.message.from === "load") this.message = this.unreachable(detail, { from: "load" });
    };
    if (wait === null) return say("the connection keeps closing");
    if (!handover && !reconnectAfterDrop(connectedAt, now) && (await serviceState(exec, this.found?.bin)) === "stopped") return say("it stopped");
    if (wait) await cx.sleep(wait);
    // A button may have connected meanwhile (client()), or the popup closed: that stays as it is (#47 review).
    if (this.link.client || this.link.closed || this.loading) return;
    await this.load(cx, { again: true });
  }

  /**
   * The lease that says the result and settings popup is open (lib/leader.js), so "Voice: settings" chosen again
   * closes it. Setup and its practice window hold none: that entry must not close them.
   */
  renewOpen() {
    if (!this.overlay || this.closedAt) return;
    const mine = shared(POPUP_OPEN_KEY)?.id === this.overlay;
    if (this.setupFlow) {
      if (mine) setShared(POPUP_OPEN_KEY, null);
    } else if (!mine || popupLeaseLow(shared(POPUP_OPEN_KEY))) setShared(POPUP_OPEN_KEY, popupLease(this.overlay));
  }

  /** The mod's lock file, checked as setup checks it; null when it is missing or broken (setup then says why). */
  async readLock() {
    try {
      const text = await readTextFile(lockPath(appHome()));
      return text === null ? null : parseLock(text);
    } catch {
      return null;
    }
  }

  /** What the settings say about updating Earful (lib/install.js `updateOffer`, as setup's Earful row). */
  offer() {
    return updateOffer(this.found, { service: this.service, update: this.update });
  }

  /**
   * "Update Earful" (and Retry) in the settings, for rc.1 people who finished setup (review of #58): dictation keeps
   * the old copy while it downloads, and after a failure. Then the popup connects again, to the new service once
   * the old one has stopped.
   */
  async updateEarful(cx) {
    if (!this.found?.ok || this.update.busy) return;
    const ok = await this.update.run({ exec, lock: this.lock, dataHome: () => dataHome(exec), found: this.found, notify: () => cx.notify() });
    if (!ok) return;
    recordInstall();
    this.found = await resolveEarful(exec, { pinned: this.lock?.version });
    this.link.drop();
    this.service = null;
    await this.load(cx, { again: true });
    this.handover = this.update.stop === "stopping" && this.service !== this.update.version;
    cx.notify();
  }

  /**
   * The footer's "Couldn't reach Earful", with Retry (rc.1 UX trial). `from`: "load" when it says why the popup has no
   * connection, which connecting again clears; "action" when it says an action failed, which stays.
   */
  unreachable(detail, { from = "action" } = {}) {
    return {
      level: "error",
      text: `Couldn't reach Earful${detail ? `: ${detail}` : ""}`,
      retry: true,
      from,
      action: {
        label: "Retry",
        run: (cx) => {
          this.message = null;
          this.reconnects.reset();
          cx.spawn(async (cx) => {
            await this.load(cx, { again: true });
            cx.notify();
          });
          cx.notify();
        },
      },
    };
  }

  /** The connection, connecting again when Earful dropped it; null when it can't. */
  async client(cx) {
    // A connection that closed but was not let go yet (the close and the failed call race) is let go here.
    if (this.link.client?.closed) this.link.drop();
    if (this.loading) await this.loading;
    if (!this.link.client && this.config) await this.load(cx, { again: true });
    return this.link.client;
  }

  /**
   * Runs `action(client)` for a button: connecting when needed, and again on a new connection when the old one
   * closed under it (#47, lib/earful.js withReconnect). `repeatable` false (Insert again, Save): again only if the
   * request was never sent, since one sent may have taken effect before the close; then the footer says it couldn't
   * confirm `unconfirmed` (UNCONFIRMED), until connecting again shows that a save arrived. False when Earful could not
   * be reached (the footer then says so, with Retry). While it waits for a connection the footer says "Connecting to
   * Earful…".
   */
  async withEarful(cx, action, { repeatable = true, unconfirmed = "save" } = {}) {
    let ran = false;
    const connecting = { level: "info", text: "Connecting to Earful…" };
    const getClient = async () => {
      if (!this.link.client || this.link.client.closed || this.loading) {
        this.message = connecting;
        cx.notify();
      }
      const c = await this.client(cx);
      if (this.message === connecting) this.message = null;
      return c;
    };
    try {
      await withReconnect(
        getClient,
        async (c) => {
          ran = true;
          await action(c);
        },
        { repeatable, sleep: (ms) => cx.sleep(ms) },
      );
      if (!ran) this.message ??= this.unreachable("");
      return ran;
    } catch (e) {
      if (this.message === connecting) this.message = null;
      if (e?.code !== CONNECTION_CLOSED) throw e;
      // Sent, then the connection closed: it may have taken effect (pasted, saved). The person looks before trying
      // again; connecting again keeps the words, unless the settings read back show the save arrived (connectAndLoad).
      this.message = repeatable || e.unsent ? this.unreachable("the connection closed") : { level: "error", text: UNCONFIRMED[unconfirmed], unconfirmed };
      return false;
    }
  }

  /**
   * After an outcome with `gpu_fallback`: Earful runs on the CPU and saved `backend = "cpu"`, so the popup reads the
   * settings again and shows it, keeping a "Run on" the person picked and has not saved, and the last result with
   * its note (isolate-speech-engine design 9).
   */
  async afterGpuFallback(client, cx) {
    try {
      const [fresh, result] = await Promise.all([client.call("config.get", {}), client.call("result.last", {}).catch(() => this.result)]);
      const next = afterGpuFallback({ config: this.config, choice: this.backendChoice, fresh });
      this.config = next.config;
      this.backendChoice = next.choice;
      this.running = "cpu";
      if (result) this.result = result;
    } catch (e) {
      console.error(`herdr-voice: couldn't read the settings after the GPU fallback: ${e?.message ?? e}`);
    }
    cx.notify();
  }

  setConfig(config) {
    this.config = config;
    this.device = config.device;
    this.setFields({
      model: config.model,
      language: config.language,
      vocabulary: (config.vocabulary ?? []).join("\n"),
      rules: rulesToText(config.rules),
      limit: String(config.limit_s ?? ""),
      clear: typeof config.clipboard_clear_s === "number" ? config.clipboard_clear_s : null,
      backend: typeof config.backend === "string" ? config.backend : null,
    });
  }

  /** Puts `fields` (as `fields()` returns them) into the popup. */
  setFields(fields) {
    this.model = fields.model;
    this.languageCode = fields.language || "auto";
    this.vocabulary.set_value(fields.vocabulary);
    this.rules.set_value(fields.rules);
    this.limit.set_value(fields.limit);
    if (fields.clear !== undefined) this.clearS = fields.clear;
    if (fields.backend !== undefined) this.backendChoice = fields.backend;
  }

  async act(cx, what) {
    try {
      await this.withEarful(cx, async (c) => {
        this.message = null;
        if (what === "copy" || what === "copy-raw") {
          await c.call("result.copy", { variant: what === "copy" ? "final" : "raw" });
          this.flash(what, cx);
        } else if (what === "insert") {
          // Into the dictation's pane, or the focused terminal once that pane has closed (lib/result.js).
          const { delivery: d, message } = await insertAgain((method, params) => c.call(method, params), focused()?.terminal ?? null);
          if (message) this.message = { level: "info", text: message };
          else if (d?.code === OUTCOME.inserted) this.flash("insert", cx);
          else this.message = { level: "warning", text: d?.code === OUTCOME.fallback_copied ? withClear("Copied to clipboard", this.savedClear()) : "Couldn't insert" };
        } else if (what === "clear") {
          await c.call("result.clear", {});
          this.result = null;
        }
      }, { repeatable: what !== "insert", unconfirmed: "insert" });
    } catch (e) {
      const known = e?.is?.(ERROR.clipboard_unavailable) ? "Couldn't copy: no clipboard" : e?.is?.(ERROR.no_result) ? "Nothing to insert" : null;
      // Never the protocol's or herdr's own text; that goes to the log.
      if (!known) console.error(`herdr-voice: ${what} failed: ${e?.message ?? e}`);
      this.message = { level: "error", text: known ?? { copy: "Couldn't copy", "copy-raw": "Couldn't copy", insert: "Couldn't insert", clear: "Couldn't clear" }[what] };
    }
    cx.notify();
  }

  /** Saves the settings that wait for Save; returns whether they were saved. Save says "Saved ✓" on itself. */
  async save(cx) {
    // One at a time: Enter held down, or Enter and then Save, sends the settings once (review of #60).
    if (this.saving || this.sessions.length || !this.unsaved()) return false;
    this.saving = true;
    try {
      return await this.saveNow(cx);
    } finally {
      this.saving = false;
    }
  }

  async saveNow(cx) {
    const rules = textToRules(this.rules.value());
    const error = rules.error ?? limitError(this.limit.value());
    if (error) {
      this.message = { level: "error", text: error };
      cx.notify();
      return false;
    }
    const limit = Number(this.limit.value().trim());
    const patch = {
      device: this.device,
      model: this.model,
      language: this.languageCode || "auto",
      vocabulary: textToVocabulary(this.vocabulary.value()),
      rules: rules.rules,
    };
    if (Number.isFinite(limit) && limit > 0) patch.limit_s = Math.round(limit);
    if (this.clearShown()) patch.clipboard_clear_s = this.clearS;
    const backend = backendToSave({ choosable: this.backendChoosable(), choice: this.backendChoice, config: this.config });
    if (backend !== undefined) patch.backend = backend;
    const backendBefore = backend !== undefined ? this.config?.backend : undefined;
    let saved = false;
    try {
      // A connection that closed under Save is made again, and Save runs again only if it was never sent: one sent
      // may have saved, and the person may have changed a setting since (#47).
      await this.withEarful(
        cx,
        async (c) => {
          this.setConfig(await c.call("config.set", { patch }));
          this.message = null;
          this.flash("save", cx);
          saved = true;
        },
        { repeatable: false },
      );
    } catch (e) {
      console.error(`herdr-voice: couldn't save the settings: ${e?.message ?? e}${e?.data?.detail ? ` (${e.data.detail})` : ""}`);
      this.message = { level: "error", text: saveErrorText(e, { vocabulary: this.vocabulary.value(), rules: this.rules.value() }) };
    }
    cx.notify();
    // Earful runs on what `backend` says only from its next start.
    if (saved && backendBefore !== undefined && this.config?.backend !== backendBefore) await this.restartForBackend(cx);
    return saved;
  }

  /** In journeys: the words the popup shows, as a test checks them (ADR 0021). */
  record() {
    if (!this.journey) return;
    const shown = this.setupFlow
      ? this.setupFlow.words()
      : [
          "Run setup again",
          ...(this.offer() ? [this.offer().text, this.offer().action] : []),
          ...(this.failure ? [FAILURE_HEADING, this.failure.title, this.failure.detail] : []),
          this.result ? `result:${this.result.text}` : "no result",
          ...(this.result
            ? [["copy", "Copy"], ["copy-raw", "Copy without replacements"], ["insert", "Insert again"], ["clear", "Clear"]].map(([id, label]) => buttonLabel(id, label, this.flashed, this.savedClear()))
            : []),
          outcomeNote(this.result?.outcome),
          ...(this.config ? this.recordMic() : []),
          ...this.recordKey(),
          ...(this.config ? this.recordSettings() : []),
          this.config && this.saveWords(),
          ...questionLines(this.confirm, { download: this.download }),
          ...(this.confirm === "save" ? ["confirm:Save", "confirm:Discard", "confirm:Keep editing"] : []),
          ...(this.confirm === "download" ? ["confirm:Stop download", "confirm:Keep editing"] : []),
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

  /** What Save says: disabled during a dictation, off while nothing is unsaved, "Saved ✓" just after it saved. */
  saveWords() {
    if (this.sessions.length) return "Save disabled";
    if (this.flashed === "save") return "Saved ✓";
    return this.unsaved() ? "Save" : "Save (nothing unsaved)";
  }

  /** The model, language and mic rows' words for journeys, with the lists while they are open. */
  recordSettings() {
    const out = [`model:${this.model}`];
    for (const r of this.modelList.open ? this.modelRows() : []) {
      out.push(`model-row:${r.label}`);
      if (r.on) out.push(`on:model-row:${r.label}`);
    }
    if (this.download) out.push(this.downloadText(), "Cancel download");
    out.push(`language:${languageName(this.languageCode)}`);
    for (const r of this.languageList.open ? this.languageRows() : []) {
      out.push(`lang:${r.label}`);
      if (r.on) out.push(`on:lang:${r.label}`);
    }
    out.push(micIn(layout()) === "shown" ? "Remove the mic" : "Add the mic");
    out.push(`limit:${this.limit.value()}`);
    if (this.clearShown()) out.push(`clear:${clearName(this.clearS)}`);
    for (const r of this.clearList.open ? this.clearRows() : []) {
      out.push(`clear-row:${r.label}`);
      if (r.on) out.push(`on:clear-row:${r.label}`);
    }
    if (this.backendChoosable()) out.push(`run-on:${backendName(this.backendChoice)}`, this.backendLine());
    else if (this.backendShown()) out.push(`run-on:${NO_GPU_SUPPORT}`);
    for (const r of this.backendList.open ? this.backendRows() : []) {
      out.push(`run-on-row:${r.label}`);
      if (r.on) out.push(`on:run-on-row:${r.label}`);
    }
    return out;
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
    // `key`: the key that does the same, shown as the dropdowns show theirs (review of #46).
    const button = (id, text, onClick, { primary = false, disabled = false, key = null } = {}) =>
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
        .when(disabled, (el) => el.opacity(0.5))
        .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)).on_click((_e, cx) => onClick(cx)))
        .child(text)
        .when(Boolean(key), (el) => el.child(div().text_size(11).font_normal().opacity(0.7).child(key ?? "")));
    const field = (el) => el.px(8).rounded(7).border_1().border_color(t.input).bg(t.background).text_size(12.5).text_color(t.foreground);
    // A dropdown: the current value with "Change" and its key; open, the list below it (design 22).
    const dropdown = (id, current, open, key, onToggle) =>
      h_flex()
        .id(id)
        .h(30)
        .px(8)
        .items_center()
        .justify_between()
        .rounded(7)
        .border_1()
        .border_color(open ? t.accent : t.input)
        .bg(t.background)
        .cursor_pointer()
        .on_click((_e, cx) => onToggle(cx))
        .child(div().text_size(12.5).truncate().child(current))
        .child(h_flex().gap(6).text_size(11).text_color(t.dim).child(open ? "Close" : "Change").child(div().opacity(0.7).child(key)));
    const listRows = (id, rows, onPick) =>
      v_flex()
        .id(`${id}-list`)
        .flex_none()
        .pt(6)
        .gap(4)
        .max_h(180)
        .overflow_y_scrollbar()
        .children(
          rows.map((r, i) =>
            h_flex()
              .id(`${id}-${i}`)
              .flex_none()
              .h(28)
              .px(8)
              .gap(8)
              .items_center()
              .rounded(7)
              .border_1()
              .border_color(r.on ? t.accent : t.input)
              .cursor_pointer()
              .on_click((_e, cx) => onPick(r.value, cx))
              .child(div().flex_1().min_w_0().text_size(12.5).truncate().child(r.label)),
          ),
        );

    // The header and the footer (Save) stay put; the body between them scrolls.
    const root = v_flex()
      .id("hv-popup")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        // Not connected: Enter is Retry, the only thing that can help (Save needs Earful).
        if (!this.setupFlow && this.message?.retry && String(e.key).toLowerCase() === "enter" && this.handle.is_focused()) {
          this.message.action.run(cx);
          cx.stop_propagation();
        } else if (this.settingsKey(e.key, cx) || this.pickerKey(e.key, cx) || this.keyListKey(e.key, cx)) cx.stop_propagation();
        else if (e.key === "escape") {
          // herdr closes the popup on Esc in any case; close() asks about unsaved settings (design 22).
          closeOverlay(p.overlay);
          cx.stop_propagation();
        } else if (this.setupFlow?.key(e.key, cx)) cx.stop_propagation();
        else if (!this.setupFlow && e.key === "s" && this.handle.is_focused()) {
          this.runSetup(cx);
          cx.stop_propagation();
        } else if (!this.setupFlow && e.key === "u" && this.offer()?.action && this.handle.is_focused()) {
          // As its button: in run(), so a failure shows plain words, not herdr's.
          this.run(cx, (cx) => this.updateEarful(cx));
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
        // Settings: setup can always run again.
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
              .flex()
              .gap(6)
              .items_center()
              .child("Run setup again")
              .child(div().text_size(11).opacity(0.6).child("S")),
          ),
        )
        .child(
          div()
            .id("hv-close")
            .px(6)
            .py(2)
            .rounded(6)
            .text_size(11)
            .text_color(t.dim)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => (this.setupFlow ? closeOverlay(p.overlay) : this.requestClose(cx)))
            .child("Esc"),
        ),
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

    // An update of Earful: above everything, as rc.1 people who finished setup see it only here (review of #58).
    const offer = this.offer();
    if (offer) {
      body.child(
        h_flex()
          .id("hv-earful-update")
          .mt(8)
          .p(8)
          .gap(8)
          .items_center()
          .rounded(7)
          .bg(t.raised)
          .child(div().flex_1().min_w_0().text_size(12).whitespace_normal().child(offer.text))
          .when(Boolean(offer.action), (el) => el.child(button("hv-update", offer.action, (cx) => this.run(cx, (cx) => this.updateEarful(cx)), { key: "U" }))),
      );
    }
    // A failure has its own section, so an older result and its buttons don't read as belonging to it (#247 review).
    if (this.failure) {
      body.child(heading(FAILURE_HEADING)).child(
        v_flex()
          .id("hv-failure")
          .gap(2)
          .child(div().text_size(12.5).text_color(t.blocked).child(this.failure.title))
          .child(div().max_h(72).overflow_y_scrollbar().text_size(11.5).whitespace_normal().text_color(t.dim).child(this.failure.detail)),
      );
    }
    if (this.result || !this.failure) body.child(heading("Last result"));
    if (this.result) {
      body
        .child(div().max_h(96).overflow_y_scrollbar().p(8).rounded(7).bg(t.raised).text_size(12.5).whitespace_normal().child(this.result.text))
        .when(Boolean(outcomeNote(this.result.outcome)), (el) => el.child(div().pt(6).text_size(11.5).text_color(t.dim).child(outcomeNote(this.result.outcome))))
        .child(
          h_flex()
            .pt(8)
            .gap(6)
            .flex_wrap()
            .child(button("hv-copy", buttonLabel("copy", "Copy", this.flashed, this.savedClear()), (cx) => this.run(cx, (cx) => this.act(cx, "copy"))))
            .child(button("hv-copy-raw", buttonLabel("copy-raw", "Copy without replacements", this.flashed, this.savedClear()), (cx) => this.run(cx, (cx) => this.act(cx, "copy-raw"))))
            .child(button("hv-insert", buttonLabel("insert", "Insert again", this.flashed), (cx) => this.run(cx, (cx) => this.act(cx, "insert"))))
            .child(button("hv-clear", "Clear", (cx) => this.run(cx, (cx) => this.act(cx, "clear")))),
        );
    } else if (!this.failure) {
      body.child(div().text_size(12.5).text_color(t.muted).child(this.link.client ? "Nothing dictated yet" : this.message?.retry ? "Not connected to Earful" : "Loading…"));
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
                  .when(Boolean(line.action), (row) => row.child(button(`hv-footer-action-${i}`, line.action.label, (cx) => line.action.run(cx), { key: line.retry ? "Enter" : null }))),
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
    // "Save changes?" takes the footer's place until it is answered (design 22).
    const [asked, also] = questionLines(this.confirm, { download: this.download });
    const question = () =>
      h_flex()
        .flex_1()
        .gap(8)
        .items_center()
        .child(
          v_flex()
            .flex_1()
            .min_w_0()
            .child(div().text_size(12.5).font_medium().child(asked ?? ""))
            .when(Boolean(also), (el) => el.child(div().text_size(11.5).text_color(t.dim).whitespace_normal().child(also ?? ""))),
        );
    const footer = this.confirm === "save"
      ? question()
          .child(button("hv-confirm-keep", "Keep editing", (cx) => this.answer("keep", cx), { key: "Esc" }))
          .child(button("hv-confirm-discard", "Discard", (cx) => this.answer("discard", cx), { key: "D" }))
          .child(button("hv-confirm-save", "Save", (cx) => this.answer("save", cx), { primary: true, key: "Enter" }))
      : this.confirm === "download"
        ? question()
            .child(button("hv-confirm-keep", "Keep editing", (cx) => this.answer("keep", cx), { key: "Esc" }))
            .child(button("hv-confirm-stop", "Stop download", (cx) => this.answer("stop", cx), { primary: true, key: "Enter" }))
        : status.child(
          button("hv-save", buttonLabel("save", "Save", this.flashed), (cx) => this.run(cx, (cx) => this.save(cx)), {
            primary: true,
            disabled: active || (!this.unsaved() && this.flashed !== "save"),
            // While Earful can't be reached, Enter is Retry.
            key: this.message?.retry ? null : "Enter",
          }),
        );
    const mic = this.micWords();
    const placed = micIn(layout());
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
      .child(
        this.download
          ? h_flex()
              .id("hv-model")
              .min_h(30)
              .py(2)
              .px(8)
              .gap(8)
              .items_center()
              .rounded(7)
              .border_1()
              .border_color(t.input)
              .bg(t.background)
              .child(div().flex_1().min_w_0().text_size(12.5).truncate().child(this.downloadText()))
              .child(button("hv-model-cancel", "Cancel download", (cx) => this.cancelDownload(cx)))
          : dropdown("hv-model", modelChoices(this.models).find((m) => m.value === this.model)?.short ?? this.model, this.modelList.open, "M", (cx) => this.toggleList("modelList", cx)),
      )
      .when(this.modelList.open, (el) => el.child(listRows("hv-model", this.modelRows(), (id, cx) => this.pickModel(id, cx))))
      .child(heading("Language"))
      .child(dropdown("hv-language", languageName(this.languageCode), this.languageList.open, "G", (cx) => this.toggleList("languageList", cx)))
      .when(this.languageList.open, (el) => el.child(listRows("hv-language", this.languageRows(), (code, cx) => this.pickLanguage(code, cx))))
      .child(heading("Mic"))
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().flex_1().text_size(12.5).child({ shown: "At the bottom right of the terminal area", hidden: "Removed; the key dictates" }[placed] ?? "Not in this layout"))
          .child(
            placed === "shown"
              ? button("hv-remove-mic", "Remove the mic", (cx) => this.placeMic(cx, { hidden: true }))
              : button("hv-add-mic", "Add the mic", (cx) => this.placeMic(cx, { hidden: false })),
          )
          .when(placed === null, (row) =>
            row.child(
              button("hv-setup", "Set up…", (cx) => {
                // Setup has its own connection and device test: this one's stops first.
                this.link.hidePicker();
                this.setupFlow = new SetupFlow(this);
                cx.spawn(async (cx) => {
                  await this.setupFlow.load(cx);
                  cx.notify();
                });
              }),
            ),
          ),
      )
      .child(heading("Vocabulary"))
      .child(field(Textarea.new(this.vocabulary).h(64).py(4)))
      .child(heading("Replacement rules"))
      .child(field(Textarea.new(this.rules).h(64).py(4)))
      // Above the recording limit, which stays last: journeys find it at the end of the scrolled body.
      .when(this.clearShown(), (el) =>
        el
          .child(heading("Clear copied text"))
          .child(dropdown("hv-clear", this.clearS ? `After ${clearName(this.clearS)}` : "Keep", this.clearList.open, "B", (cx) => this.toggleList("clearList", cx)))
          .when(this.clearList.open, (el) => el.child(listRows("hv-clear", this.clearRows(), (v, cx) => this.pickClear(v, cx)))),
      )
      .when(this.backendShown() && !this.backendChoosable(), (el) =>
        el.child(heading("Run on")).child(field(h_flex().h(30).items_center().child(NO_GPU_SUPPORT))),
      )
      .when(this.backendChoosable(), (el) =>
        el
          .child(heading("Run on"))
          .child(dropdown("hv-backend", backendName(this.backendChoice), this.backendList.open, "O", (cx) => this.toggleList("backendList", cx)))
          .when(this.backendList.open, (el) => el.child(listRows("hv-backend", this.backendRows(), (v, cx) => this.pickBackend(v, cx))))
          .when(Boolean(this.backendLine()), (el) => el.child(div().pt(4).text_size(11.5).text_color(t.dim).child(this.backendLine()))),
      )
      .child(heading("Recording limit (seconds)"))
      .child(field(Input.new(this.limit).h(30)));
    return finish(footer);
  }
}
