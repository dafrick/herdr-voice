// What the inline mic shows (mod/lib/control.js; herdr-app-ui spec).
import { mock, test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { Control, DURATION, NO_MESSAGE, SIZE, TOAST_SLACK_MS, TOAST_START_MS, UNCONFIRMED_CANCEL_MS, awaitCancel, drawnWhenHidden, failureText, hiddenForm, noticeDue, noticeForm, orphaned, outcomeForm, startFailure, targetOf, textWidth, toastAction, toastClick, toastFor } from "../../mod/lib/control.js";
// @ts-expect-error -- the mod is plain JavaScript without types
import { NOTICE } from "../../mod/lib/placement.js";

const session = (state: string, extra: Record<string, unknown> = {}) => ({
  id: "d-1", state, owner: "herdr-voice", started_at: "", recorded_ms: 1000, limit_ms: 300_000, target_label: "t1", device: "", ...extra,
});

function started() {
  const c = new Control();
  c.attempt("t1");
  c.started("d-1", "t1");
  return c;
}

test("idle is the minimal mic, dimmed without a focused terminal", () => {
  const c = new Control();
  assert.equal(c.view({ terminal: true }).size, "minimal");
  assert.equal(c.view({ terminal: true }).dim, false);
  assert.equal(c.view({ terminal: false }).dim, true);
});

test("starting, recording and transcribing take the small, expanded and small sizes", () => {
  const c = started();
  assert.equal(c.view().kind, "starting");
  c.applyState({ sessions: [session("starting")], last_outcome: null });
  assert.deepEqual([c.view().size, c.view().text], ["small", "Starting"]);
  c.applyState({ sessions: [session("recording")], last_outcome: null });
  assert.equal(c.view().size, "expanded");
  assert.equal(c.view().countdown, null);
  c.applyState({ sessions: [session("transcribing")], last_outcome: null });
  assert.deepEqual([c.view().size, c.view().text, c.view().cancel], ["small", "Transcribing", false]);
  assert.equal(c.view({ hovered: true }).cancel, true);
});

test("the last 30 seconds show a countdown and widen the control", () => {
  const c = started();
  c.applyState({ sessions: [session("recording", { recorded_ms: 271_000 })], last_outcome: null });
  assert.equal(c.view().countdown, 29);
  assert.ok(c.view().width > new Control().view().width);
});

test("levels follow our recording only", () => {
  const c = started();
  assert.equal(c.applyLevel({ id: "d-2", levels: [1, 1, 1, 1, 1, 1, 1, 1] }), false);
  assert.equal(c.applyLevel({ id: "d-1", levels: [0, 0.5, 2, -1, 0, 0, 0, 0] }), true);
  assert.deepEqual(c.levels.slice(0, 4), [0, 0.5, 1, 0]);
});

test("outcomes: none on success or cancel; the fallbacks say where the text went", () => {
  const out = (code: string, extra = {}) => outcomeForm({ id: "d-1", code, notes: [], at: "", ...extra });
  assert.equal(out("inserted").kind, "inserted");
  assert.equal(out("cancelled").kind, "discarded");
  assert.equal(out("no_speech").text, "Didn't hear anything");
  for (const reason of ["target_gone", "insert_failed", "too_large"]) {
    const f = out("fallback_copied", { reason });
    assert.deepEqual([f.text, f.level, f.action.label], ["Copied to clipboard", "warning", "Insert"]);
  }
  assert.deepEqual([out("kept", { reason: "clipboard_unavailable" }).text, out("kept").action.label], ["Couldn't copy · text kept", "Show"]);
  assert.equal(out("inserted", { notes: [{ code: "mic_lost" }] }).kind, "inserted");
  assert.deepEqual([out("error_no_mic").kind, out("error_no_mic").text], ["nomic", "No microphone found"]);
  const fallback = outcomeForm({ id: "d-1", code: "inserted", notes: [{ code: "device_fallback" }], at: "" }, "Built-in Mic");
  assert.deepEqual([fallback.text, fallback.action.label, fallback.delivered], ["Using Built-in Mic", "Change", true]);
  assert.equal(out("inserted").delivered, true);
  assert.equal(out("kept").delivered, undefined);
  const joined = out("inserted", { notes: [{ code: "joined_lines" }] });
  assert.deepEqual([joined.text, joined.level, joined.action], ["Joined into one line", "info", undefined]);
  assert.equal(joined.delivered, true);
  assert.equal(out("error_mic", { detail: "USB Mic" }).text, "Couldn't use USB Mic");
  assert.equal(out("something_new").text, "Dictation failed");
});

test("a failed dictation's Show carries what went wrong, in Earful's words, for the popup (#243)", () => {
  const out = (code: string, extra = {}) => outcomeForm({ id: "d-1", code, notes: [], at: "", ...extra });
  const crashed = out("error_model", { detail: "transcription failed: the speech engine stopped: the channel closed" });
  assert.deepEqual([crashed.text, crashed.action.label], ["Couldn't transcribe", "Show"]);
  assert.deepEqual(crashed.failure, { title: "Couldn't transcribe", detail: "Transcription failed: the speech engine stopped: the channel closed." });
  assert.deepEqual(out("error_model").failure, { title: "Couldn't transcribe", detail: "Earful gave no reason." });
  const broken = out("error_internal", { detail: "No speech engine build found. Reinstall Earful." });
  assert.deepEqual([broken.text, broken.action.label], ["Dictation failed", "Show"]);
  assert.deepEqual(broken.failure, { title: "Dictation failed", detail: "No speech engine build found. Reinstall Earful." });
  assert.deepEqual(out("something_new").failure, { title: "Dictation failed", detail: "Earful gave no reason." });
  // A detail is one line: a line break or control character in it never reaches the popup.
  assert.deepEqual(out("error_model", { detail: "first\nsecond\u0007" }).failure, { title: "Couldn't transcribe", detail: "First second." });
  // Nothing that hides or reorders text reaches the popup (defence in depth: Earful refuses them in a worker's words).
  assert.deepEqual(failureText("Couldn't transcribe", "a\u202Eb\u200Bc\u2066d\u2069e\uFEFF\u00AD"), { title: "Couldn't transcribe", detail: "Abcde." });
  // A long detail is cut, so the popup's buttons stay in view.
  const long = failureText("Dictation failed", "x".repeat(1000)).detail;
  assert.equal(long.length, 300);
  assert.ok(long.endsWith("…"));
  // The other notes with Show have what they show already (the kept text), and the others have no Show.
  assert.equal(out("kept").failure, undefined);
  assert.equal(out("error_mic", { detail: "USB Mic" }).failure, undefined);
});

test("a failed start's Show says why in plain words, never the mod's own developer text (#243 review)", () => {
  const title = "Couldn't start dictation";
  // Earful's detail, when it sent one.
  assert.deepEqual(startFailure({ name: "EarfulError", code: -32000, message: "internal", data: { code: "x", detail: "the recorder is stuck" } }), { title, detail: "The recorder is stuck." });
  // The mod's own failures, in plain words.
  const timeout = Object.assign(new Error("dictation.start did not answer within 10 s"), { name: "TimeoutError" });
  assert.deepEqual(startFailure(timeout), { title, detail: "Earful didn't answer." });
  const closed = Object.assign(new Error("could not send dictation.start: queue"), { name: "EarfulError", code: -32099 });
  assert.deepEqual(startFailure(closed), { title, detail: "The connection to Earful closed." });
  const reach = Object.assign(new Error("connect failed"), { name: "ConnectError", kind: "start" });
  assert.deepEqual(startFailure(reach), { title, detail: "Couldn't reach Earful." });
  // Anything else: no developer text.
  assert.deepEqual(startFailure(new Error("TypeError: x is undefined")), { title, detail: "Earful gave no reason." });
  assert.deepEqual(startFailure(undefined), { title, detail: "Earful gave no reason." });
});

test("after the GPU engine crashed, the control says Earful runs on the CPU and opens the settings", () => {
  // isolate-speech-engine design 9: the retried dictation was delivered; the note wins over the others, once.
  for (const code of ["inserted", "returned", "copied"]) {
    const f = outcomeForm({ id: "d-1", code, notes: [{ code: "joined_lines" }, { code: "gpu_fallback" }], at: "" }, "");
    assert.deepEqual([f.kind, f.level, f.text, f.action.label, f.action.command, f.delivered], ["note", "warning", "GPU crashed · now on CPU", "Settings", "settings", true]);
  }
  // A dictation that failed on the CPU too says so first; the popup still explains the switch.
  const failed = outcomeForm({ id: "d-1", code: "error_model", notes: [{ code: "gpu_fallback" }], at: "" }, "");
  assert.equal(failed.text, "Couldn't transcribe");
  const quiet = outcomeForm({ id: "d-1", code: "no_speech", notes: [{ code: "gpu_fallback" }], at: "" }, "");
  assert.deepEqual([quiet.text, quiet.action.command], ["GPU crashed · now on CPU", "settings"]);
});

test("a microphone lost before any speech says so, not that nothing was heard (rc.1 UX trial)", () => {
  const lost = outcomeForm({ id: "d-1", code: "no_speech", notes: [{ code: "mic_lost" }], at: "" });
  assert.deepEqual([lost.kind, lost.text, lost.level, lost.action], ["note", "Lost the microphone", "warning", { label: "Choose microphone", command: "microphone" }]);
});

test("our outcome ends the dictation and shows its form once", () => {
  const c = started();
  c.applyState({ sessions: [session("recording")], last_outcome: null });
  const outcome = { id: "d-1", code: "fallback_copied", reason: "target_gone", notes: [], at: "" };
  const form = c.applyState({ sessions: [], last_outcome: outcome });
  assert.equal(form.text, "Copied to clipboard");
  assert.equal(c.view().text, "Copied to clipboard");
  assert.equal(c.applyState({ sessions: [], last_outcome: outcome }), null);
  c.expire(form.id);
  assert.equal(c.view().kind, "mic");
});

test("someone else's outcome does not touch the control", () => {
  const c = new Control();
  assert.equal(c.applyState({ sessions: [], last_outcome: { id: "d-9", code: "kept", notes: [], at: "" } }), null);
  assert.equal(c.view().kind, "mic");
});

test("no microphone shows the crossed-out mic until the next attempt, and returns its form for a hidden copy", () => {
  const c = started();
  const form = c.applyState({ sessions: [], last_outcome: { id: "d-1", code: "error_no_mic", notes: [], at: "" } });
  assert.equal(form.text, "No microphone found");
  assert.equal(c.view().kind, "nomic");
  c.attempt("t1");
  assert.equal(c.view().kind, "starting");
});

test("a lost connection loses our dictation, and only then says so", () => {
  assert.equal(new Control().disconnected(), null);
  const c = started();
  assert.equal(c.disconnected().text, "Dictation lost · Earful stopped");
  assert.equal(c.active(), false);
  // Only when it is known that Earful stopped does the mic say so (#47 review, finding 3).
  assert.equal(started().disconnected({ stopped: false }).text, "Dictation lost · Couldn't reach Earful");
});

test("busy shows over the recording and names where it is", () => {
  const c = started();
  c.applyState({ sessions: [session("recording")], last_outcome: null });
  c.show({ kind: "busy", text: "Busy · in agent" });
  assert.deepEqual([c.view().kind, c.view().text, c.view().cancel], ["busy", "Busy · in agent", true]);
});

test("the setup badge shows while Earful is missing", () => {
  const c = new Control();
  c.setup = { need: "install", message: "" };
  assert.equal(c.view().badge, "setup");
});

test("targets split machine and terminal", () => {
  assert.deepEqual(targetOf("t7"), { terminal: "t7" });
  assert.deepEqual(targetOf("vps/t7"), { machine: "vps", terminal: "t7" });
});

test("a start answered after its session already ended still shows the outcome", () => {
  const c = new Control();
  c.attempt("t1");
  c.applyState({ sessions: [], last_outcome: { id: "d-1", code: "no_speech", notes: [], at: "" } });
  c.started("d-1", "t1");
  const form = c.applyState({ sessions: c.sessions, last_outcome: c.last });
  assert.equal(form.text, "Didn't hear anything");
  assert.equal(c.active(), false);
});

test("sizes follow the canvas: minimal 40, small 110–200, expanded 200", () => {
  const c = new Control();
  assert.equal(c.view().width, 40);
  c.show({ kind: "discarded" });
  assert.equal(c.view().width, 115, "“Discarded” at 14 px");
  c.show({ kind: "busy", text: "Busy · in a pane with a very long name indeed" });
  const busy = c.view().width;
  assert.ok(busy > 190 && busy <= 200, `${busy}: at most 200, its words shortened to fit`);
  const r = started();
  r.applyState({ sessions: [session("recording")], last_outcome: null });
  assert.equal(r.view().width, 200);
});

test("the device a session used names the fallback", () => {
  const c = started();
  c.applyState({ sessions: [session("recording", { device: "Built-in Mic" })], last_outcome: null });
  const form = c.applyState({ sessions: [], last_outcome: { id: "d-1", code: "inserted", notes: [{ code: "device_fallback" }], at: "" } });
  assert.equal(form.text, "Using Built-in Mic");
});

test("a missing model shows the setup badge until Earful has one", () => {
  const c = new Control();
  c.applyState({ sessions: [], last_outcome: null, needs: ["model"] });
  assert.equal(c.view().badge, "setup");
  c.applyState({ sessions: [], last_outcome: null });
  assert.equal(c.view().badge, null);
});

test("a dictation whose copy is gone is finished by the copy that acts, and its outcome shows there", () => {
  const s = session("recording", { id: "d-7", owner: "herdr-voice", target_label: "t4" });
  assert.equal(orphaned(s, { client: "herdr-voice", ownerFresh: false }), true);
  assert.equal(orphaned(s, { client: "herdr-voice", ownerFresh: true }), false, "its copy still owns it");
  assert.equal(orphaned({ ...s, owner: "t3-code" }, { client: "herdr-voice", ownerFresh: false }), false, "another app's");
  const c = new Control();
  c.applyState({ sessions: [s], last_outcome: null });
  c.adopt(s);
  assert.equal(c.view().kind, "recording");
  c.applyState({ sessions: [], last_outcome: { id: "d-7", code: "inserted", notes: [], at: "" } });
  assert.equal(c.view().kind, "inserted", "the text went to t4, as when it started");
});

test("without the mic, the control shows only while it has something to say (spec \"Control without the mic\")", () => {
  const c = new Control();
  assert.equal(drawnWhenHidden(c.view()), false, "the resting mic is not drawn");
  c.attempt("t1");
  assert.equal(drawnWhenHidden(c.view()), true, "Starting");
  c.started("d-1", "t1");
  c.applyState({ sessions: [session("recording")], last_outcome: null });
  assert.equal(drawnWhenHidden(c.view()), true, "recording");
  c.applyState({ sessions: [session("transcribing")], last_outcome: null });
  assert.equal(drawnWhenHidden(c.view()), true, "Transcribing");
  const done = c.applyState({ sessions: [], last_outcome: { id: "d-1", code: "inserted", notes: [], at: "" } });
  assert.equal(drawnWhenHidden(c.view()), true, "the check mark");
  c.expire(done.id);
  assert.equal(drawnWhenHidden(c.view()), false, "gone again once the check mark ends");
  c.note("Didn't hear anything");
  assert.equal(drawnWhenHidden(c.view()), true, "notes");
});

test("without the mic, no microphone is a note, since the crossed-out mic is a resting form", () => {
  const c = started();
  const form = c.applyState({ sessions: [], last_outcome: { id: "d-1", code: "error_no_mic", notes: [], at: "" } });
  const note = hiddenForm(form);
  assert.deepEqual([note.kind, note.text, note.action.label], ["note", "No microphone found", "Choose microphone"]);
  assert.equal(hiddenForm({ kind: "discarded" }).kind, "discarded", "other forms stay as they are");
});

test("widths are estimated for 14 px words (spec \"Readable words on the control\")", () => {
  assert.equal(textWidth("Transcribing"), Math.ceil(12 * 14 * 0.53));
});

test("without the mic, setup's practice is not drawn: setup shows its bars and how it ended (key only)", () => {
  const c = new Control();
  c.attempt(null);
  assert.equal(drawnWhenHidden(c.view(), { practice: true }), false, "Starting, while setup waits for the practice");
  c.started("d-1", null, { practice: true });
  c.applyState({ sessions: [session("recording", { target_label: "" })], last_outcome: null });
  assert.equal(drawnWhenHidden(c.view(), { practice: c.mine?.practice === true }), false, "recording the practice");
});

test("a cancel this copy did not ask for, then the connection closing, is a lost dictation, not Discarded", () => {
  const c = started();
  c.applyState({ sessions: [session("recording")], last_outcome: null });
  // Earful stopping (SIGTERM) cancels the session, then closes the connection.
  assert.equal(c.applyState({ sessions: [], last_outcome: { id: "d-1", code: "cancelled", notes: [], at: "" } }), null);
  assert.equal(c.view().kind, "mic", "nothing is said yet: the cancel may be Earful stopping");
  const lost = c.disconnected();
  assert.equal(lost.text, "Dictation lost · Earful stopped");
});

test("a cancel this copy did not ask for, with the connection still open, is Discarded once confirmed", () => {
  const c = started();
  c.applyState({ sessions: [], last_outcome: { id: "d-1", code: "cancelled", notes: [], at: "" } });
  const form = c.confirmCancel("d-1");
  assert.equal(form.kind, "discarded");
  assert.equal(c.disconnected(), null, "nothing is lost after that");
});

test("a cancel this copy asked for is Discarded at once", () => {
  const c = started();
  c.cancelRequested("d-1");
  const form = c.applyState({ sessions: [], last_outcome: { id: "d-1", code: "cancelled", notes: [], at: "" } });
  assert.equal(form.kind, "discarded");
});

test("Busy with a long pane name shortens the name, so its × stays in view (review of #46, new 5)", () => {
  const c = new Control();
  c.show({ kind: "busy", text: "Busy · in frontend-api-gateway-staging" });
  const v = c.view();
  assert.equal(v.cancel, true);
  assert.ok(v.text.startsWith("Busy · in front"), v.text);
  assert.ok(v.text.endsWith("…"), v.text);
  // Icon, gaps, the words and × fit in the width the control takes.
  assert.ok(12 + 18 + 6 + textWidth(v.text) + 28 + 12 <= v.width, `${v.text} in ${v.width} px`);
  assert.ok(v.width <= SIZE.smallMax);
  c.show({ kind: "busy", text: "Busy · in agent" });
  assert.equal(c.view().text, "Busy · in agent", "a short name stays whole");
});

test("a new attempt forgets an unconfirmed cancel, so its Discarded never lands on the new dictation (review of #46, new 6)", () => {
  const c = started();
  c.applyState({ sessions: [], last_outcome: { id: "d-1", code: "cancelled", notes: [], at: "" } });
  c.attempt("t1");
  assert.equal(c.confirmCancel("d-1"), null);
  assert.equal(c.view().kind, "starting");
});

test("without the mic, the practice's no-microphone note stays a practice form (review of #46, new 7)", () => {
  const c = new Control();
  c.attempt(null);
  c.started("d-1", null, { practice: true });
  const form = c.applyState({ sessions: [], last_outcome: { id: "d-1", code: "error_no_mic", notes: [], at: "" } });
  const note = hiddenForm(form);
  assert.deepEqual([note.kind, note.practice], ["note", true]);
});

test("a cancel from elsewhere shows Discarded after 800 ms while the connection stays open; Earful stopping first loses it (review of #46, new 8)", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const after = (ms: number, fn: () => void) => setTimeout(fn, ms);
    const cancelled = { sessions: [], last_outcome: { id: "d-1", code: "cancelled", notes: [], at: "" } };
    // Connection stays open: Discarded, once the wait is over.
    const open = started();
    const shown: { kind: string }[] = [];
    assert.equal(open.applyState(cancelled), null);
    awaitCancel(open, { after, show: (f: { kind: string }) => shown.push(f) });
    mock.timers.tick(UNCONFIRMED_CANCEL_MS - 1);
    assert.deepEqual(shown, [], "nothing before the wait is over");
    mock.timers.tick(1);
    assert.deepEqual(shown.map((f) => f.kind), ["discarded"]);
    // Earful stopping: the connection closes within the wait, the dictation is lost and the timer shows nothing.
    const stopped = started();
    const later: unknown[] = [];
    stopped.applyState(cancelled);
    awaitCancel(stopped, { after, show: (f: unknown) => later.push(f) });
    mock.timers.tick(100);
    assert.equal(stopped.disconnected()?.text, "Dictation lost · Earful stopped");
    mock.timers.tick(UNCONFIRMED_CANCEL_MS);
    assert.deepEqual(later, []);
    // A cancel this copy asked for needs no wait.
    const own = started();
    own.cancelRequested("d-1");
    assert.equal(own.applyState(cancelled)?.kind, "discarded");
    let scheduled = false;
    awaitCancel(own, { after: () => (scheduled = true), show: () => {} });
    assert.equal(scheduled, false);
  } finally {
    mock.timers.reset();
  }
});

