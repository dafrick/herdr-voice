// "Voice: uninstall" (add-uninstall design 3 to 5): removes what setup and the settings made, each only if it is still
// the mod's, keeping the rest of the person's files as they were, and says what it removed and what it left.
//
// `io` comes in (herdr's functions, `exec`, the folders), so Node tests it with fakes (tests/unit/uninstall.test.ts).
import { BUILT_IN, MIC_ID, baseOf, isCopy, isOurCopy, micIn, optionNames, withoutMic } from "./placement.js";
import { keyLabel } from "./keys.js";
import { readManifest } from "./manifest.js";

/**
 * Set while the uninstall runs, and until its dialog closes: the mod's kept windows close themselves (main.js). Its
 * value is a lease, the time it was last renewed (the dialog renews it while open), so herdr quitting mid-run cannot
 * leave the mod off for good, a reinstall included (review of #159); setup also clears a lease nobody renews.
 */
export const UNINSTALLING_KEY = "herdr-voice.uninstalling";
/** How long the lease lasts unless renewed. */
export const UNINSTALL_LEASE_MS = 60_000;

/** Whether an uninstall runs now: a lease renewed less than UNINSTALL_LEASE_MS ago. `get` is herdr's `shared`. */
export function uninstalling(get, now = Date.now()) {
  const at = get(UNINSTALLING_KEY);
  return typeof at === "number" && at <= now + 5_000 && now - at < UNINSTALL_LEASE_MS;
}

/** Takes or renews the lease. */
export function renewUninstalling(setShared, now = Date.now()) {
  setShared(UNINSTALLING_KEY, now);
}

/**
 * The dialog's note under its question: what "Yes" does. With an earful on PATH (Nix, say) yes still deletes the
 * folders it shares with the mod's, its models and its settings, and stops its service: say so (review of #159).
 */
export function keepNote(onPath) {
  if (!onPath) return "Keeping them makes a reinstall quick.";
  return `Yes deletes the speech models and Earful's settings, which your own earful (${onPath}) uses too, and stops its service; that earful itself stays. Keeping them makes a reinstall quick.`;
}

/** Every shared key the mod keeps; uninstall sets each to null (herdr cannot remove a key from shared.json). */
export const SHARED_KEYS = [
  "herdr-voice.setup-done",
  "herdr-voice.installed",
  "herdr-voice.no-slot",
  "herdr-voice.notices",
  "herdr-voice.popup-open",
  "herdr-voice.leader",
  "herdr-voice.owner",
  "herdr-voice.copies",
  "herdr-voice.practice",
  "herdr-voice.practice-session",
  UNINSTALLING_KEY,
];

// ---- JSON text edits ----------------------------------------------------------------------------------------------

/** The index after the whitespace at `i`. */
function ws(text, i) {
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
}

/** The index after the JSON string starting at `i` (a `"`). */
function stringEnd(text, i) {
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === "\\") j++;
    else if (text[j] === '"') return j + 1;
  }
  throw new Error("unterminated string");
}

/** The index after the JSON value starting at `i` (no leading whitespace). */
function valueEnd(text, i) {
  const c = text[i];
  if (c === '"') return stringEnd(text, i);
  if (c === "{" || c === "[") {
    const close = c === "{" ? "}" : "]";
    let j = ws(text, i + 1);
    if (text[j] === close) return j + 1;
    for (;;) {
      if (c === "{") {
        j = ws(text, stringEnd(text, j));
        if (text[j] !== ":") throw new Error("expected :");
        j = ws(text, j + 1);
      }
      j = ws(text, valueEnd(text, j));
      if (text[j] === ",") j = ws(text, j + 1);
      else if (text[j] === close) return j + 1;
      else throw new Error("expected , or close");
    }
  }
  const m = /^(true|false|null|-?\d+(\.\d+)?([eE][+-]?\d+)?)/.exec(text.slice(i));
  if (!m) throw new Error("bad value");
  return i + m[0].length;
}

/** The members of the object starting at `i` (a `{`): `{key, keyStart, valueStart, valueEnd}`, and where it ends. */
function members(text, i) {
  const out = [];
  let j = ws(text, i + 1);
  if (text[j] === "}") return { out, end: j + 1 };
  for (;;) {
    const keyStart = j;
    const keyEnd = stringEnd(text, j);
    const key = JSON.parse(text.slice(keyStart, keyEnd));
    j = ws(text, keyEnd);
    j = ws(text, j + 1);
    const valueStart = j;
    const end = valueEnd(text, j);
    out.push({ key, keyStart, valueStart, valueEnd: end });
    j = ws(text, end);
    if (text[j] === ",") j = ws(text, j + 1);
    else return { out, end: j + 1 };
  }
}

