// herdr-voice: an inline mic for dictation into herdr-app's terminals, a client of Earful (ADR 0006, ADR 0009).
//
// One copy floats over the layout's terminal area as the mic (design 11); the same mod opened with
// `props.view = "popup"` is the popup with the last result and the settings (popup.js). The mic keeps one
// WebSocket to Earful while it is used and follows `event.state` and `event.level`; it opens no connection and runs
// no program while idle (no idle polling), and connects again on the next press after the service exits.
//
// While setup waits for its practice (shared `herdr-voice.practice`, armed), the mic's toggle and click run setup's
// practice dictation (sink `return`) instead, so the person practises with the real control and key.
//
// A copy without the mic (`props.hidden`) is the mic's slot: it draws nothing at rest and the control while it has
// something to say. Placed for a reason (`props.notice`), it says so once (lib/control.js `noticeForm`). A copy
// closed because herdr shows another layout gives that layout the slot when it has none (lib/placement.js
// `keepSlot`, design 24).
//
// Commands (keys.json, the palette, `herdr-app do herdr-voice.<command>`): `toggle`, `cancel`, `popup`, `act` (the
// button of the note shown now, so it works by key too), `not-here`, `setup` and `uninstall`. Other commands are
// ignored, as the journey runner's readiness probe (`journey-ready`) needs. herdr delivers them only to copies that
// run, so the palette's "Voice: setup" is `mod.open`, and until setup has ended a kept empty window (Listener)
// answers the others where no mic runs yet (lib/palette.js, add-uninstall design 6).
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { WebSocket } from "websocket";
import {
  appHome,
  checking,
  closeOverlay,
  exec,
  focused,
  nextCommand,
  notify,
  openOverlay,
  panes,
  props,
  readTextFile,
  setShared,
  shared,
  theme,
  window as appWindow,
} from "herdr";
import { BARS, Control, DURATION, NO_MESSAGE, NOTICES_KEY, TEXT_PX, awaitCancel, drawnWhenHidden, failureText, hiddenForm, noticeDue, noticeForm, orphaned, outcomeForm, targetOf, toastAction, toastClick, toastFor } from "./lib/control.js";
import { CLIENT_NAME, ConnectError, TimeoutError, connectEarful, helloTime, resolveEarful, serviceState, setupMessage, withTimeout } from "./lib/earful.js";
import { JOURNEY } from "./lib/journey.js";
import { pinnedVersion } from "./lib/install.js";
import { ERROR, EVENT, SINK, STATE } from "./lib/known.js";
import { HEARTBEAT_MS, Leader, POPUP_OPEN_KEY, PRACTICE_SESSION_KEY, copyAnswers, copyId, openPopupId, practiceHold } from "./lib/leader.js";
import { NOTICE, OPT_OUT_KEY, keepSlot, leaveOut, placeMic } from "./lib/placement.js";
import { CONNECTION_CLOSED } from "./lib/rpc.js";
import { Popup } from "./popup.js";
import { SETUP_DONE_KEY, placementIO } from "./setup.js";
import { UninstallDialog, openUninstall } from "./uninstall-dialog.js";
import { commandAction, listenerAction } from "./lib/palette.js";
import { uninstalling } from "./lib/uninstall.js";

/** The session `dictation.start` started for `terminal` (or setup's practice), while it starts or records. */
const ourStart = (sessions, terminal, practice) =>
  sessions.find((s) => s.owner === CLIENT_NAME && s.target_label === (practice ? CLIENT_NAME : terminal) && (s.state === STATE.starting || s.state === STATE.recording));

const ICON = (name) => `mods/herdr-voice/icons/${name}.svg`;
/** Shortest time between two meter redraws: at most 12 a second (spec "Input level meter"). */
const METER_MS = 83;
/** In journeys the mod records what the control shows here, for `expect(herdr).toShowInMod` (ADR 0021). */
const JOURNEY_KEY = "journey.shown.herdr-voice";

export default class HerdrVoice extends View {
  init(initProps, cx) {
    // Copies in the layout are the mic (or the hidden key-only copy); an overlay (`mod.open`, the mic's popup) is
    // the popup.
    const p = props() ?? {};
    this.part =
      p.view === "keeper"
        ? new SlotKeeper()
        : p.view === "catcher"
          ? new ToastMic()
          : p.view === "listener"
            ? new Listener()
            : p.view === "uninstall"
              ? new UninstallDialog()
              : p.view === "popup" || p.overlay !== undefined
                ? new Popup()
                : new Mic();
    this.part.init(initProps, cx);
  }

  render(cx) {
    return this.part.render(cx);
  }

  async close(cx) {
    await this.part.close?.(cx);
  }
}