test("a press looks for Earful again only for a setup state from the disk, and only once at a time (review of #58)", () => {
  const c = new Control();
  assert.equal(c.lookAgain(), false);
  // Found nothing on disk (or only a copy that does not fit): Earful may have come since.
  c.setup = { need: "install", message: "" };
  assert.equal(c.lookAgain(), true);
  c.setup = { need: "update", message: "" };
  assert.equal(c.lookAgain(), true);
  // The running service refused us (protocol mismatch): the binary on disk fits, so looking again would clear it and
  // skip setup; the press opens setup instead.
  c.setup = { need: "update", message: "", fromService: true };
  assert.equal(c.lookAgain(), false);
  // A second click while the first press looks is ignored, so two clicks never start two dictations.
  c.setup = { need: "install", message: "" };
  assert.equal(c.pressIgnored(), false);
  c.looking = true;
  assert.equal(c.pressIgnored(), true);
  assert.equal(c.lookAgain(), false);
  c.looking = false;
  c.attempt("t1");
  assert.equal(c.pressIgnored(), true);
});

// The one-time notice of the mic's slot (design 24, spec "Control without the mic").

test("each reason for a hidden copy has its notice and the button the person most likely wants", () => {
  const switched = noticeForm("switched");
  assert.equal(switched.text, "This layout has no mic · the key still dictates");
  assert.deepEqual(switched.action, { label: "Add the mic", command: "add-mic" }, "the mic was lost without asking: add it here");
  assert.deepEqual(switched.second, { label: "Not here", command: "not-here" }, "the spot was added without asking: a way out");
  for (const [why, text] of [["removed", "Mic removed · the key still dictates"], ["skipped", "No mic · the key dictates"]]) {
    const form = noticeForm(why);
    assert.equal(form.text, text);
    assert.deepEqual(form.action, { label: "Settings", command: "settings" }, `${why}: the person chose it; no undo`);
    assert.equal(form.second, undefined, `${why}: the person chose it; nothing to opt out of`);
  }
  for (const why of ["switched", "removed", "skipped"]) {
    assert.equal(noticeForm(why).kind, "note");
    assert.equal(noticeForm(why).ms, DURATION.notice);
  }
  assert.equal(noticeForm(undefined), null);
  assert.equal(noticeForm("other"), null);
});

