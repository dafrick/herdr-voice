// Putting the mic into a layout and taking it out (mod/lib/placement.js; herdr-app-ui spec "Mod places the mic on
// request").
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { NOTICE, OPT_OUT_KEY, keepSlot, leaveOut, micIn, placeMic, withMic } from "../../mod/lib/placement.js";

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
    read: async (name: string) => (name in trees ? { text: JSON.stringify(trees[name]), tree: trees[name] } : null),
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

/**
 * A herdr for keepSlot and leaveOut: layout files by name (as text, as herdr writes them), the layout shown, shared
 * values, and the commands and writes made. A write must name the file's text as it is (`expected`, null: no file),
 * as herdr's writeTextFile does.
 */
function fakeHerdr(trees: Record<string, unknown>, shown: string, values: Record<string, unknown> = {}) {
  const files: Record<string, string> = {};
  for (const [name, tree] of Object.entries(trees)) files[name] = JSON.stringify(tree);
  const runs: [string, Record<string, unknown>][] = [];
  const state = { shown, values: { ...values } as Record<string, unknown> };
  const herdr = {
    run: (cmd: string, args: Record<string, unknown>) => {
      runs.push([cmd, args]);
      if (cmd === "layout.switch") state.shown = args.name as string;
    },
    layouts: () => Object.keys(files),
    shared: (k: string) => (k === "layout" ? state.shown : state.values[k]),
    setShared: (k: string, v: unknown) => {
      state.values[k] = v;
    },
    sleep: async () => {},
    read: async (name: string) => (name in files ? { text: files[name], tree: JSON.parse(files[name]) } : null),
    write: async (name: string, tree: unknown, expected: string | null) => {
      if ((files[name] ?? null) !== expected) throw new Error("The file changed outside Herdr");
      runs.push(["write", { name }]);
      files[name] = JSON.stringify(tree);
    },
    catchKey: () => runs.push(["catchKey", {}]),
    openListener: (layout: string) => runs.push(["listener", { layout }]),
  };
  const tree = (name: string) => JSON.parse(files[name]);
  return { herdr, runs, state, files, tree };
}

const bare = () => ({ type: "row", children: [{ id: "main", content: { tab: {} } }] });
const done = { from: "journey", setupDone: true };

test("a layout of the person's switched to without the mic gets the hidden copy in its file, saying why", async () => {
  const { herdr, runs, tree } = fakeHerdr({ journey: layout({}), mine: bare() }, "mine");
  assert.equal(await keepSlot(herdr, done), "mine");
  assert.deepEqual(runs, [["write", { name: "mine" }]], "by file, which herdr reloads: never layout.set on whatever shows");
  assert.equal(micIn(tree("mine")), "hidden");
  assert.equal(tree("mine").children[0].floating[0].content.props.notice, "switched");
});

test("a layout file changed between reading and writing is left as it is", async () => {
  const { herdr, runs, files } = fakeHerdr({ journey: layout({}), mine: bare() }, "mine");
  const read = herdr.read;
  herdr.read = async (name: string) => {
    const got = await read(name);
    files.mine = JSON.stringify({ ...bare(), title: "edited meanwhile" });
    return got;
  };
  assert.equal(await keepSlot(herdr, done), null);
  assert.deepEqual(runs, []);
  assert.equal(JSON.parse(files.mine).title, "edited meanwhile");
});

test("a second switch while the slot is placed: nothing is written or switched", async () => {
  for (const [trees, shown] of [[{ journey: layout({}), mine: bare(), work: bare() }, "mine"], [{ journey: layout({}), terminals: bare(), work: bare() }, "terminals"]] as const) {
    const { herdr, runs, state } = fakeHerdr(trees, shown);
    const read = herdr.read;
    herdr.read = async (name: string) => {
      const got = await read(name);
      state.shown = "work";
      return got;
    };
    assert.equal(await keepSlot(herdr, done), null);
    assert.deepEqual(runs, [], `${shown}: the person is on "work" now`);
    assert.equal(state.shown, "work");
  }
});

test("herdr's Terminals switched to: herdr shows our copy of it with the hidden copy, written before the switch", async () => {
  const { herdr, runs, state, tree } = fakeHerdr({ journey: layout({}), main: bare(), terminals: bare(), win98: bare() }, "terminals");
  assert.equal(await keepSlot(herdr, done), "terminals-herdr-voice");
  // The switch closes the window that runs keepSlot (design 24), so it comes last, once the copy is complete.
  assert.deepEqual(runs, [["write", { name: "terminals-herdr-voice" }], ["layout.switch", { name: "terminals-herdr-voice" }]]);
  assert.equal(state.shown, "terminals-herdr-voice");
  assert.equal(micIn(tree("terminals-herdr-voice")), "hidden");
  assert.equal(tree("terminals-herdr-voice").title, "Terminals + key");
  assert.equal(micIn(tree("terminals")), null, "herdr's own layout is never changed");
});

test("our copy that has the mic (shown or hidden) is switched to, never written again: the person's Add the mic stays", async () => {
  for (const [copies, expected] of [
    [{ "terminals-mic": layout({}) }, "terminals-mic"],
    [{ "terminals-herdr-voice": layout({ hidden: true }) }, "terminals-herdr-voice"],
    [{ "terminals-key": { ...layout({}), title: "Terminals + mic" } }, "terminals-key"],
    [{ "terminals-key": layout({ hidden: true }) }, "terminals-key"],
  ] as const) {
    const { herdr, runs } = fakeHerdr({ journey: layout({}), terminals: bare(), ...copies }, "terminals");
    assert.equal(await keepSlot(herdr, done), expected);
    assert.deepEqual(runs, [["layout.switch", { name: expected }]]);
  }
});