class Mic {
  init(_props, cx) {
    this.control = new Control();
    this.client = null;
    this.connecting = null;
    /** Connecting again after a drop during a dictation (reconnect): resolves `{client}` or `{stopped}`. */
    this.reconnecting = null;
    this.earful = null;
    this.hovered = false;
    this.lastMeter = 0;
    this.meterPending = false;
    // Journey mode records what the control shows and holds timed forms. It needs both the layout's prop and the
    // variable only the journey fixture sets, so neither alone changes how the mic behaves.
    this.journey = false;
    this.recorded = "";
    // Every shown copy gets each command; one acts on it (design 11, lib/leader.js): the copy whose dictation is
    // under way, else the copy in the focused window, else the leader.
    this.leader = new Leader({
      id: copyId(),
      get: shared,
      set: setShared,
      active: () => appWindow()?.active === true,
      busy: () => this.control.active(),
    });
    if (checking()) return;
    // The heartbeat keeps this copy's leases while it runs, and records whether its window has the focus.
    this.leader.beat();
    // The layout this copy is in: closed because herdr shows another one, it gives that one the slot (close()).
    this.layoutName = shared("layout");
    // A hidden copy placed for a reason says so once, when nothing else has the person's attention: at once, or on
    // a later heartbeat (after the settings or setup close).
    this.notice = this.onScreen() ? null : (props()?.notice ?? null);
    cx.timer.every(HEARTBEAT_MS, (cx) => {
      this.leader.beat();
      if (this.notice && this.showNotice(cx)) cx.notify();
    });
    this.journey = props()?.journey === true && JOURNEY;
    // Find Earful once (two short `earful version` runs), so the setup badge shows before the first press.
    cx.spawn(async (cx) => {
      await this.resolve();
      if (this.notice) this.showNotice(cx);
      cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        await this.command(command, cx);
        cx.notify();
      }
    });
  }

  async close() {
    this.leader.release();
    this.client?.close();
    // Closed, maybe because herdr shows another layout: the keeper gives that one the slot if it has none (design 24).
    // It opens on every close, the mod's own changes of this layout too: herdr names the new layout only after it
    // closed this copy, so only the keeper, a moment later, can tell a switch from a change (review of #64).
    if (!checking() && shared(SETUP_DONE_KEY) === true && !uninstalling(shared)) SlotKeeper.open(this.layoutName, this.journey);
  }

  /** Shows this hidden copy's one-time notice when it is due; returns whether it did. */
  showNotice(cx) {
    const due = noticeDue(this.notice, {
      layout: this.layoutName,
      seen: shared(NOTICES_KEY),
      setupDone: shared(SETUP_DONE_KEY) === true,
      popupOpen: Boolean(openPopupId(shared)) || Boolean(practiceHold(shared)),
      busy: this.control.active() || Boolean(this.control.form),
    });
    if (!due) return false;
    this.show(noticeForm(this.notice), cx);
    this.noticeSeen();
    return true;
  }

  /** The notice is said (or needs saying no more) in this layout. */
  noticeSeen() {
    setShared(NOTICES_KEY, { ...(shared(NOTICES_KEY) ?? {}), [this.layoutName]: this.notice });
    this.notice = null;
  }

  /** Finds the Earful binary; sets the setup state when there is none that fits. */
  async resolve() {
    // An out-of-date copy in Earful's data folder is used as it is: setup and the settings offer the update, and no
    // badge shows (review of #58).
    const found = await resolveEarful(exec, { pinned: await pinnedVersion(readTextFile, appHome()) });
    if (found.ok) {
      this.earful = found;
      this.control.setup = null;
      if (this.control.badge === "setup") this.control.badge = null;
      return true;
    }
    this.earful = null;
    this.control.setup = { need: found.need, message: setupMessage(found) };
    return false;
  }

  async command(command, cx) {
    // "Voice: uninstall", and the commands that open setup until it has ended (lib/palette.js): one copy acts.
    const action = commandAction(command, { setupDone: shared(SETUP_DONE_KEY) === true, mic: true });
    if (action) {
      if (practiceHold(shared) && action === "setup") return;
      if (!this.leader.claimIdle()) return;
      if (action === "uninstall") return openUninstall(this.journey);
      if (!openPopupId(shared)) this.openPopup("setup");
      return;
    }
    if (command === "toggle" || command === "cancel") {
      // While setup shows its practice step, the key practises only when setup waits for it (lib/leader.js); and
      // one copy acts for all.
      const hold = practiceHold(shared);
      if (command === "toggle" && hold && !hold.armed && !this.control.mine?.practice) return;
      if (!this.leader.claim()) return;
    } else if ((command === "popup" || command === "act" || command === "not-here") && !this.leader.claimIdle()) return;
    switch (command) {
      case "toggle":
        await this.toggle(cx, "key");
        if (!this.control.active()) this.leader.disown();
        return;
      case "cancel":
        return this.cancel(cx);
      case "popup":
        // The palette's "Voice: settings": the centred dialog the palette used to open with `mod.open`. Chosen again
        // while it is open, it closes it, as `mod.open` did, and the popup asks about unsaved settings.
        // The popup's lease runs out without renewal (lib/leader.js), so one a crash left behind counts as closed.
        if (openPopupId(shared)) {
          closeOverlay(openPopupId(shared));
          setShared(POPUP_OPEN_KEY, null);
          return;
        }
        return this.openPopup(undefined, { dialog: true });
      case "act":
        // The palette's "Voice: press the message's button": a note's action by key, as a click runs it.
        if (this.control.form?.action) await this.act(this.control.form.action, cx);
        else this.show(NO_MESSAGE, cx);
        return;
      case "not-here":
        // The palette's "Voice: no mic spot in this layout", as the switched notice's "Not here".
        return this.act({ command: "not-here" }, cx);
      case "journey-release":
        // Journeys hold timed forms until the step that asserted them ends (scripts/journeys/journey.ts).
        if (this.journey) {
          this.control.expire();
          this.heldCountdown = null;
        }
        return;
      default:
        // Unknown commands are ignored: the journey runner probes with `journey-ready`.
        return;
    }
  }

  /** A short name for a terminal, as its pane shows it. */
  label(terminal) {
    const pane = panes().find((p) => p.terminal === terminal);
    return pane?.name || pane?.title || terminal;
  }

  /** Shows a timed form and schedules its end (in journeys: held until released). */
  show(form, cx) {
    // The crossed-out mic is not timed. A copy without the mic does not draw it, so it says it as a note (spec
    // "Control without the mic").
    if (form.kind === "nomic") {
      if (this.onScreen()) return;
      form = hiddenForm(form);
    }
    const shown = form.id ? form : this.control.show(form);
    if (!this.onScreen() && shown.practice) {
      // Setup shows how its practice ended; a copy without the mic draws the practice while it runs, not its end.
      this.control.expire(shown.id);
      return;
    }
    this.schedule(shown, cx);
  }

  schedule(form, cx) {
    if (!form || this.journey) return;
    cx.timer.after(form.ms, (cx) => this.expire(form.id, cx));
  }

  expire(id, cx) {
    if (this.control.form?.id !== id) return;
    // Notes stay while the pointer is on them (spec: "longer while hovered").
    if (this.hovered && this.control.form.kind === "note") {
      cx.timer.after(DURATION.hoverGrace, (cx) => this.expire(id, cx));
      return;
    }
    this.control.expire(id);
    cx.notify();
  }

  /**
   * The mic is in the layout. A copy with `hidden` ("Skip, use the key", "Remove the mic") draws the control only
   * while it has something to say (lib/control.js, `drawnWhenHidden`).
   */
  onScreen() {
    return props()?.hidden !== true;
  }

  /** The open connection, connecting (and starting the service) when there is none. */
  async connection(cx) {
    if (this.client && !this.client.closed) return this.client;
    if (!this.connecting) {
      this.connecting = this.connect(cx).finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  async connect(cx) {
    if (!this.earful && !(await this.resolve())) throw new ConnectError("setup", this.control.setup.message);
    let client;
    try {
      ({ client } = await connectEarful({
        exec,
        connect: (url) => WebSocket.connect(url),
        bin: this.earful.bin,
        spawn: (c) => this.follow(c, cx),
        sleep: (ms) => cx.sleep(ms),
        onHello: (ms, attempt) => helloTime(this.journey, ms, attempt),
      }));
    } catch (e) {
      if (e instanceof ConnectError && e.kind.startsWith("protocol_")) {
        this.control.setup = { need: "update", message: e.message, fromService: true };
        this.earful = null;
      } else if (e instanceof ConnectError && e.kind === "start") {
        // The binary may have gone (uninstalled, PATH changed): look again next time.
        this.earful = null;
      }
      throw e;
    }
    this.client = client;
    const state = await withTimeout(client.call("dictation.status", {}), "dictation.status", (ms) => cx.sleep(ms)).catch((e) => {
      client.close();
      throw new ConnectError("start", "Couldn't start Earful", e?.message);
    });
    this.applyState(state, cx);
    return client;
  }

  /** Reads the connection in a task of its own until it closes; events update the control. */
  follow(client, cx) {
    cx.spawn(async (cx) => {
      client.on(EVENT["event.state"], (state) => {
        this.applyState(state, cx);
        cx.notify();
      });
      client.on(EVENT["event.level"], (level) => {
        if (!this.control.applyLevel(level)) return;
        // A copy that draws no bars (on "Herdr", herdr notifications) has nothing to redraw (review of #76, 4).
        if (!this.drawsMeter()) return;
        // Paused while the window is hidden (spec "Window hidden"), and at most 12 redraws a second: a level that
        // comes too soon is drawn by one trailing redraw, so the bars never lag behind the latest level.
        if (appWindow()?.visible === false) return;
        const wait = METER_MS - (Date.now() - this.lastMeter);
        if (wait <= 0) {
          this.lastMeter = Date.now();
          cx.notify();
        } else if (!this.meterPending) {
          this.meterPending = true;
          cx.timer.after(wait, (cx) => {
            this.meterPending = false;
            this.lastMeter = Date.now();
            cx.notify();
          });
        }
      });
      let handled = () => {};
      client.dropHandled = new Promise((r) => (handled = r));
      await client.run();
      if (this.client !== client) return handled();
      this.client = null;
      // herdr-app closes the connection of a mod that falls 8 messages behind in reading, which the levels of a
      // recording can do on a busy machine (#47). Earful and the dictation go on: connect again quietly; the state
      // then says where our dictation is, or how it ended. A finish or cancel pressed meanwhile waits for it (stop).
      let stopped = true;
      if (client.closeReason && this.control.active()) {
        const reconnecting = this.reconnect(cx);
        handled();
        const again = await reconnecting;
        // Connected again, to a service that no longer lists our dictation nor says how it ended (the old one was
        // stopping, and a new one started): it was lost with the old service.
        if (again.client && !(this.control.mine && !this.control.session())) {
          cx.notify();
          return;
        }
        stopped = again.stopped;
      }
      handled();
      const lost = this.control.disconnected({ stopped });
      if (lost) this.show(lost, cx);
      cx.notify();
    });
  }

  /**
   * After a drop during a dictation (#47): connects again while Earful may still run, waiting longer after each
   * failed try. Resolves `{client}`, or `{stopped}` when it gave up: `stopped` only when `earful status` found no
   * service; a status that did not answer in time proves nothing (#47 review).
   */
  reconnect(cx) {
    this.reconnecting ??= (async () => {
      for (let tries = 0; tries < 5; tries++) {
        if ((await serviceState(exec, this.earful?.bin)) === "stopped") return { stopped: true };
        try {
          return { client: await this.connection(cx) };
        } catch {
          // Not yet: once more after a wait.
        }
        await cx.sleep(Math.min(250 * 2 ** tries, 5_000));
      }
      return { stopped: false };
    })().finally(() => (this.reconnecting = null));
    return this.reconnecting;
  }

  applyState(state, cx) {
    const form = this.control.applyState(state);
    // A dictation that ended gives up its ownership at once, not only at the next heartbeat.
    if (!this.control.active()) this.leader.disown();
    if (form) this.show(form, cx);
    // A cancel this copy did not ask for: Earful stopping closes the connection right after (a lost dictation,
    // follow()); if it stays open, it was a cancel from elsewhere and shows "Discarded".
    if (!form) {
      awaitCancel(this.control, {
        after: (ms, fn) => cx.timer.after(ms, fn),
        show: (discarded, cx) => {
          this.show(discarded, cx);
          cx.notify();
        },
      });
    }
  }

  /**
   * Key, click and palette: start in the focused terminal, or finish our dictation (spec "Keyboard toggle"). While
   * setup waits for the practice, start setup's practice dictation instead (spec "Guided first dictation"): sink
   * `return`, no terminal, so the control shows every real state and nothing is typed anywhere.
   */
  async toggle(cx, source) {
    const c = this.control;
    if (c.pressIgnored()) return;
    const session = c.session();
    if (c.mine) {
      const elsewhere = c.elsewhere(focused()?.terminal ?? null, source);
      if (!session || session.state !== STATE.recording) {
        // A press while still starting cancels, in any pane: nothing was said yet (design 20).
        if (session?.state === STATE.starting) {
          c.cancelRequested(c.mine.id);
          await this.stop("cancel", c.mine.id, cx);
        }
        // In another pane while ours transcribes: Busy, and × there only closes it; the text is ours (design 20).
        else if (session && elsewhere) this.show({ kind: "busy", text: `Busy · in ${this.label(c.mine.terminal)}`, dismissOnly: true }, cx);
        return;
      }
      if (elsewhere) {
        // Key pressed in another pane: the dictation keeps recording for its own pane (spec "Busy states").
        this.show({ kind: "busy", text: `Busy · in ${this.label(c.mine.terminal)}` }, cx);
        return;
      }
      await this.stop("finish", c.mine.id, cx);
      return;
    }
    // Earful may have come since the mic last looked (installed by setup, or by hand): look again before setup. A
    // second press meanwhile is ignored, so two clicks never start two dictations.
    if (c.lookAgain()) {
      c.looking = true;
      try {
        await this.resolve();
      } finally {
        c.looking = false;
      }
    }
    if (c.setup || c.needsModel) {
      this.openPopup("setup");
      return;
    }
    const other = c.other();
    if (other && (await this.finishOrphan(other, cx))) return;
    if (other) {
      this.show({ kind: "busy", text: this.busyText(other) }, cx);
      return;
    }
    const practice = practiceHold(shared)?.armed === true;
    if (!practice && practiceHold(shared)) return;
    const terminal = practice ? null : (focused()?.terminal ?? null);
    if (!terminal && !practice) {
      this.show({ kind: "note", level: "info", text: "Focus a terminal to dictate" }, cx);
      return;
    }
    c.attempt(terminal);
    // Dictating with the key here, after setup, shows the person where it shows: the notice would say nothing new.
    // Setup's practice does not count: the notice says how to get the mic back.
    if (this.notice && shared(SETUP_DONE_KEY) === true) this.noticeSeen();
    // From here this copy owns the dictation: toggle and cancel come here until it ends (lib/leader.js).
    this.leader.own();
    cx.notify();
    let client;
    try {
      client = await this.connection(cx);
    } catch (e) {
      c.startFailed(null);
      if (e instanceof ConnectError && (e.kind === "setup" || e.kind.startsWith("protocol_"))) this.openPopup("setup");
      else this.show({ kind: "note", level: "error", text: "Couldn't start Earful", badge: "error" }, cx);
      return;
    }
    // The connection may show a dictation that started elsewhere meanwhile.
    if (c.other() && (await this.finishOrphan(c.other(), cx))) {
      c.startFailed(null);
      return;
    }
    if (c.other()) {
      c.startFailed(null);
      this.show({ kind: "busy", text: this.busyText(c.other()) }, cx);
      return;
    }
    // Cancelled while Earful was found or started: nothing starts (review of #76, 3).
    if (c.starting?.cancelled) {
      c.startFailed(null);
      this.leader.disown();
      this.show({ kind: "discarded" }, cx);
      return;
    }
    try {
      const params = practice ? { sink: SINK.return } : { sink: SINK["herdr-terminal"], target: targetOf(terminal) };
      const { id } = await withTimeout(client.call("dictation.start", params), "dictation.start", (ms) => cx.sleep(ms));
      // Cancelled while `dictation.start` was under way: cancelled now, so it never shows recording.
      if (c.started(id, terminal, { practice })) await this.stop("cancel", id, cx);
      // Setup follows the practice on its own connection.
      if (practice) setShared(PRACTICE_SESSION_KEY, { id });
      // The reply can come after the state events of the session, even after the one that ended it.
      this.applyState({ sessions: c.sessions, last_outcome: c.last }, cx);
    } catch (e) {
      // Sent, then the connection dropped before the reply (#47 review): Earful may record already. Once the mic has
      // connected again, the session its state lists for this mod and this pane is ours.
      const after = e?.code === CONNECTION_CLOSED && !e.unsent ? await this.startedAnyway(cx, client, terminal, practice) : "none";
      if (after === "adopted") {
        cx.notify();
        return;
      }
      // No connection could be made again: the drop says "Dictation lost" (follow), and only that (#69 review). A
      // dictation Earful started for it would record on with nobody to stop it, so the CLI cancels it.
      if (after === "unreached") {
        await this.cancelUnreached(terminal, practice);
        cx.notify();
        return;
      }
      c.starting = null;
      if (e instanceof TimeoutError) {
        // A wedged service: drop the connection, so the next press starts afresh (review of PR #16).
        client.close();
        this.show({ kind: "note", level: "error", text: "Couldn't start Earful", badge: "error" }, cx);
        return;
      }
      this.show(this.startError(e), cx);
    }
  }

  /**
   * Whether `dictation.start`, sent on `client` before it dropped, started our dictation after all: after connecting
   * again, a session of this mod for `terminal` (or the practice) that is starting or recording is adopted as ours
   * ("adopted"). "unreached": no connection could be made again; "none": connected, and Earful lists none.
   */
  async startedAnyway(cx, client, terminal, practice) {
    await client.dropHandled;
    const again = this.reconnecting ? await this.reconnecting : null;
    if (!again) return "none";
    if (!again.client) return "unreached";
    const c = this.control;
    const session = ourStart(c.sessions, terminal, practice);
    if (!session) return "none";
    // Cancelled meanwhile: the adopted session is cancelled at once, as a started one is (review of #76).
    const cancel = c.started(session.id, terminal, { practice });
    if (practice) setShared(PRACTICE_SESSION_KEY, { id: session.id });
    this.applyState({ sessions: c.sessions, last_outcome: c.last }, cx);
    if (cancel) await this.stop("cancel", session.id, cx);
    return "adopted";
  }

  /**
   * After a lost start reply with no connection to be had: `earful status` may still list the dictation Earful
   * started for it, which `earful cancel` then ends, so the microphone does not stay open (#69 review).
   */
  async cancelUnreached(terminal, practice) {
    // A failed start forgets the binary (connect); look for it again.
    if (!this.earful) await this.resolve();
    const bin = this.earful?.bin;
    if (!bin) return;
    try {
      const r = await exec(bin, ["status", "--json"], { timeout: 10_000 });
      const session = r.code === 0 ? ourStart(JSON.parse(r.stdout)?.state?.sessions ?? [], terminal, practice) : null;
      if (session) await this.stopByCli("cancel", session.id);
    } catch (e) {
      console.error(`herdr-voice: earful status failed: ${e?.message ?? e}`);
    }
  }

  /**
   * A dictation another copy of this mod started, whose copy is gone (no fresh owner lease): this copy adopts it
   * and finishes it, so the text is delivered to its own target and never lost. Returns true when it did.
   */
  async finishOrphan(session, cx) {
    if (!orphaned(session, { client: CLIENT_NAME, ownerFresh: this.leader.otherOwnerFresh() }) || !this.client) return false;
    this.control.adopt(session);
    this.leader.own();
    await this.stop("finish", session.id, cx);
    cx.notify();
    return true;
  }

  /** "Busy · in <pane>" for a dictation elsewhere (`target_label`, a terminal), else "Busy · <owner>". */
  busyText(other) {
    const where = other?.target_label;
    if (where && /^([a-z0-9][a-z0-9._-]*\/)?t[0-9a-z]+$/.test(where)) return `Busy · in ${this.label(where)}`;
    return `Busy · ${where || other?.owner || "another app"}`;
  }

  /** What a failed `dictation.start` shows. */
  startError(e) {
    const data = e?.data ?? {};
    if (e?.is?.(ERROR.busy)) return { kind: "busy", text: this.busyText(data) };
    if (e?.is?.(ERROR.target_not_found)) return { kind: "note", level: "info", text: "Focus a terminal to dictate" };
    if (e?.is?.(ERROR.error_model)) return { kind: "note", level: "error", text: "No speech model installed", action: { label: "Set up", command: "setup" }, badge: "error" };
    if (e?.is?.(ERROR.sink_unavailable)) return { kind: "note", level: "error", text: "This Earful can't type into herdr", badge: "error" };
    const failure = failureText("Couldn't start dictation", typeof data.detail === "string" ? data.detail : e?.message);
    return { kind: "note", level: "error", text: "Couldn't start dictation", action: { label: "Show", command: "show" }, badge: "error", failure };
  }

  /** × and the palette's cancel: our dictation, or in the busy state the one recording elsewhere. */
  async cancel(cx) {
    const c = this.control;
    // While the start is unanswered there is no session to cancel yet: the start cancels it (review of #76, 3).
    if (c.cancelStart()) {
      cx.notify();
      return;
    }
    // × on "Busy" while our dictation only transcribes closes the message: the text already spoken is kept.
    if (c.form?.kind === "busy" && c.form.dismissOnly && c.session()?.state !== STATE.recording) {
      c.expire(c.form.id);
      cx.notify();
      return;
    }
    const id = c.mine?.id ?? (c.form?.kind === "busy" ? c.other()?.id : null);
    if (c.form?.kind === "busy") c.expire(c.form.id);
    if (id) {
      c.cancelRequested(id);
      await this.stop("cancel", id, cx);
    }
    cx.notify();
  }

  async finish(cx) {
    const c = this.control;
    if (c.mine) await this.stop("finish", c.mine.id, cx);
  }

  /**
   * Finishes or cancels dictation `id` (`verb` "finish" or "cancel"); a session that ended meanwhile is not an error.
   * A stop is never lost to a drop (#47 review): while the mic connects again it waits for the new connection, one
   * the drop failed goes again on it (a second finds the session ended, which is harmless), and without any
   * connection it goes through `earful finish` or `earful cancel`. `cx` redraws the control while it waits.
   */
  async stop(verb, id, cx) {
    if (!id) return null;
    try {
      return await this.stopOnce(verb, id, cx);
    } finally {
      if (this.control.waiting) {
        this.control.waiting = false;
        cx?.notify();
      }
    }
  }

  async stopOnce(verb, id, cx) {
    for (let tries = 0; tries < 2; tries++) {
      // While the mic connects again, which can take a while on a busy machine, the press shows at once that it
      // waits for that (#69 review).
      if (!this.client || this.client.closed) {
        this.control.waiting = true;
        cx?.notify();
      }
      const client = await this.liveClient();
      if (!client) break;
      try {
        return await (verb === "finish" ? client.call("dictation.finish", { id }) : client.call("dictation.cancel", { id }));
      } catch (e) {
        if (e?.is?.(ERROR.session_not_found)) return null;
        if (e?.code === CONNECTION_CLOSED) {
          await client.dropHandled;
          continue;
        }
        console.error(`herdr-voice: dictation.${verb}: ${e?.message ?? e}`);
        return null;
      }
    }
    await this.stopByCli(verb, id);
    return null;
  }

  /** The open connection; after a drop, the one the mic connects again with, or null when there is none. */
  async liveClient() {
    if (this.client?.closed) await this.client.dropHandled;
    if (this.client && !this.client.closed) return this.client;
    return this.reconnecting ? ((await this.reconnecting).client ?? null) : null;
  }

  /** Finishes or cancels dictation `id` through the CLI, when no connection could be had (stop). */
  async stopByCli(verb, id) {
    // A failed start forgets the binary (connect); look for it again.
    if (!this.earful) await this.resolve();
    const bin = this.earful?.bin;
    if (!bin) return;
    try {
      const r = await exec(bin, [verb, id, "--json"], { timeout: 15_000 });
      if (r.code !== 0) console.error(`herdr-voice: earful ${verb} failed: ${r.stderr || r.stdout}`);
    } catch (e) {
      console.error(`herdr-voice: earful ${verb} failed: ${e?.message ?? e}`);
    }
  }

  /** A note's action. */
  async act(action, cx) {
    const c = this.control;
    // What a failure's Show puts in the popup (#243).
    const failure = c.form?.failure ?? null;
    if (c.form) c.expire(c.form.id);
    switch (action?.command) {
      case "insert": {
        const terminal = focused()?.terminal ?? null;
        if (!terminal) return this.show({ kind: "note", level: "info", text: "Focus a terminal to dictate" }, cx);
        let delivery;
        try {
          const client = await this.connection(cx);
          delivery = await client.call("result.deliver", { sink: SINK["herdr-terminal"], target: targetOf(terminal) });
        } catch (e) {
          return this.show({ kind: "note", level: "error", text: e?.is?.(ERROR.no_result) ? "Nothing to insert" : "Couldn't insert", badge: "error" }, cx);
        }
        const form = outcomeForm(delivery);
        if (form && form.kind !== "nomic") this.show(form, cx);
        return;
      }
      case "show":
        return this.openPopup("result", { failure });
      case "microphone":
        return this.openPopup("microphone");
      case "setup":
        return this.openPopup("setup");
      case "settings":
        return this.openPopup(undefined, { dialog: true });
      case "add-mic":
        // Into the layout shown now: this copy's layout is changed, so herdr closes this copy and starts the mic.
        try {
          await placeMic(placementIO((ms) => cx.sleep(ms)), { hidden: false, journey: this.journey });
        } catch (e) {
          this.show({ kind: "note", level: "error", text: `Couldn't add the mic: ${e?.message ?? e}` }, cx);
        }
        return;
      case "not-here":
        // This layout keeps no slot (lib/placement.js leaveOut): the hidden copy goes, so this copy closes.
        try {
          if (!(await leaveOut(layoutFiles(cx)))) this.show({ kind: "note", level: "info", text: "The mic is in this layout · Remove the mic is in the settings" }, cx);
        } catch (e) {
          this.show({ kind: "note", level: "error", text: `Couldn't change the layout: ${e?.message ?? e}` }, cx);
        }
        return;
      default:
        return;
    }
  }

  /**
   * The popup at `section` (`result`, `microphone`, `setup`); without one, setup until it has ended. `dialog`: a
   * centred dialog, as setup always is, rather than a popup at the pointer.
   */
  openPopup(section, { dialog = false, failure = null } = {}) {
    const at = section ?? (this.control.setup || shared(SETUP_DONE_KEY) !== true ? "setup" : "result");
    if (this.control.badge === "kept" && at === "result") this.control.badge = null;
    const centred = dialog || at === "setup";
    openOverlay({
      mod: "herdr-voice",
      kind: centred ? "dialog" : "popup",
      width: centred ? 460 : 380,
      height: 560,
      props: { view: "popup", section: at, journey: this.journey, ...(failure ? { failure } : {}) },
    });
  }

  /** The mic itself was clicked. */
  click(cx) {
    const c = this.control;
    if (c.noMic && !c.active()) {
      this.show({ kind: "note", level: "warning", text: "No microphone found", action: { label: "Choose microphone", command: "microphone" } }, cx);
      return;
    }
    cx.spawn(async (cx) => {
      await this.toggle(cx, "click");
      cx.notify();
    });
  }

  run(cx, body) {
    cx.spawn(async (cx) => {
      await body(cx);
      cx.notify();
    });
  }

  /** In journeys: what the control shows, as words a test can check (ADR 0021); `more` adds words. */
  record(view, more = []) {
    if (!this.journey) return;
    const shown = [view.kind, view.text, view.action?.label, view.second?.label, view.badge && `badge:${view.badge}`, view.countdown != null && "countdown", view.countdown != null && `${view.countdown}s`, view.dim && "dimmed", ...more]
      .filter(Boolean);
    const value = { shown, held: Boolean(this.control.form) };
    const text = JSON.stringify(value);
    if (text === this.recorded) return;
    this.recorded = text;
    setShared(JOURNEY_KEY, value);
  }

  /** Whether this copy draws the level meter, so a level is worth a redraw. */
  drawsMeter() {
    return true;
  }

  /**
   * What the control shows now, and whether this copy draws it (a copy without the mic draws only while it has
   * something to say). `hovered`: as if the pointer were on it.
   */
  current({ hovered = this.hovered } = {}) {
    // herdr renders when the focus moves: record it at once, so a key pressed right after reaches this window.
    if (!checking()) this.leader.sync();
    const view = this.control.view({ terminal: focused()?.terminal != null, hovered, practice: practiceHold(shared)?.armed === true });
    // In journeys the countdown holds still until released, as timed forms do: it changes every second, and a
    // screenshot needs a still window.
    if (this.journey) {
      if (view.countdown == null) this.heldCountdown = null;
      else view.countdown = this.heldCountdown ??= view.countdown;
    }
    const drawn = this.onScreen() || drawnWhenHidden(view, { practice: this.control.mine?.practice === true || practiceHold(shared)?.armed === true });
    return { view, drawn };
  }

  render(cx) {
    const t = theme();
    const { view, drawn } = this.current();
    // Journeys see what is drawn, not what would be.
    this.record(drawn ? view : { kind: "nothing" });
    if (!drawn) return div();
    const iconButton = (id, icon, label, onClick, color) =>
      div()
        .id(id)
        .size(26)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(6)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .accessibility_label(label)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          onClick(cx);
        })
        .child(svg(ICON(icon)).size(16).text_color(color ?? t.foreground));
    const cancel = iconButton("hv-cancel", "cancel", "Cancel dictation", (cx) => this.run(cx, (cx) => this.cancel(cx)), t.muted);
    const word = (text, color) => div().flex_none().whitespace_nowrap().text_size(TEXT_PX).text_color(color ?? t.foreground).child(text);

    let content;
    switch (view.kind) {
      case "recording":
        content = h_flex()
          .gap(4)
          .items_center()
          .child(cancel)
          .child(this.meter(t, view.levels))
          .when(view.countdown != null, (el) => el.child(word(`${view.countdown}s`, t.working).font_medium()))
          .child(iconButton("hv-finish", "stop", "Finish dictation", (cx) => this.run(cx, (cx) => this.finish(cx)), t.blocked));
        break;
      case "starting":
        content = h_flex()
          .gap(6)
          .items_center()
          .child(this.moving(svg(ICON("mic")).size(18).flex_none().text_color(t.foreground), (el) => el.loop("opacity", { from: 0.35, to: 1, period: 1000 })))
          .child(word(view.text, t.muted))
          .when(view.cancel, (el) => el.child(cancel));
        break;
      case "transcribing":
        content = h_flex()
          .gap(6)
          .items_center()
          .child(this.moving(svg(ICON("ring")).size(18).flex_none().text_color(t.accent), (el) => el.spin(900)))
          .child(word(view.text, t.muted))
          .when(view.cancel, (el) => el.child(cancel));
        break;
      case "busy":
        // The words are cut to fit (lib/control.js); should the font run wider, they give way, never the ×.
        content = h_flex()
          .gap(6)
          .items_center()
          .min_w_0()
          .child(svg(ICON("mic")).size(18).flex_none().text_color(t.working))
          .child(div().flex_1().min_w_0().truncate().text_size(TEXT_PX).text_color(t.foreground).child(view.text))
          .child(cancel);
        break;
      case "discarded":
        content = h_flex().gap(6).items_center().child(svg(ICON("cancel")).size(18).flex_none().text_color(t.muted)).child(word(view.text, t.muted));
        break;
      case "note": {
        const dot = { error: t.blocked, warning: t.working, success: t.done, info: t.accent }[view.level] ?? t.accent;
        content = h_flex()
          .gap(8)
          .items_center()
          .child(
            view.level === "warning"
              ? svg(ICON("warning")).size(16).flex_none().text_color(dot)
              : div().size(8).rounded_full().flex_none().bg(dot),
          )
          .child(word(view.text))
          .when(Boolean(view.action), (el) =>
            el.child(
              div()
                .id("hv-action")
                .flex_none()
                .px(8)
                .py(2)
                .rounded(6)
                .bg(t.raised)
                .text_size(TEXT_PX)
                .font_medium()
                .text_color(t.foreground)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.run(cx, (cx) => this.act(view.action, cx));
                })
                .child(view.action.label),
            ),
          )
          .when(Boolean(view.second), (el) =>
            el.child(
              div()
                .id("hv-second")
                .flex_none()
                .px(8)
                .py(2)
                .rounded(6)
                .text_size(TEXT_PX)
                .text_color(t.muted)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.run(cx, (cx) => this.act(view.second, cx));
                })
                .child(view.second.label),
            ),
          );
        break;
      }
      case "inserted":
        content = svg(ICON("check")).size(18).text_color(t.done);
        break;
      case "nomic":
        content = svg(ICON("mic-off")).size(18).text_color(t.muted);
        break;
      default:
        content = div()
          .relative()
          .size(18)
          .child(svg(ICON("mic")).size(18).text_color(t.foreground))
          .when(Boolean(view.badge), (el) =>
            el.child(
              div()
                .absolute()
                .top(-2)
                .right(-3)
                .size(7)
                .rounded_full()
                .bg({ setup: t.accent, kept: t.working, error: t.blocked }[view.badge] ?? t.accent),
            ),
          );
    }
    const clickable = view.size === "minimal";
    // A note with an action runs it wherever it is clicked, as herdr's notifications do.
    const noteAction = view.kind === "note" && view.action ? view.action : null;
    return h_flex()
      .id("hv-mic")
      .h(32)
      .w(view.width)
      .transition("width", { duration: 200, easing: "ease-out" })
      .overflow_hidden()
      .items_center()
      .justify_center()
      .px(view.size === "minimal" ? 0 : 6)
      .when(Boolean(view.dim), (el) => el.opacity(0.45))
      .accessibility_label(view.text ?? "Dictate")
      .on_hover((hovered, cx) => {
        if (this.hovered === hovered) return;
        this.hovered = hovered;
        cx.notify();
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        this.openPopup("microphone");
      })
      .when(clickable, (el) =>
        el
          .cursor_pointer()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.click(cx)),
      )
      .when(Boolean(noteAction), (el) =>
        el
          .cursor_pointer()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.run(cx, (cx) => this.act(noteAction, cx))),
      )
      .child(content);
  }

  /**
   * The pulse of "Starting" and the spin of "Transcribing". In journeys they hold still, as the countdown does: a
   * screenshot needs a still window (scripts/journeys/lib/herdr.ts, `shot`).
   */
  moving(el, animate) {
    return this.journey ? el : animate(el);
  }

  /** The level meter: bars that follow the latest levels Earful sent, flat at their minimum in silence. */
  meter(t, levels) {
    return h_flex()
      .h(18)
      .w(128)
      .px(6)
      .gap(4)
      .items_center()
      .justify_center()
      .children(
        levels.map((level, i) =>
          div()
            .id(`hv-bar-${i}`)
            .w(4)
            .h(barHeight(level))
            .rounded(2)
            .bg(t.foreground)
            .transition("height", { duration: 90, easing: "ease-out" }),
        ),
      );
  }
}

