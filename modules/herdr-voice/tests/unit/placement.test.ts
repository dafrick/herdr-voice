// Putting the mic into a layout and taking it out (mod/lib/placement.js; herdr-app-ui spec "Mod places the mic on
// request").
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { micIn, withMic } from "../../mod/lib/placement.js";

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
