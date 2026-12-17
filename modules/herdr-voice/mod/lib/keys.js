// The toggle key (spec "Keyboard toggle"): the mod suggests Ctrl+Space in its keys.json, never replaces a binding
// the person has, setup offers another key when that one is taken, and the popup moves the toggle to another free
// key. Plain functions, tested in Node.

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

/** Setup's words when Ctrl+Space runs something else: the key, not the action id that holds it. */
export function inUse(key) {
  return `${keyLabel(key)} is already in use; pick another key.`;
}

/**
 * What the popup offers (spec "Change the key"): `{current, free}`, the key that runs the toggle now (or null) and
 * the keys setup would offer that nothing uses, the toggle's own key included.
 */
export function keyChoices(bindings) {
  const current = bindings.find((b) => b.action === ACTION)?.keys ?? null;
  const used = new Set(bindings.map((b) => b.keys));
  return { current, free: [DEFAULT_KEY, ...ALTERNATIVES].filter((k) => !used.has(k)) };
}

/**
 * keys.json's text with the toggle on `key`. The toggle's entry in `global` is renamed in place, so its old key goes
 * back to the terminal and the person's formatting stays; without one, the binding is added as setup adds it
 * (`withBinding`). Throws when `key` is in use in the file, even if herdr did not load it, and when the toggle is
 * bound outside `global` or more than once, which the person sorts out in keys.json.
 */
export function withToggleKey(text, key) {
  const keys = text && text.trim() ? JSON.parse(text) : {};
  const mine = Object.entries(keys ?? {}).flatMap(([section, b]) =>
    Object.entries(b && typeof b === "object" ? b : {})
      .filter(([, action]) => action === ACTION)
      .map(([k]) => ({ section, key: k })),
  );
  const taken = Object.values(keys ?? {}).some((b) => b && typeof b === "object" && b[key] !== undefined && b[key] !== ACTION);
  if (taken) throw new Error(`${keyLabel(key)} is already in use`);
  if (mine.length === 0) return withBinding(text, key);
  if (mine.length > 1 || mine[0].section !== "global") throw new Error("keys.json binds the toggle in more than one place; change it there");
  if (mine[0].key === key) return text;
  const entry = new RegExp(`${literal(JSON.stringify(mine[0].key))}(\\s*:\\s*)${literal(JSON.stringify(ACTION))}`, "g");
  const found = text.match(entry) ?? [];
  if (found.length !== 1) throw new Error("keys.json could not be changed safely");
  const out = text.replace(entry, (_m, colon) => `${JSON.stringify(key)}${colon}${JSON.stringify(ACTION)}`);
  const global = { ...keys.global };
  delete global[mine[0].key];
  global[key] = ACTION;
  if (canonical(JSON.parse(out)) !== canonical({ ...keys, global })) throw new Error("keys.json could not be changed safely");
  return out;
}

const literal = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Puts the toggle on `key` in the person's keys.json (`withToggleKey`), writing only if the file did not change
 * meanwhile. `io` holds herdr's `appHome`, `readTextFile` and `writeTextFile`. Setup and the popup both use it.
 */
export async function writeToggleKey(io, key) {
  const file = `${io.appHome()}/keys.json`;
  const text = await io.readTextFile(file);
  await io.writeTextFile(file, withToggleKey(text ?? "", key), text);
}

/**
 * keys.json's text with `key` bound to the toggle in the `global` section, changed as little as possible: one line
 * is added and the person's formatting is kept. Throws when the file already binds `key` to something else (in
 * `global`), even if herdr did not load it; returns the text unchanged when it already binds the toggle.
 */
export function withBinding(text, key) {
  const entry = `${JSON.stringify(key)}: ${JSON.stringify(ACTION)}`;
  if (!text || !text.trim()) return `{\n  "global": { ${entry} }\n}\n`;
  const keys = JSON.parse(text);
  const now = keys?.global?.[key];
  if (now === ACTION) return text;
  if (now !== undefined) throw new Error(`keys.json already binds ${key} to ${JSON.stringify(now)}`);
  let out;
  const global = /"global"\s*:\s*\{/.exec(text);
  if (global) {
    // Into the global section, after its brace, indented like the line that follows.
    const at = global.index + global[0].length;
    const rest = text.slice(at);
    const empty = /^\s*\}/.test(rest);
    const indent = /^\s*\n([ \t]*)\S/.exec(rest)?.[1];
    out = empty ? `${text.slice(0, at)} ${entry} ${rest.replace(/^\s*/, "")}` : `${text.slice(0, at)}${indent !== undefined ? `\n${indent}` : " "}${entry},${rest}`;
  } else {
    // A new global section after the file's opening brace.
    const at = text.indexOf("{") + 1;
    const rest = text.slice(at);
    const empty = /^\s*\}/.test(rest);
    const indent = /^\s*\n([ \t]*)\S/.exec(rest)?.[1] ?? "  ";
    out = `${text.slice(0, at)}\n${indent}"global": { ${entry} }${empty ? "" : ","}${empty ? `\n${rest.replace(/^\s*/, "")}` : rest}`;
  }
  // The edit must give exactly the old file plus the binding.
  const want = { ...keys, global: { ...(keys.global ?? {}), [key]: ACTION } };
  if (canonical(JSON.parse(out)) !== canonical(want)) throw new Error("keys.json could not be changed safely");
  return out;
}

/** JSON with object keys sorted, to compare two values regardless of key order. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** How a key reads for people: `ctrl-space` → `Ctrl+Space`. */
export function keyLabel(key) {
  return key
    .split("-")
    .map((p) => (p.length <= 3 && /^f\d+$/.test(p) ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1)))
    .join("+");
}