/**
 * Layout files by name, for lib/placement.js keepSlot and leaveOut: `read` gives `{text, tree}` (null: no file or
 * not JSON); `write` is refused unless the file's text is still `expected` (null: no file), so a layout changed
 * since it was read is never written over.
 */
function layoutFiles(cx) {
  return { ...placementIO((ms) => cx.sleep(ms)), catchKey: (journey) => ToastMic.open(journey) };
}

/**
 * Gives a layout herdr switched to the mic's slot when it has none (lib/placement.js `keepSlot`, design 24). herdr
 * closes the old layout's copies before it loads the new one, and a closing copy has only 250 ms, often too little
 * to see the new layout's name. So the closing mic opens this: an empty window overlay, which outlives the switch
 * (herdr closes windows before it closes the copies). It waits up to a second for the new name, places the hidden
 * copy if needed, and closes itself. A close for any other reason (a change to the same layout) sees no new name.
 */
class SlotKeeper {
  static open(from, journey) {
    openOverlay({ mod: "herdr-voice", kind: "window", frame: "none", props: { view: "keeper", from, journey } });
  }

  init(_props, cx) {
    const p = props() ?? {};
    if (checking()) return;
    cx.spawn(async (cx) => {
      try {
        const files = layoutFiles(cx);
        await keepSlot(
          { ...files, catchKey: () => files.catchKey(p.journey === true) },
          { from: p.from, setupDone: shared(SETUP_DONE_KEY) === true && !uninstalling(shared), journey: p.journey === true, waitMs: 1000 },
        );
      } finally {
        closeOverlay(p.overlay);
      }
    });
  }

