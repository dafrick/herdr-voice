// What setup and the settings made (add-uninstall design 1): the layout copies, the person's layouts given the mic,
// the toggle key and whether setup made keys.json's `global` section, whether the mod installed Earful, and the
// layout shown before the first copy. "Voice: uninstall" reads it; what it removes is still decided by content
// (lib/uninstall.js), since installs of 0.1.4 and older have no manifest.
//
// It lives in herdr's shared state, which outlives an update of the mod's folder and which every copy reads alike.
// `io` is `{shared, setShared}`. Plain JavaScript without herdr imports, so Node tests it (tests/unit/manifest.test.ts).

export const MANIFEST_KEY = "herdr-voice.installed";

/** The manifest, with every field present whatever was stored (nothing, an older shape, a broken value). */
export function readManifest(shared) {
  const m = shared(MANIFEST_KEY);
  const ok = Boolean(m) && typeof m === "object" && !Array.isArray(m);
  const copies = ok && m.copies && typeof m.copies === "object" && !Array.isArray(m.copies) ? m.copies : {};
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
  return {
    copies: Object.fromEntries(Object.entries(copies).filter(([, base]) => typeof base === "string")),
    floats: list(ok ? m.floats : null),
    keys: list(ok ? m.keys : null),
    globalCreated: ok && m.globalCreated === true,
    earful: ok && m.earful === true,
    before: ok && typeof m.before === "string" ? m.before : null,
  };
}

function update(io, change) {
  const m = readManifest(io.shared);
  const next = change(m);
  io.setShared(MANIFEST_KEY, next);
  return next;
}

/** A copy `name` of herdr's layout `base`, made while `base` was shown; the first such `base` is "before". */
export function recordCopy(io, name, base) {
  return update(io, (m) => ({ ...m, copies: { ...m.copies, [name]: base }, before: m.before ?? base }));
}

/** The person's own layout `name` was given the mic's float. */
export function recordFloat(io, name) {
  return update(io, (m) => (m.floats.includes(name) ? m : { ...m, floats: [...m.floats, name] }));
}

/** The toggle was bound to `key`; `createdGlobal`: keys.json had no `global` section before. */
export function recordKey(io, key, { createdGlobal = false } = {}) {
  return update(io, (m) => ({ ...m, keys: m.keys.includes(key) ? m.keys : [...m.keys, key], globalCreated: m.globalCreated || createdGlobal }));
}

/** The mod installed Earful into Earful's data folder. */
export function recordEarful(io) {
  return update(io, (m) => ({ ...m, earful: true }));
}
