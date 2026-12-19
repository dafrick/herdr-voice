// Putting the mic into a layout and taking it out (mod/lib/placement.js; herdr-app-ui spec "Mod places the mic on
// request").
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { NOTICE, keepSlot, micIn, placeMic, withMic } from "../../mod/lib/placement.js";

const layout = (props: Record<string, unknown>) => ({
  type: "row",
  children: [{ id: "main", content: { tab: {} }, floating: [{ id: "herdr-voice-mic", content: { mod: "herdr-voice", props }, edge: "bottom", align: "end" }] }],
});

test("removing and adding the mic keeps its other props (a journey's, say)", () => {
  const removed = withMic(layout({ journey: true }), { hidden: true });
  assert.equal(micIn(removed), "hidden");
  assert.deepEqual(removed.children[0].floating[0].content.props, { journey: true, hidden: true });
  const added = withMic(removed);
  assert.equal(micIn(added), "shown");
  assert.deepEqual(added.children[0].floating[0].content.props, { journey: true });
});

test("adding the mic on a built-in layout whose copy is already there switches to the copy instead of cloning", async () => {
  // Everyone who removed the mic on rc.1: a stale "main-mic" without the mic, while herdr shows "main".
  const runs: [string, unknown][] = [];
  let shown = "main";
  const trees: Record<string, unknown> = {
    main: { type: "row", children: [{ id: "main", content: { tab: {} } }] },
    "main-mic": { type: "row", title: "Herdr + mic", children: [{ id: "main", content: { tab: {} } }] },
  };
  const herdr = {
    run: (cmd: string, args: { name?: string; as?: string }) => {
      runs.push([cmd, args]);
      // herdr refuses the clone with a toast ("layout.clone failed · File exists"), not by throwing.
      if (cmd === "layout.clone") return;
      if (cmd === "layout.switch") shown = args.name!;
    },
    layout: () => trees[shown],
    layouts: () => ["main", "main-mic", "terminals", "win98"],
    shared: (k: string) => (k === "layout" ? shown : undefined),
    sleep: async () => {},
  };
  assert.equal(await placeMic(herdr, { waitMs: 200 }), "main-mic");
  assert.deepEqual(runs.map(([c]) => c), ["layout.switch", "layout.set"], "no clone that would fail");
  assert.deepEqual(runs[0][1], { name: "main-mic" });
  const set = runs[1][1] as { layout: { title: string } };
  assert.equal(set.layout.title, "Herdr + mic");
  assert.equal(micIn(set.layout), "shown");
});

// The mic's slot in every layout (design 24, spec "Control without the mic").

test("a hidden copy carries why it was placed; the mic does not", () => {
  const removed = withMic(layout({ journey: true }), { hidden: true, notice: NOTICE.removed });
  assert.deepEqual(removed.children[0].floating[0].content.props, { journey: true, hidden: true, notice: "removed" });
  const added = withMic(removed, { notice: NOTICE.removed });
  assert.deepEqual(added.children[0].floating[0].content.props, { journey: true });
  const again = withMic(removed, { hidden: true });
  assert.deepEqual(again.children[0].floating[0].content.props, { journey: true, hidden: true }, "an old reason is not kept");
});

/** A herdr for keepSlot: layouts by name (their files), the one shown, and the commands run. */
function fakeHerdr(files: Record<string, unknown>, shown: string) {
  const runs: [string, Record<string, unknown>][] = [];
  const state = { shown };
  const herdr = {
    run: (cmd: string, args: Record<string, unknown>) => {
      runs.push([cmd, args]);
      if (cmd === "layout.clone") {
        files[args.as as string] = files[args.name as string];
        state.shown = args.as as string;
      }
      if (cmd === "layout.switch") state.shown = args.name as string;
      if (cmd === "layout.set") files[state.shown] = args.layout;
    },
    layout: () => files[state.shown],
    layouts: () => Object.keys(files),
    shared: (k: string) => (k === "layout" ? state.shown : undefined),
    sleep: async () => {},
    read: async (name: string) => files[name] ?? null,
    write: async (name: string, tree: unknown) => {
      runs.push(["write", { name }]);
      files[name] = tree;
    },
  };
  return { herdr, runs, state, files };
}