  render() {
    return div();
  }
}

/**
 * On herdr's "Herdr" (`main`), which takes no slot (keepSlot): the mic as herdr notifications (design 24). A window
 * herdr keeps with that layout and opens again whenever it shows, even after a restart. It draws nothing, so it has
 * no size and takes no clicks; it is a copy of the mic without the mic, so the key dictates here as anywhere, and
 * what a copy without the mic would draw it posts as one herdr notification at a time (lib/control.js `toastFor`):
 * Starting, Recording and Transcribing with a click to cancel, then the result or the note. It says once that the
 * layout has no mic, with "Add the mic", and the "Inserted" notification points to it again. "Not here" (the
 * palette's "Voice: no mic spot in this layout") closes it for good.
 */
class ToastMic extends Mic {
  static open(journey) {
    openOverlay({ mod: "herdr-voice", kind: "window", frame: "none", key: "herdr-voice-key", keep: true, props: { view: "catcher", journey, notice: NOTICE.switched } });
  }

  init(initProps, cx) {
    const p = props() ?? {};
    this.overlay = p.overlay;
    // The notification shown now, `{key, id, token}`; `token` names it in its click's command (lib/control.js
    // `toastAction`), so only a click on it acts.
    this.toast = null;
    this.posted = 0;
    // herdr keeps a window with the layout shown when it opens it, which a quick switch can make another layout
    // than "Herdr" (review of #64): there it would answer the key beside the mic. Closed this way, it stays closed.
    this.off = !checking() && (shared("layout") !== "main" || uninstalling(shared));
    if (this.off) {
      closeOverlay(this.overlay);
      return;
    }
    super.init(initProps, cx);
  }

