// What the inline mic shows (mod/lib/control.js; herdr-app-ui spec).
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { Control, drawnWhenHidden, hiddenForm, orphaned, outcomeForm, targetOf, textWidth } from "../../mod/lib/control.js";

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

test("sizes follow the canvas: minimal 40, small 110–170, expanded 200", () => {
  const c = new Control();
  assert.equal(c.view().width, 40);
  c.show({ kind: "discarded" });
  assert.equal(c.view().width, 115, "“Discarded” at 14 px");
  c.show({ kind: "busy", text: "Busy · in a pane with a very long name indeed" });
  assert.equal(c.view().width, 170);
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
