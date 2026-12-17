// The toggle key (spec "Keyboard toggle"): the mod suggests Ctrl+Space in its keys.json, never replaces a binding
// the person has, setup offers another key when that one is taken, and the popup moves the toggle to another free
// key. Plain functions, tested in Node.

export const ACTION = "herdr-voice.toggle";
export const DEFAULT_KEY = "ctrl-space";
/** What setup offers when Ctrl+Space is taken. */
export const ALTERNATIVES = ["ctrl-alt-space", "alt-shift-space", "f8"];

/**
 * A key as herdr reads it, so two spellings of one key compare equal. herdr parses keys.json's keys with gpui's
 * `Keystroke::parse` (herdr-app `src/keys.rs`, `vendor/gpui-pre/src/platform/keystroke.rs`): strokes split on
 * spaces, parts on `-`; the modifiers `ctrl`, `alt`, `shift`, `fn` and `cmd`/`super`/`win` in any order and any
 * case; `secondary` is Ctrl off macOS; the key is lower-cased, and a single upper-case letter means Shift with it.
 * Gives `ctrl-alt-shift-fn-cmd-<key>` with the modifiers in that order.
 */
export function normalKey(keys) {
  return String(keys)
    .trim()
    .split(/\s+/)
    .map((stroke) => {
      const mods = new Set();
      let key = null;
      const parts = stroke.split("-");
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const lower = part.toLowerCase();
        if (lower === "ctrl" || lower === "secondary") mods.add("ctrl");
        else if (lower === "alt" || lower === "shift" || lower === "fn") mods.add(lower);
        else if (lower === "cmd" || lower === "super" || lower === "win") mods.add("cmd");
        else if (part === "" && i === parts.length - 1 && stroke.endsWith("-")) key = "-";
        else if (part.length === 1 && part >= "A" && part <= "Z") {
          mods.add("shift");
          key = lower;
        } else key = lower;
        if (key === "-") break;
      }
      const order = ["ctrl", "alt", "shift", "fn", "cmd"].filter((m) => mods.has(m));
      return [...order, ...(key === null ? [] : [key])].join("-");
    })
    .join(" ");
}

/** Why keys.json was not changed: `in_use`, `outside_global`, `twice`, `invalid_json`, `unsafe`, `changed`. */
export class KeyError extends Error {
  constructor(kind, key) {
    super(`keys.json: ${kind}${key ? ` (${key})` : ""}`);
    this.name = "KeyError";
    this.kind = kind;
    this.key = key;
  }
}

/** What the person reads when keys.json was not changed: plain words, never a parser's or herdr's own text. */
export function keyErrorText(e) {
  if (!(e instanceof KeyError)) return "Couldn't change keys.json.";
  return {
    in_use: () => inUse(e.key),
    outside_global: () => OUTSIDE_GLOBAL,
    twice: () => TWICE,
    invalid_json: () => "keys.json isn't valid JSON; fix it first.",
    unsafe: () => "keys.json couldn't be changed safely; change the key there.",
    changed: () => "keys.json changed meanwhile; try again.",
  }[e.kind]?.() ?? "Couldn't change keys.json.";
}

const OUTSIDE_GLOBAL = "The toggle is bound outside the global section of keys.json; change it there.";
const TWICE = "keys.json binds the toggle to more than one key; change it there.";

/**
 * Where the toggle stands, from herdr's `keys()`: `{bound: "<keys>"}` when a key runs it, else `{free: [keys]}`,
 * the default first when nobody uses it, with `{taken: {keys, action}}` when the default is taken.
 */
export function keyStatus(bindings) {
  const mine = bindings.find((b) => b.action === ACTION);
  if (mine) return { bound: mine.keys };
  const used = new Map(bindings.map((b) => [normalKey(b.keys), b.action]));
  const taken = used.has(DEFAULT_KEY) ? { keys: DEFAULT_KEY, action: used.get(DEFAULT_KEY) } : null;
  const free = [DEFAULT_KEY, ...ALTERNATIVES].filter((k) => !used.has(normalKey(k)));
  return taken ? { free, taken } : { free };
}

/**
 * Setup's key step as a picker (owner feedback on rc.1), from `keyStatus`: `{rows: [{id, label, on}], pick}`, every
 * free key the popup offers too, Ctrl+Space marked suggested. `pick` is the key the arrows are on: the person's
 * pick while it is still free, else the first free key. No rows once the toggle is bound.
 */
export function keyPicks(status, pick) {
  const free = status?.bound ? [] : (status?.free ?? []);
  const on = free.includes(pick) ? pick : (free[0] ?? null);
  return { rows: free.map((key) => ({ id: key, label: `${keyLabel(key)}${key === DEFAULT_KEY ? " · suggested" : ""}`, on: key === on })), pick: on };
}

/** Setup's words when a key runs something else: the key, not the action id that holds it. */
export function inUse(key) {
  return `${keyLabel(key)} is already in use; pick another key.`;
}