  onScreen() {
    return false;
  }

  drawsMeter() {
    return false;
  }

  async command(command, cx) {
    const click = toastClick(command, this.toast?.token ?? null);
    if (click === "cancel") return this.cancel(cx);
    if (click === "act") return super.command("act", cx);
    return super.command(command, cx);
  }

  async act(action, cx) {
    if (action?.command !== "not-here") return super.act(action, cx);
    const out = shared(OPT_OUT_KEY);
    setShared(OPT_OUT_KEY, [...(Array.isArray(out) ? out.filter((n) => n !== "main") : []), "main"]);
    closeOverlay(this.overlay);
  }

  async close() {
    if (this.off) return;
    this.post(null);
    await super.close();
  }

  /** Posts `toast` in place of the one this copy posted last; null closes it. */
  post(toast) {
    if ((toast?.key ?? null) === (this.toast?.key ?? null)) return;
    if (this.toast) closeOverlay(this.toast.id);
    if (!toast) {
      this.toast = null;
      return;
    }
    const token = `${this.leader.id}-${++this.posted}`;
    const action = toast.click ? toastAction(toast.click, token) : undefined;
    const id = notify({ title: toast.title, body: toast.body, level: toast.level, timeout: toast.timeout, action });
    this.toast = { key: toast.key, id, token, action: action?.name ?? null };
  }

