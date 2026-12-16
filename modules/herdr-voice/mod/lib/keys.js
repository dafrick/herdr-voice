// The toggle key (spec "Keyboard toggle"): the mod suggests Ctrl+Space in its keys.json, never replaces a binding
// the person has, and setup offers another key when that one is taken. Plain functions, tested in Node.

export const ACTION = "herdr-voice.toggle";
export const DEFAULT_KEY = "ctrl-space";
/** What setup offers when Ctrl+Space is taken. */
export const ALTERNATIVES = ["ctrl-alt-space", "alt-shift-space", "f8"];

/**
 * Where the toggle stands, from herdr's `keys()`: `{bound: "<keys>"}` when a key runs it, else `{free: [keys]}`,
 * the default first when nobody uses it, with `{taken: {keys, action}}` when the default is taken.
 */
export function keyStatus(bindings) {
  const mine = bindings.find((b) => b.action === ACTION);
  if (mine) return { bound: mine.keys };
  const used = new Map(bindings.map((b) => [b.keys, b.action]));
  const taken = used.has(DEFAULT_KEY) ? { keys: DEFAULT_KEY, action: used.get(DEFAULT_KEY) } : null;
  const free = [DEFAULT_KEY, ...ALTERNATIVES].filter((k) => !used.has(k));
  return taken ? { free, taken } : { free };
}

/** keys.json's text with `key` bound to the toggle in the `global` section; nothing else changes. */
export function withBinding(text, key) {
  const keys = text && text.trim() ? JSON.parse(text) : {};
  keys.global = { ...(keys.global ?? {}), [key]: ACTION };
  return `${JSON.stringify(keys, null, 2)}\n`;
}

/** How a key reads for people: `ctrl-space` → `Ctrl+Space`. */
export function keyLabel(key) {
  return key
    .split("-")
    .map((p) => (p.length <= 3 && /^f\d+$/.test(p) ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1)))
    .join("+");
}
