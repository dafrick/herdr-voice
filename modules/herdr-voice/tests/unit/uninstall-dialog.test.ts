// The uninstall dialog (mod/uninstall-dialog.js) run in Node against herdr-stubs.ts: what keys do while it removes,
// and a close before it has ended (review of #159).
import { test } from "node:test";
import assert from "node:assert/strict";
import { asyncCx, live, newRun, settle } from "./herdr-stubs.ts";
// @ts-expect-error -- the mod is plain JavaScript without types
const { UninstallDialog } = await import("../../mod/uninstall-dialog.js");
// @ts-expect-error -- the mod is plain JavaScript without types
const { UNINSTALLING_KEY, uninstalling } = await import("../../mod/lib/uninstall.js");

/** A dialog whose uninstall waits at its first `exec` until `release()`; herdr's calls are recorded. */
function dialog() {
  const values: Record<string, unknown> = {};
  const closed: unknown[] = [];
  const notes: { title: string; body: string }[] = [];
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const saved = { ...live };
  Object.assign(live, {
    checking: () => false,
    props: () => ({ view: "uninstall", overlay: "o-dialog" }),
    shared: (k: string) => (k === "layout" ? "main" : values[k]),
    setShared: (k: string, v: unknown) => (values[k] = v),
    closeOverlay: (id: unknown) => closed.push(id),
    notify: (n: { title: string; body: string }) => (notes.push(n), "o-toast"),
    exec: async () => (await gate, { code: 1, stdout: "", stderr: "" }),
  });
  const run = newRun();
  const cx = asyncCx(run);
  const view = new UninstallDialog();
  view.init({}, cx);
  const restore = () => Object.assign(live, saved);
  return { view, cx, run, values, closed, notes, release, restore };
}

test("Esc and Enter while it removes do nothing: herdr never closes the dialog mid-run", async () => {
  const d = dialog();
  try {
    assert.equal(d.view.key("enter", d.cx), true);
    assert.equal(d.view.phase, "running");
    for (const key of ["escape", "enter", "y", "q"]) assert.equal(d.view.key(key, d.cx), true, `${key} is swallowed`);
    assert.deepEqual(d.closed, []);
    assert.ok(uninstalling((k: string) => d.values[k]));
    d.release();
    await settle(d.run);
    assert.equal(d.view.phase, "done");
    assert.equal(d.view.key("escape", d.cx), true);
    assert.deepEqual(d.closed, ["o-dialog"]);
  } finally {
    d.release();
    d.restore();
  }
});

test("closed before it has ended (herdr closing it), it says so and clears the flag, so the mod is not left off", async () => {
  const d = dialog();
  try {
    d.view.key("enter", d.cx);
    d.view.close();
    assert.equal(d.values[UNINSTALLING_KEY], null);
    assert.match(d.notes.at(-1)?.body ?? "", /Voice: uninstall/);
  } finally {
    d.release();
    await settle(d.run);
    d.restore();
  }
});