test("a hidden copy's notice shows once per layout, after setup, when nothing else has the person's attention", () => {
  const ready = { layout: "main-key", seen: {}, setupDone: true, popupOpen: false, busy: false };
  assert.equal(noticeDue("switched", ready), true);
  assert.equal(noticeDue("switched", { ...ready, seen: { "main-key": "switched" } }), false, "once");
  assert.equal(noticeDue("removed", { ...ready, seen: { "main-key": "switched" } }), true, "another reason is news");
  assert.equal(noticeDue("switched", { ...ready, seen: { mine: "switched" } }), true, "another layout is news");
  assert.equal(noticeDue("skipped", { ...ready, setupDone: false }), false, "not while setup runs");
  assert.equal(noticeDue("removed", { ...ready, popupOpen: true }), false, "not under the settings");
  assert.equal(noticeDue("switched", { ...ready, busy: true }), false, "not over a dictation or another message");
  assert.equal(noticeDue(null, ready), false);
});

test("a notice's width fits its words and its button", () => {
  const c = new Control();
  c.show(noticeForm("switched"));
  const v = c.view();
  assert.equal(v.kind, "note");
  assert.equal(v.action.label, "Add the mic");
  assert.ok(v.width >= textWidth("This layout has no mic · the key still dictates") + textWidth("Add the mic"));
});