/** JSON with object keys sorted, to compare two values regardless of key order. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * `text` (a JSON object) without the member at `path` (keys from the top), cut out with its comma and nothing else
 * changed. Returns `text` when there is no such member. When the cut would not give exactly the old value without the
 * member (a file the scanner reads otherwise), the value is written out whole instead (add-uninstall design 4).
 * Throws on text that is not JSON.
 */
export function withoutMember(text, path) {
  const value = JSON.parse(text);
  let parent = value;
  for (const key of path.slice(0, -1)) {
    parent = parent?.[key];
    if (!parent || typeof parent !== "object" || Array.isArray(parent)) return text;
  }
  const last = path.at(-1);
  if (!parent || typeof parent !== "object" || !Object.hasOwn(parent, last)) return text;
  delete parent[last];
  try {
    let at = ws(text, 0);
    for (const key of path.slice(0, -1)) {
      const m = members(text, at).out.find((x) => x.key === key);
      at = m.valueStart;
    }
    const { out } = members(text, at);
    const k = out.findIndex((x) => x.key === last);
    let cut;
    if (out.length === 1) cut = text.slice(0, at + 1) + text.slice(out[0].valueEnd).replace(/^\s*/, "");
    else if (k < out.length - 1) cut = text.slice(0, out[k].keyStart) + text.slice(out[k + 1].keyStart);
    else cut = text.slice(0, out[k - 1].valueEnd) + text.slice(out[k].valueEnd);
    if (canonical(JSON.parse(cut)) === canonical(value)) return cut;
  } catch {
    // The scanner and JSON.parse disagree: written out whole below.
  }
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** A value at `path` in the JSON `text`, or undefined. */
function at(text, path) {
  let v = JSON.parse(text);
  for (const key of path) v = v && typeof v === "object" ? v[key] : undefined;
  return v;
}

const isEmptyObject = (v) => v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0;

/**
 * keys.json's text without the bindings to `herdr-voice.*` commands, and without a `global` section that setup made
 * (`globalCreated`, from the manifest) once it is empty: `{text, removed: [{section, key, action}]}`.
 */
export function withoutBindings(text, { globalCreated = false } = {}) {
  if (!text || !text.trim()) return { text, removed: [] };
  const keys = JSON.parse(text);
  const removed = [];
  let out = text;
  for (const [section, b] of Object.entries(keys && typeof keys === "object" ? keys : {})) {
    if (!b || typeof b !== "object" || Array.isArray(b)) continue;
    for (const [key, action] of Object.entries(b)) {
      if (typeof action === "string" && action.startsWith("herdr-voice.")) {
        out = withoutMember(out, [section, key]);
        removed.push({ section, key, action });
      }
    }
  }
  if (removed.length && globalCreated && isEmptyObject(at(out, ["global"]))) out = withoutMember(out, ["global"]);
  return { text: out, removed };
}

/**
 * settings.json's text without `layouts.<name>` for each of `names`, and without `layouts` once that is empty:
 * `{text, removed: [names]}`.
 */
export function withoutOptions(text, names) {
  if (!text || !text.trim()) return { text, removed: [] };
  const have = optionNames(text);
  const removed = names.filter((n) => have.includes(n));
  let out = text;
  for (const name of removed) out = withoutMember(out, ["layouts", name]);
  if (removed.length && isEmptyObject(at(out, ["layouts"]))) out = withoutMember(out, ["layouts"]);
  return { text: out, removed };
}

// ---- the plan ------------------------------------------------------------------------------------------------------

/**
 * What to remove from the layouts (add-uninstall design 3). `files`: `{name: {text, tree} | null}` for every layout;
 * `settingsText`; `manifest` (lib/manifest.js `readManifest`); `shown`: the layout shown. Returns `{copies: [{name,
 * text, title}], floats: [{name, text, tree}], options: [names], switchTo}`: our copies to delete, the person's
 * layouts to write without the mic, the `layouts.<name>` options to remove (the copies' and stale ones of copy names
 * whose file is gone), and the layout to show first when the shown one is a copy to delete (else null).
 */
export function layoutPlan({ files, settingsText, manifest, shown }) {
  const copies = [];
  const floats = [];
  for (const [name, file] of Object.entries(files)) {
    if (!file?.tree) continue;
    if (isOurCopy(name, file.tree)) copies.push({ name, text: file.text, title: typeof file.tree.title === "string" ? file.tree.title : name });
    else if (!BUILT_IN.includes(name) && micIn(file.tree)) floats.push({ name, text: file.text, tree: withoutMic(file.tree) });
  }
  const gone = new Set(copies.map((c) => c.name));
  const options = optionNames(settingsText).filter((n) => gone.has(n) || (isCopy(n) && !(n in files)));
  let switchTo = null;
  if (gone.has(shown)) {
    const before = manifest?.before;
    switchTo = before && before in files && !gone.has(before) ? before : baseOf(shown);
  }
  return { copies, floats, options, switchTo };
}

// ---- running it ---------------------------------------------------------------------------------------------------

/**
 * Writes `path` with `edit(text)` (`{text, removed}`) only if unchanged since read; a refused write is tried once
 * more from the file as it is then (add-uninstall design 4). Resolves the `removed` of the edit written.
 */
async function editFile(io, path, edit) {
  for (let attempt = 0; ; attempt++) {
    const text = await io.readTextFile(path);
    if (text == null) return [];
    const next = edit(text);
    if (!next.removed.length || next.text === text) return next.removed;
    try {
      await io.writeTextFile(path, next.text, text);
      return next.removed;
    } catch (e) {
      if (attempt >= 1) throw e;
    }
  }
}

/** A path fit to delete: absolute, ending in `/<last>`, with no `..`. */
function safePath(path, last) {
  return typeof path === "string" && path.startsWith("/") && path.endsWith(`/${last}`) && !path.split("/").includes("..") && path.length > last.length + 2;
}

/**
 * Runs the uninstall. `io`: `{appHome(), layouts(), readTextFile, writeTextFile, exec, run, shared, setShared, sleep,
 * dataHome(), configHome(), stateHome(), earfulOnPath()}` (`earfulOnPath` resolves the path of an `earful` on PATH that is not the
 * mod's, or null). `deleteData`: also delete Earful's folders. `step(text)` reports progress. Resolves `{removed,
 * kept, failed}`, lists of plain lines; the mod's own folder is left for `removeModFolder`, after the report shows.
 */
export async function uninstall(io, { deleteData = false, step = () => {}, waitMs = 3000 } = {}) {
  const removed = [];
  const kept = [];
  const failed = [];
  const home = io.appHome();
  const manifest = readManifest(io.shared);
  renewUninstalling(io.setShared);

  // The layouts: switch off a copy first, then delete the copies, then the floats in the person's layouts.
  step("Layouts…");
  const files = {};
  for (const name of io.layouts()) {
    try {
      const text = await io.readTextFile(`${home}/layouts/${name}.json`);
      files[name] = text == null ? null : { text, tree: JSON.parse(text) };
    } catch {
      files[name] = null;
    }
  }
  const settingsPath = `${home}/settings.json`;
  const plan = layoutPlan({ files, settingsText: await io.readTextFile(settingsPath).catch(() => null), manifest, shown: io.shared("layout") });
  if (plan.switchTo) {
    io.run("layout.switch", { name: plan.switchTo });
    for (let waited = 0; io.shared("layout") !== plan.switchTo && waited < waitMs; waited += 50) await io.sleep(50);
  }
  const onCopy = io.shared("layout");
  for (const copy of plan.copies) {
    if (copy.name === onCopy) {
      failed.push(`Layout “${copy.title}” (${copy.name}): it is still shown; delete layouts/${copy.name}.json with Herdr closed`);
      plan.options = plan.options.filter((n) => n !== copy.name);
      continue;
    }
    const path = `${home}/layouts/${copy.name}.json`;
    // Read again just before: deleted only while it holds what was found to be ours.
    const now = await io.readTextFile(path).catch(() => null);
    if (now !== copy.text) {
      failed.push(`Layout “${copy.title}” (${copy.name}): it changed meanwhile, so it stays`);
      plan.options = plan.options.filter((n) => n !== copy.name);
      continue;
    }
    const r = await io.exec("rm", ["-f", "--", path]).catch(() => ({ code: 1 }));
    if (r.code === 0) removed.push(`Layout “${copy.title}” (layouts/${copy.name}.json)`);
    else failed.push(`Layout “${copy.title}”: couldn't delete layouts/${copy.name}.json`);
  }
  for (const f of plan.floats) {
    try {
      await io.writeTextFile(`${home}/layouts/${f.name}.json`, `${JSON.stringify(f.tree, null, 2)}\n`, f.text);
      removed.push(`The mic in your layout “${f.name}”`);
    } catch {
      failed.push(`The mic in your layout “${f.name}”: the file changed meanwhile; remove the ${MIC_ID} float by hand`);
    }
  }
  if (plan.options.length) {
    try {
      const gone = await editFile(io, settingsPath, (text) => withoutOptions(text, plan.options));
      if (gone.length) removed.push(`Layout options in settings.json (${gone.map((n) => `layouts.${n}`).join(", ")})`);
    } catch {
      failed.push(`Layout options in settings.json: the file changed meanwhile; remove ${plan.options.map((n) => `layouts.${n}`).join(", ")} by hand`);
    }
  }

  // The toggle key.
  step("Keys…");
  try {
    const gone = await editFile(io, `${home}/keys.json`, (text) => withoutBindings(text, { globalCreated: manifest.globalCreated }));
    for (const b of gone) removed.push(`${b.action === "herdr-voice.toggle" ? "The toggle key" : b.action}, ${keyLabel(b.key)}, in keys.json`);
  } catch {
    failed.push("keys.json: it changed meanwhile or isn't valid JSON; remove the herdr-voice lines by hand");
  }

  // Earful (design 3): its service, then, if asked, its folders; never an earful on PATH.
  step("Earful…");
  const data = await io.dataHome();
  const config = await io.configHome();
  const state = io.stateHome ? await io.stateHome() : null;
  const ourBin = data ? `${data}/earful/bin/current/earful` : null;
  const ours = ourBin ? (await io.exec("test", ["-x", ourBin]).catch(() => ({ code: 1 }))).code === 0 : false;
  const onPath = await io.earfulOnPath();
  if (ours || deleteData) {
    // One service per person: whichever earful started it, either binary stops it, so the mod's own, when there,
    // stops it even if the PATH one runs it.
    const bin = ours ? ourBin : onPath;
    if (bin) {
      const r = await io.exec(bin, ["service", "stop", "--now", "--json"], { timeout: 15_000 }).catch(() => null);
      if (r && r.code === 0) removed.push("Earful's service (stopped)");
    }
  }
  if (deleteData) {
    for (const [dir, what] of [
      [data && `${data}/earful`, "Earful and its speech models"],
      [config && `${config}/earful`, "Earful's settings"],
      // Its log (add-service-log design 4), after the service stopped above.
      [state && `${state}/earful`, "Earful's log"],
    ]) {
      if (!safePath(dir, "earful")) {
        failed.push(`${what}: couldn't tell where they are`);
        continue;
      }
      const there = (await io.exec("test", ["-e", dir]).catch(() => ({ code: 1 }))).code === 0;
      if (!there) continue;
      const r = await io.exec("rm", ["-rf", "--", dir], { timeout: 120_000 }).catch(() => ({ code: 1 }));
      if (r.code === 0) removed.push(`${what} (${dir})`);
      else failed.push(`${what}: couldn't delete ${dir}`);
    }
  } else if (ours || manifest.earful) {
    kept.push(`Earful and its speech models (${data}/earful), so a reinstall is quick`);
    if (safePath(state && `${state}/earful`, "earful") && (await io.exec("test", ["-e", `${state}/earful`]).catch(() => ({ code: 1 }))).code === 0) {
      kept.push(`Earful's log (${state}/earful)`);
    }
  }
  if (onPath) kept.push(`The earful on your PATH (${onPath}): it isn't the mod's; remove it the way you installed it`);

  // The mod's shared state last but one; its folder goes when the dialog closes (removeModFolder).
  for (const key of SHARED_KEYS) if (key !== UNINSTALLING_KEY) io.setShared(key, null);
  renewUninstalling(io.setShared);
  return { removed, kept, failed };
}

/** The mod's folder under herdr's home, or null when `home` gives no safe path. */
export function modFolder(home) {
  if (typeof home !== "string" || !home.startsWith("/") || home.length < 2 || home.split("/").includes("..")) return null;
  const dir = `${home}/mods/herdr-voice`;
  return safePath(dir, "herdr-voice") && dir.endsWith("/mods/herdr-voice") ? dir : null;
}

/**
 * Deletes the mod's own folder a second after the dialog has closed (design 5): herdr takes a folder deleted once no
 * copy of the mod runs, and drops the palette entries at once. The `sh` runs on after the mod has gone.
 */
export function removeModFolder(io) {
  const dir = modFolder(io.appHome());
  if (!dir) return false;
  io.exec("sh", ["-c", 'sleep 1; rm -rf -- "$1"', "sh", dir], { timeout: 30_000 }).catch(() => {});
  io.setShared(UNINSTALLING_KEY, null);
  return true;
}

/** The one-line summary of a report, for herdr's notification once the dialog has closed. */
export function reportSummary({ removed, failed }) {
  if (failed.length) return `${failed.length === 1 ? "One thing needs" : `${failed.length} things need`} doing by hand: ${failed.join("; ")}`;
  return `Removed: ${removed.length ? removed.join("; ") : "nothing else was there"}.`;
}

/**
 * Clears the stale options of our copy `name` in settings.json (copyFor, add-uninstall design 2), writing only if the
 * file is unchanged since read; rejects when it changed twice. `io` is `{readTextFile, writeTextFile}`.
 */
export async function dropOptions(io, path, name) {
  await editFile(io, path, (text) => withoutOptions(text, [name]));
}
