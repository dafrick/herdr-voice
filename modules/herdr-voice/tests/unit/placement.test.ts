// Putting the mic into a layout and taking it out (mod/lib/placement.js; herdr-app-ui spec "Mod places the mic on
// request").
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { micIn, placeMic, withMic } from "../../mod/lib/placement.js";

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