test("the switched notice's width fits its words and both buttons", () => {
  const c = new Control();
  c.show(noticeForm("switched"));
  const v = c.view();
  assert.equal(v.second.label, "Not here");
  assert.ok(v.width >= textWidth("This layout has no mic · the key still dictates") + textWidth("Add the mic") + textWidth("Not here"));
});

test("on herdr's own “Herdr”, which takes no slot, the control is herdr's notifications, one state at a time", () => {
  const c = started();
  // The toast mic has no pointer to hover: its view offers what the hovered mic offers (main.js ToastMic).
  const toast = () => toastFor(c.view({ hovered: true }), { limitMs: 300_000 });
  // Starting can be cancelled before Earful has answered: the cancel waits for the session (Control.cancelStart).
  assert.deepEqual(toast(), { key: "starting:Starting", title: "Starting", body: "Click to cancel", level: "info", timeout: TOAST_START_MS, click: "cancel" });
  c.applyState({ sessions: [session("recording")], last_outcome: null });
  const recording = toast();
  assert.equal(recording.title, "Recording");
  assert.match(recording.body, /key again to finish/);
  assert.equal(recording.click, "cancel");
  assert.equal(recording.timeout, 300_000 + TOAST_SLACK_MS, "as long as the recording may last, and a little more");
  // The meter and the countdown are not in it: a notification has no bars, and a new one each second would flicker.
  c.applyLevel({ id: "d-1", levels: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5] });
  c.applyState({ sessions: [session("recording", { recorded_ms: 290_000 })], last_outcome: null });
  assert.equal(toast().key, recording.key, "the same notification: nothing to post again");
  c.applyState({ sessions: [session("transcribing")], last_outcome: null });
  assert.deepEqual(toast(), { key: "transcribing:Transcribing", title: "Transcribing", body: "Click to cancel", level: "info", timeout: 300_000 + TOAST_SLACK_MS, click: "cancel" });
});