  render() {
    if (this.off || checking()) return div();
    // "Voice: uninstall" runs: this kept window closes for good (add-uninstall design 5).
    if (uninstalling(shared)) {
      this.off = true;
      this.post(null);
      closeOverlay(this.overlay);
      return div();
    }
    // No pointer can hover it: it offers what the hovered mic offers.
    const { view, drawn } = this.current({ hovered: true });
    const toast = drawn ? toastFor(view, { ms: this.control.form?.ms, limitMs: this.control.session()?.limit_ms }) : null;
    this.post(toast);
    // On "Herdr" herdr's own toast draws the notification, which the journeys cannot read: the mod records it, and
    // the command its click runs, which a journey runs as the click would.
    this.record(drawn ? view : { kind: "nothing" }, this.toast ? ["toast", toast.title, toast.body, this.toast.action && `click:${this.toast.action}`] : []);
    return div();
  }
}

/**
 * A kept, empty window (like ToastMic, it draws nothing and takes no clicks) that answers the mod's commands where no
 * mic runs (add-uninstall design 6), as herdr delivers `herdr-voice.<command>` only to copies that run:
 * - Until setup has ended (`key` herdr-voice-listener, opened whenever the popup opens before then): "Voice:
 *   settings", "Voice: start/stop dictation" and the others open setup instead of herdr's "unknown command".
 * - In a layout said "Not here" to (`layout`, its key herdr-voice-listener-<layout>, opened by lib/placement.js
 *   leaveOut and keepSlot): start/stop and the settings open the settings with "This layout has no mic" and "Add the
 *   mic", as 0.1.4's palette entry did there.
 * Either way "Voice: uninstall" opens its dialog. It closes itself for good once it is not needed: setup has ended,
 * the layout is off the "Not here" list (Add the mic), or the mod is being uninstalled. herdr keeps it with the layout
 * shown when it opened and opens it again there.
 */
