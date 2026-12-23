// Setup's own state (setup.js) as the person sees it, run in Node against herdr-stubs.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { live } from "./herdr-stubs.ts";
// @ts-expect-error -- the mod is plain JavaScript without types
const { SetupFlow } = await import("../../mod/setup.js");

const cx = { notify: () => {}, spawn: () => {} };

test("Skip after a failed practice clears its note, so only “You're set” shows (gallery dry run)", () => {
  const flow = new SetupFlow({ journey: false });
  flow.practice.id = "d-1";
  flow.onState({ sessions: [], last_outcome: { id: "d-1", code: "error_mic" } }, cx);
  assert.equal(flow.error, "The practice dictation failed. Try again.");
  flow.finishSetup("skipped");
  assert.equal(flow.error, null);
  assert.ok(!flow.words().includes("The practice dictation failed. Try again."));
});

test("a practice that fails after Skip shows no note either", () => {
  const flow = new SetupFlow({ journey: false });
  flow.practice.id = "d-1";
  flow.finishSetup("skipped");
  flow.onState({ sessions: [], last_outcome: { id: "d-1", code: "error_mic" } }, cx);
  assert.equal(flow.error, null);
  assert.equal(flow.practice.phase, "skipped");
});

/** Runs `body` with herdr's shared values in `values`, not checking a mod. */
async function withShared(values: Record<string, unknown>, body: () => unknown) {
  const saved = { ...live };
  Object.assign(live, { checking: () => false, shared: (k: string) => (k === "layout" ? "mine" : values[k]), setShared: (k: string, v: unknown) => (values[k] = v) });
  try {
    await body();
  } finally {
    Object.assign(live, saved);
  }
}

test("“Voice: setup” after setup has ended changes nothing until the person does something in it (review of #159)", async () => {
  const values: Record<string, unknown> = { "herdr-voice.setup-done": true };
  await withShared(values, () => {
    const flow = new SetupFlow({ journey: false }, { rerun: true });
    assert.equal(flow.practiceDone(), false, "it shows the practice as to do, as Run setup again does");
    assert.equal(values["herdr-voice.setup-done"], true, "opened and closed with Esc: still set up");
    flow.close();
    assert.equal(values["herdr-voice.setup-done"], true);
    const again = new SetupFlow({ journey: false }, { rerun: true });
    again.proceed();
    assert.equal(values["herdr-voice.setup-done"], false, "a step run: setup runs again");
    again.proceed();
    again.finishSetup("skipped");
    assert.equal(values["herdr-voice.setup-done"], true);
  });
});

test("setup clears an uninstall flag nobody renews, so a reinstall over a broken uninstall works (review of #159)", async () => {
  const stale: Record<string, unknown> = { "herdr-voice.uninstalling": true };
  await withShared(stale, () => new SetupFlow({ journey: false }));
  assert.equal(stale["herdr-voice.uninstalling"], null);
  const running: Record<string, unknown> = { "herdr-voice.uninstalling": Date.now() }; // timing: a lease taken now; setup reads it against the clock, nothing waits
  await withShared(running, () => new SetupFlow({ journey: false }));
  assert.equal(typeof running["herdr-voice.uninstalling"], "number", "an uninstall under way keeps its lease");
});