test("on “Herdr”, a state that can't be cancelled offers no click, and says its own words (review of #76, 4)", () => {
  // As #69's wait for a reconnect: its own words, and no cancel.
  const view = { size: "small", kind: "transcribing", text: "Reconnecting to Earful…", cancel: false, width: 160 };
  const t = toastFor(view);
  assert.equal(t.title, "Reconnecting to Earful…");
  assert.equal(t.key, "transcribing:Reconnecting to Earful…");
  assert.equal(t.click, undefined);
  assert.equal(t.body, undefined);
});

test("on “Herdr”, the end of a dictation is a notification of its own, as long as its form shows; the inserted one points to Add the mic", () => {
  const view = (form: Record<string, unknown>) => {
    const c = new Control();
    const shown = c.show(form);
    return toastFor(c.view({ hovered: true }), { ms: shown.ms });
  };
  const inserted = view({ kind: "inserted" });
  assert.equal(inserted.title, "Inserted");
  assert.equal(inserted.level, "success");
  assert.match(inserted.body, /no mic · click to add it/);
  assert.equal(inserted.click, "settings");
  assert.equal(inserted.timeout, DURATION.inserted + TOAST_SLACK_MS);
  assert.equal(view({ kind: "discarded" }).title, "Discarded");
  // A note's button is the notification's click, run by the mod's "act" as the palette's “press the message's button”.
  const note = view({ kind: "note", level: "error", text: "Couldn't insert", action: { label: "Show", command: "show" }, second: { label: "Other", command: "x" } });
  assert.deepEqual(note, { key: "note:Couldn't insert:Show", title: "Couldn't insert", body: "Click: Show", level: "error", timeout: DURATION.note + TOAST_SLACK_MS, click: "act" });
  const plain = view({ kind: "note", level: "info", text: "Focus a terminal to dictate" });
  assert.equal(plain.title, "Focus a terminal to dictate");
  assert.equal(plain.click, undefined);
  assert.equal(plain.body, undefined);
  // The switched notice, said once when “Herdr” shows: the key works, and its button adds the mic.
  const notice = view(noticeForm(NOTICE.switched));
  assert.equal(notice.title, "This layout has no mic · the key still dictates");
  assert.equal(notice.body, "Click: Add the mic");
  assert.equal(notice.timeout, DURATION.notice + TOAST_SLACK_MS);
});