/** In journeys the listener says here that it runs. */
const LISTENER_KEY = "journey.shown.herdr-voice/listener";

class Listener {
  init(_props, cx) {
    const p = props() ?? {};
    this.overlay = p.overlay;
    // Only the journeys' copy of the mod (lib/journey.js) turns journey mode on here, never a layout's prop: in a
    // journey it was on whatever the prop said, and in the released mod nothing a person's files hold changes it.
    this.journey = JOURNEY;
    /** The layout said "Not here" to that it answers for, or null: the listener until setup has ended. */
    this.layout = typeof p.layout === "string" ? p.layout : null;
    this.off = false;
    // Its entry in the copies' election (lib/leader.js): a focused listener keeps a mic in another window from acting
    // on the same command (re-review of #159).
    this.leader = new Leader({ id: copyId(), get: shared, set: setShared, active: () => appWindow()?.active === true, listener: true });
    if (checking()) return;
    if (this.done()) return;
    this.leader.beat();
    cx.timer.every(HEARTBEAT_MS, () => {
      if (!this.off) this.leader.beat();
    });
    // In a journey sandbox it says that it runs, as it is an overlay of the mod (tests/journeys/helpers.ts).
    cx.spawn(async () => {
      if (this.journey && !this.off) setShared(LISTENER_KEY, { shown: ["listening"] });
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (this.done()) return;
        this.leader.sync();
        // A mic or its slot answers (Mic.command) as the leader picks it; one in another herdr window never stands
        // in for this one (lib/leader.js copyAnswers, the review of #159).
        if (copyAnswers(shared, Date.now(), { ownActive: appWindow()?.active === true })) continue;
        const action = listenerAction(command, { setupDone: shared(SETUP_DONE_KEY) === true });
        if (action === "uninstall") openUninstall(this.journey);
        else if ((action === "setup" || action === "settings") && !openPopupId(shared)) {
          const at = action === "setup" ? { section: "setup" } : { section: "result", noMic: true };
          openOverlay({ mod: "herdr-voice", kind: "dialog", width: 460, height: 560, props: { view: "popup", ...at, journey: this.journey } });
        }
        cx.notify();
      }
    });
  }

  /** Not needed any more (see the class): closes this window for good; returns whether it did. */
  done() {
    if (this.off) return true;
    if (!uninstalling(shared)) {
      if (this.layout === null && shared(SETUP_DONE_KEY) !== true) return false;
      const out = shared(OPT_OUT_KEY);
      if (this.layout !== null && Array.isArray(out) && out.includes(this.layout)) return false;
    }
    this.off = true;
    if (this.journey) setShared(LISTENER_KEY, { shown: [] });
    this.leader.release();
    closeOverlay(this.overlay);
    return true;
  }

  close() {
    if (this.journey) setShared(LISTENER_KEY, { shown: [] });
    if (!checking()) this.leader.release();
  }

  render() {
    if (!checking()) this.done();
    return div();
  }
}

/** A level as Earful sends it (0..1 on a decibel scale from -60 dBFS) as a bar height: 3 px in silence, 16 px at full. */
export function barHeight(level) {
  const v = Math.max(0, Math.min(1, Number(level) || 0));
  return Math.round(3 + 13 * v);
}