const bare = () => ({ type: "row", children: [{ id: "main", content: { tab: {} } }] });

test("a layout of the person's switched to without the mic gets the hidden copy in place, saying why", async () => {
  const { herdr, runs, files } = fakeHerdr({ journey: layout({}), mine: bare() }, "mine");
  assert.equal(await keepSlot(herdr, { from: "journey", setupDone: true }), "mine");
  assert.deepEqual(runs.map(([c]) => c), ["layout.set"]);
  assert.equal(micIn(files.mine), "hidden");
  assert.equal((files.mine as ReturnType<typeof layout>).children[0].floating[0].content.props.notice, "switched");
});

test("herdr's own layout switched to: herdr shows our copy of it with the hidden copy, written before the switch", async () => {
  const { herdr, runs, state, files } = fakeHerdr({ journey: layout({}), main: bare(), terminals: bare(), win98: bare() }, "main");
  assert.equal(await keepSlot(herdr, { from: "journey", setupDone: true }), "main-key");
  // The switch closes the window that runs keepSlot (design 24), so it comes last, once the copy is complete.
  assert.deepEqual(runs, [["write", { name: "main-key" }], ["layout.switch", { name: "main-key" }]]);
  assert.equal(state.shown, "main-key");
  assert.equal(micIn(files["main-key"]), "hidden");
  assert.equal((files["main-key"] as { title: string }).title, "Herdr + key");
  assert.equal(micIn(files.main), null, "herdr's own layout is never changed");
});

test("herdr's own layout switched to, with our copy without the mic from rc.1: that copy gets the hidden copy", async () => {
  const { herdr, runs, files } = fakeHerdr({ journey: layout({}), main: bare(), "main-mic": bare() }, "main");
  assert.equal(await keepSlot(herdr, { from: "journey", setupDone: true }), "main-key");
  assert.deepEqual(runs.map(([c]) => c), ["write", "layout.switch"]);
  assert.equal(micIn(files["main-key"]), "hidden");
});

test("herdr's own layout switched to, with our copy that has the mic: herdr shows that copy", async () => {
  const { herdr, runs, state } = fakeHerdr({ journey: layout({}), main: bare(), "main-mic": layout({}) }, "main");
  assert.equal(await keepSlot(herdr, { from: "journey", setupDone: true }), "main-mic");
  assert.deepEqual(runs, [["layout.switch", { name: "main-mic" }]]);
  assert.equal(state.shown, "main-mic");
});

test("nothing changes before setup has ended, without a switch, on a layout with the mic, or without terminals", async () => {
  const cases: [Record<string, unknown>, string, { from: string; setupDone: boolean }][] = [
    [{ journey: layout({}), mine: bare() }, "mine", { from: "journey", setupDone: false }],
    [{ mine: bare() }, "mine", { from: "mine", setupDone: true }],
    [{ journey: layout({}), mine: layout({ hidden: true }) }, "mine", { from: "journey", setupDone: true }],
    [{ journey: layout({}), board: { type: "row", children: [{ id: "b", content: { mod: "board" } }] } }, "board", { from: "journey", setupDone: true }],
  ];
  for (const [files, shown, opts] of cases) {
    const { herdr, runs } = fakeHerdr(files, shown);
    assert.equal(await keepSlot(herdr, opts), null);
    assert.deepEqual(runs, []);
  }
});

test("herdr names the new layout a moment after it closes the old layout's copy: the slot waits for the name", async () => {
  const { herdr, runs, files } = fakeHerdr({ journey: layout({}), mine: bare() }, "mine");
  let asked = 0;
  const late = { ...herdr, shared: (k: string) => (k === "layout" && asked++ < 3 ? "journey" : herdr.shared(k)) };
  assert.equal(await keepSlot(late, { from: "journey", setupDone: true }), "mine");
  assert.deepEqual(runs.map(([c]) => c), ["layout.set"]);
  assert.equal(micIn(files.mine), "hidden");
});