test("a click on a finished dictation's notification never starts one (review of #76, 1)", () => {
  const ends = [{ kind: "inserted" }, { kind: "discarded" }, { kind: "busy", text: "Busy · in t2" }, { kind: "note", level: "error", text: "Couldn't insert", action: { label: "Show", command: "show" } }, noticeForm(NOTICE.switched)];
  for (const form of ends) {
    const c = new Control();
    c.show(form);
    const t = toastFor(c.view({ hovered: true }));
    if (!t.click) continue;
    const action = toastAction(t.click, "c-1-1");
    // "Voice: start or finish" is `mod.open`; the mic's toggle starts one.
    assert.notEqual(action.name, "mod.open", `${form.kind}: not the palette's start`);
    assert.notEqual(action.name, "herdr-voice.toggle", `${form.kind}: not the key`);
  }
  assert.deepEqual(toastAction("settings", "c-1-1"), { name: "herdr-voice.popup" }, "“Voice: settings”, which offers Add the mic");
});

test("a notification's click counts only while it is the toast mic's notification shown now (review of #76, 5)", () => {
  assert.deepEqual(toastAction("cancel", "c-ab-3"), { name: "herdr-voice.toast:c-ab-3:cancel" });
  assert.deepEqual(toastAction("act", "c-ab-3"), { name: "herdr-voice.toast:c-ab-3:act" });
  assert.equal(toastClick("toast:c-ab-3:cancel", "c-ab-3"), "cancel");
  assert.equal(toastClick("toast:c-ab-3:act", "c-ab-3"), "act");
  // An older notification of this copy, or one a copy that crashed left behind: nothing.
  assert.equal(toastClick("toast:c-ab-2:cancel", "c-ab-3"), null);
  assert.equal(toastClick("toast:c-zz-1:cancel", "c-ab-3"), null);
  assert.equal(toastClick("toast:c-ab-3:cancel", null), null, "none shown");
  assert.equal(toastClick("toast:c-ab-3:toggle", "c-ab-3"), null, "only cancel and act");
  assert.equal(toastClick("cancel", "c-ab-3"), null);
});

