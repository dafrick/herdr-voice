// What setup and the settings made (mod/lib/manifest.js; add-uninstall design 1).
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- the mod is plain JavaScript without types
import { MANIFEST_KEY, readManifest, recordCopy, recordEarful, recordFloat, recordKey } from "../../mod/lib/manifest.js";

const store = (values: Record<string, unknown> = {}) => ({
  values,
  shared: (k: string) => values[k],
  setShared: (k: string, v: unknown) => {
    values[k] = v;
  },
});

test("an empty or broken manifest reads as nothing made", () => {
  const empty = { copies: {}, floats: [], keys: [], globalCreated: false, earful: false, before: null };
  for (const value of [undefined, null, 3, "x", [], { copies: [], floats: "a", keys: [1] }]) {
    assert.deepEqual(readManifest(store({ [MANIFEST_KEY]: value }).shared), empty);
  }
});

test("each thing made is recorded once; the first copy's layout is the one shown before", () => {
  const s = store();
  recordCopy(s, "main-herdr-voice", "main");
  recordCopy(s, "terminals-herdr-voice", "terminals");
  recordFloat(s, "mine");
  recordFloat(s, "mine");
  recordKey(s, "ctrl-space", { createdGlobal: true });
  recordKey(s, "f8");
  recordEarful(s);
  assert.deepEqual(readManifest(s.shared), {
    copies: { "main-herdr-voice": "main", "terminals-herdr-voice": "terminals" },
    floats: ["mine"],
    keys: ["ctrl-space", "f8"],
    globalCreated: true,
    earful: true,
    before: "main",
  });
});