/**
 * What the popup offers (spec "Change the key"): `{current, free, blocked}`, the key that runs the toggle now (or
 * null), the keys setup offers that nothing uses, and why the popup cannot move the toggle (bound outside `global`,
 * or to more than one key), or null.
 */
export function keyChoices(bindings) {
  const mine = bindings.filter((b) => b.action === ACTION);
  const used = new Set(bindings.map((b) => normalKey(b.keys)));
  const blocked = mine.length > 1 ? TWICE : mine.length === 1 && mine[0].section && mine[0].section !== "global" ? OUTSIDE_GLOBAL : null;
  return { current: mine[0]?.keys ?? null, free: [DEFAULT_KEY, ...ALTERNATIVES].filter((k) => !used.has(normalKey(k))), blocked };
}

/** keys.json's text parsed, or a `KeyError("invalid_json")`. */
function parseKeys(text) {
  try {
    return text && text.trim() ? JSON.parse(text) : {};
  } catch {
    throw new KeyError("invalid_json");
  }
}

/** Whether any section of `keys` binds `key` (in any spelling) to something other than the toggle. */
function keyTaken(keys, key) {
  const want = normalKey(key);
  return Object.values(keys ?? {}).some(
    (b) => b && typeof b === "object" && Object.entries(b).some(([k, action]) => action !== ACTION && normalKey(k) === want),
  );
}

/**
 * keys.json's text with the toggle on `key`. The toggle's entry in `global` is renamed in place, so its old key goes
 * back to the terminal and the person's formatting stays; without one, the binding is added as setup adds it
 * (`withBinding`). Throws a `KeyError` when `key` is in use in the file (in any spelling), even if herdr did not
 * load it, and when the toggle is bound outside `global` or more than once, which the person sorts out in keys.json.
 */
export function withToggleKey(text, key) {
  const keys = parseKeys(text);
  const mine = Object.entries(keys ?? {}).flatMap(([section, b]) =>
    Object.entries(b && typeof b === "object" ? b : {})
      .filter(([, action]) => action === ACTION)
      .map(([k]) => ({ section, key: k })),
  );
  if (keyTaken(keys, key)) throw new KeyError("in_use", key);
  if (mine.length === 0) return withBinding(text, key);
  if (mine.length > 1) throw new KeyError("twice");
  if (mine[0].section !== "global") throw new KeyError("outside_global");
  if (mine[0].key === key) return text;
  const entry = new RegExp(`${literal(JSON.stringify(mine[0].key))}(\\s*:\\s*)${literal(JSON.stringify(ACTION))}`, "g");
  const found = text.match(entry) ?? [];
  if (found.length !== 1) throw new KeyError("unsafe");
  const out = text.replace(entry, (_m, colon) => `${JSON.stringify(key)}${colon}${JSON.stringify(ACTION)}`);
  const global = { ...keys.global };
  delete global[mine[0].key];
  global[key] = ACTION;
  if (canonical(JSON.parse(out)) !== canonical({ ...keys, global })) throw new KeyError("unsafe");
  return out;
}

const literal = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Puts the toggle on `key` in the person's keys.json (`withToggleKey`), writing only if the file did not change
 * meanwhile. When another edit got in first, herdr refuses the write; the change is then computed again from the
 * new file, once, and a second refusal is a `KeyError("changed")`. `io` holds herdr's `appHome`, `readTextFile` and
 * `writeTextFile`. Setup and the popup both use it.
 */
export async function writeToggleKey(io, key) {
  const file = `${io.appHome()}/keys.json`;
  for (let attempt = 0; ; attempt++) {
    const text = await io.readTextFile(file);
    const next = withToggleKey(text ?? "", key);
    try {
      await io.writeTextFile(file, next, text);
      return;
    } catch {
      const now = await io.readTextFile(file).catch(() => text);
      // Refused although nothing changed: not a race, so trying again would not help.
      if (now === text) throw new KeyError("unsafe");
      if (attempt >= 1) throw new KeyError("changed");
    }
  }
}

/**
 * keys.json's text with `key` bound to the toggle in the `global` section, changed as little as possible: one line
 * is added and the person's formatting is kept. Throws `KeyError("in_use")` when any section of the file binds
 * `key` (in any spelling) to something else, even if herdr did not load it; returns the text unchanged when it
 * already binds the toggle.
 */
export function withBinding(text, key) {
  const entry = `${JSON.stringify(key)}: ${JSON.stringify(ACTION)}`;
  if (!text || !text.trim()) return `{\n  "global": { ${entry} }\n}\n`;
  const keys = parseKeys(text);
  const now = keys?.global?.[key];
  if (now === ACTION) return text;
  if (now !== undefined || keyTaken(keys, key)) throw new KeyError("in_use", key);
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
  if (canonical(JSON.parse(out)) !== canonical(want)) throw new KeyError("unsafe");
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