test("on “Herdr”, the mic at rest posts nothing", () => {
  const c = new Control();
  assert.equal(toastFor(c.view()), null);
  c.noMic = true;
  assert.equal(toastFor(c.view()), null);
});

test("a cancel while the start is unanswered is kept, and the session is cancelled as soon as it has an id (review of #76, 3)", () => {
  const c = new Control();
  assert.equal(c.cancelStart(), false, "nothing starting");
  c.attempt("t1");
  assert.equal(c.cancelStart(), true);
  assert.equal(c.view({ hovered: true }).text, "Cancelling", "it says so, and offers no second cancel");
  assert.equal(c.view({ hovered: true }).cancel, false);
  // Earful answers: the session is ours, to cancel at once.
  assert.equal(c.started("d-1", "t1"), true, "cancel it now");
  assert.equal(c.cancelling, "d-1", "its end shows Discarded");
  // Its state may say recording before the cancel lands: the control never shows it recording.
  c.applyState({ sessions: [session("recording")], last_outcome: null });
  assert.equal(c.view({ hovered: true }).kind, "starting");
  assert.equal(c.view({ hovered: true }).text, "Cancelling");
  // A start nobody cancelled is not.
  const d = new Control();
  d.attempt("t1");
  assert.equal(d.started("d-2", "t1"), false);
  d.applyState({ sessions: [session("recording", { id: "d-2" })], last_outcome: null });
  assert.equal(d.view().kind, "recording");
});

test("“Voice: press the message's button” with no button shown says so", () => {
  assert.deepEqual(NO_MESSAGE, { kind: "note", level: "info", text: "No message with a button" });
});