test("our copy that someone took the mic out of is left alone, and herdr's own layout stays", async () => {
  const { herdr, runs, state } = fakeHerdr({ journey: layout({}), terminals: bare(), "terminals-key": bare() }, "terminals");
  assert.equal(await keepSlot(herdr, done), null);
  assert.deepEqual(runs, []);
  assert.equal(state.shown, "terminals");
});

test("our copy that someone took the mic out of is left alone when switched to directly, too", async () => {
  const { herdr, runs } = fakeHerdr({ journey: layout({}), terminals: bare(), "terminals-key": bare() }, "terminals-key");
  assert.equal(await keepSlot(herdr, done), null);
  assert.deepEqual(runs, []);
});

test("herdr's “Herdr” is never left for a copy (herdr cycles layouts from it): it gets the key catcher instead", async () => {
  const { herdr, runs, state } = fakeHerdr({ journey: layout({}), main: bare(), "main-key": layout({ hidden: true }) }, "main");
  assert.equal(await keepSlot(herdr, done), "main");
  assert.deepEqual(runs, [["catchKey", {}]]);
  assert.equal(state.shown, "main");
});

test("a layout someone chose “Not here” for gets no slot, and herdr's own one no copy", async () => {
  for (const [trees, shown] of [[{ journey: layout({}), mine: bare() }, "mine"], [{ journey: layout({}), terminals: bare() }, "terminals"], [{ journey: layout({}), main: bare() }, "main"]] as const) {
    const { herdr, runs } = fakeHerdr(trees, shown, { [OPT_OUT_KEY]: [shown] });
    assert.equal(await keepSlot(herdr, done), null);
    // Its listener answers the palette there (add-uninstall design 6): the settings with “Add the mic”, uninstall.
    assert.deepEqual(runs, [["listener", { layout: shown }]], shown);
  }
});

test("nothing changes before setup has ended, without a switch, on a layout with the mic, or without terminals", async () => {
  const cases: [Record<string, unknown>, string, { from: string; setupDone: boolean }][] = [
    [{ journey: layout({}), mine: bare() }, "mine", { from: "journey", setupDone: false }],
    [{ mine: bare() }, "mine", { from: "mine", setupDone: true }],
    [{ journey: layout({}), mine: layout({ hidden: true }) }, "mine", done],
    [{ journey: layout({}), board: { type: "row", children: [{ id: "b", content: { mod: "board" } }] } }, "board", done],
  ];
  for (const [trees, shown, opts] of cases) {
    const { herdr, runs } = fakeHerdr(trees, shown);
    assert.equal(await keepSlot(herdr, opts), null);
    assert.deepEqual(runs, []);
  }
});

test("herdr names the new layout a moment after it closes the old layout's copy: the slot waits for the name", async () => {
  const { herdr, runs, tree } = fakeHerdr({ journey: layout({}), mine: bare() }, "mine");
  let asked = 0;
  const shared = herdr.shared;
  herdr.shared = (k: string) => (k === "layout" && asked++ < 3 ? "journey" : shared(k));
  assert.equal(await keepSlot(herdr, done), "mine");
  assert.deepEqual(runs.map(([c]) => c), ["write"]);
  assert.equal(micIn(tree("mine")), "hidden");
});

// “Not here”: the person's way out of the slot on a layout (review of #64).

test("“Not here” on the person's layout takes the hidden copy out of its file and remembers the layout", async () => {
  const { herdr, runs, state, tree } = fakeHerdr({ mine: layout({ hidden: true, notice: "switched" }) }, "mine");
  assert.equal(await leaveOut(herdr), "mine");
  assert.deepEqual(runs, [["listener", { layout: "mine" }], ["write", { name: "mine" }]], "the listener opens before the copy closes");
  assert.equal(micIn(tree("mine")), null);
  assert.deepEqual(state.values[OPT_OUT_KEY], ["mine"]);
});

test("“Not here” on our copy of herdr's layout goes back to herdr's own and remembers that one", async () => {
  const { herdr, runs, state } = fakeHerdr({ terminals: bare(), "terminals-key": layout({ hidden: true }) }, "terminals-key", { [OPT_OUT_KEY]: ["mine"] });
  assert.equal(await leaveOut(herdr), "terminals");
  assert.deepEqual(runs, [["layout.switch", { name: "terminals" }]], "herdr's own layout gets its listener from the keeper there (keepSlot)");
  assert.deepEqual(state.values[OPT_OUT_KEY], ["mine", "terminals"]);
});

test("“Not here” leaves a layout that shows the mic as it is", async () => {
  const { herdr, runs, state } = fakeHerdr({ mine: layout({}) }, "mine");
  assert.equal(await leaveOut(herdr), null);
  assert.deepEqual(runs, []);
  assert.equal(state.values[OPT_OUT_KEY], undefined);
});

test("Add the mic takes the layout off the “Not here” list", async () => {
  const values: Record<string, unknown> = { [OPT_OUT_KEY]: ["mine", "work"] };
  const runs: string[] = [];
  const herdr = {
    run: (cmd: string) => runs.push(cmd),
    layout: () => bare(),
    layouts: () => ["mine"],
    shared: (k: string) => (k === "layout" ? "mine" : values[k]),
    setShared: (k: string, v: unknown) => {
      values[k] = v;
    },
    sleep: async () => {},
  };
  await placeMic(herdr, {});
  assert.deepEqual(values[OPT_OUT_KEY], ["work"]);
  values[OPT_OUT_KEY] = ["mine"];
  await placeMic(herdr, { hidden: true });
  assert.deepEqual(values[OPT_OUT_KEY], ["mine"], "Remove the mic is not Add the mic");
});
