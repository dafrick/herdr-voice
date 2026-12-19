// Putting the mic into a layout (spec "Mod places the mic on request", design 11, task 7.7): a floating block over
// the layout's tab node (`content.tab`), at the bottom right. herdr-app's built-in layouts take no structural edits,
// so on one of those the mod makes a copy (`layout.clone`) and edits the copy. "Skip, use the key" places a hidden
// copy instead (it draws nothing at rest), so a copy runs to take the toggle key and shows the dictation's progress
// at the mic's spot. `keepSlot` gives a layout the person switches to that hidden copy too, and `leaveOut` ("Not
// here") takes it out again for good (design 24).
//
// Plain functions on layout trees, so Node tests them (tests/unit/placement.test.ts).

export const MOD = "herdr-voice";

/** A reason the mod itself gives for not placing the mic: plain words, fit to show (herdr's own errors are not). */
export class PlacementError extends Error {
  constructor(message) {
    super(message);
    this.name = "PlacementError";
  }
}
export const MIC_ID = "herdr-voice-mic";
/** herdr-app's own layouts, replaced on every start: edits go into a copy. */
export const BUILT_IN = ["main", "terminals", "win98"];
/** Shared: the layouts the person said "Not here" to, which get no slot (design 24). */
export const OPT_OUT_KEY = "herdr-voice.no-slot";
/** Shared: when the mod last changed a layout itself, so the copy that closes because of it opens no keeper. */
export const PLACING_KEY = "herdr-voice.placing";

/**
 * The name of our copy of a built-in layout, and the title Settings shows for it: "-mic" / "+ mic" with the mic,
 * "-key" / "+ key" for "Skip, use the key", whose copy shows no mic. herdr-app takes no structural edit on its own
 * layouts (a float is one), so even the hidden copy needs a copy of the layout.
 */
export function copyName(name, { hidden = false } = {}) {
  return `${name}-${hidden ? "key" : "mic"}`;
}
export function copyTitle(name, { hidden = false } = {}) {
  return `${{ main: "Herdr", terminals: "Terminals", win98: "Herdr 98" }[name] ?? name} + ${hidden ? "key" : "mic"}`;
}

/** Whether `name` is one of our copies of a built-in layout. */
export function isCopy(name) {
  return typeof name === "string" && /-(mic|key)$/.test(name) && BUILT_IN.includes(name.replace(/-(mic|key)$/, ""));
}

/**
 * Puts the mic (or, with `hidden`, the key-only copy) into the shown layout. On a built-in layout it first makes
 * our copy (or switches to the one an earlier setup made) and edits only once herdr shows the copy: if the switch
 * does not happen in time, it stops without touching the built-in layout. `herdr` is `{run, layout, layouts,
 * shared, sleep}`. Rejects with the reason.
 */
export async function placeMic(herdr, { hidden = false, journey = false, notice = null, waitMs = 2000 } = {}) {
  const name = herdr.shared("layout");
  const opts = { hidden, journey, notice };
  herdr.setShared?.(PLACING_KEY, herdr.now?.() ?? Date.now());
  // Adding the mic is the person's word on this layout: a "Not here" for it no longer holds.
  if (!hidden) {
    const out = herdr.shared(OPT_OUT_KEY);
    if (Array.isArray(out) && out.includes(baseOf(name))) herdr.setShared?.(OPT_OUT_KEY, out.filter((n) => n !== baseOf(name)));
  }
  if (isCopy(name)) {
    // Our copy from an earlier setup: edited in place, its title saying what it now holds ("+ mic" or "+ key").
    const base = name.replace(/-(mic|key)$/, "");
    herdr.run("layout.set", { layout: { ...withMic(herdr.layout(), opts), title: copyTitle(base, { hidden }) } });
    return name;
  }
  if (!BUILT_IN.includes(name)) {
    herdr.run("layout.set", { layout: withMic(herdr.layout(), opts) });
    return name;
  }
  const copy = copyName(name, { hidden });
  // A copy from an earlier setup (on rc.1, "Remove the mic" left one without the mic) is used, not cloned again:
  // herdr refuses a clone onto an existing name with a toast, not an error (rc.1 UX trial).
  const existing = typeof herdr.layouts === "function" ? herdr.layouts() : [];
  if (Array.isArray(existing) && existing.includes(copy)) herdr.run("layout.switch", { name: copy });
  else {
    try {
      herdr.run("layout.clone", { name, as: copy });
    } catch {
      herdr.run("layout.switch", { name: copy });
    }
  }
  for (let waited = 0; herdr.shared("layout") !== copy; waited += 50) {
    if (waited >= waitMs) throw new PlacementError(`herdr did not switch to the copy “${copyTitle(name, { hidden })}”; nothing was changed`);
    await herdr.sleep(50);
  }
  herdr.run("layout.set", { layout: { ...withMic(herdr.layout(), opts), title: copyTitle(name, { hidden }) } });
  return copy;
}

/** The layout our copy was made from (`main` for `main-key`), else `name`. */
export function baseOf(name) {
  return isCopy(name) ? name.replace(/-(mic|key)$/, "") : name;
}

/**
 * The shown layout changed from `from` to one without a copy of the mic: give it the hidden copy, so the key still
 * dictates there and its progress shows at the mic's spot (design 24). Run after setup has ended (`setupDone`) by
 * the keeper the closing mic opens, as herdr names the new layout a moment after it closes the old layout's copies.
 * - A layout the person owns (or our copy they took the mic out of): the hidden copy goes into its file.
 * - herdr's "Terminals" and "Herdr 98": herdr shows our copy instead, the first with a copy of the mic, else a new
 *   "<name>-key" with the hidden copy, written before the switch, since the switch closes the keeper. A copy is
 *   never written again: what the person did to it (Add the mic, say) stays.
 * - herdr's "Herdr" (`main`) is never left for a copy: herdr's "next layout" starts from it, so a copy that sorts
 *   later would skip layouts. It gets the key catcher instead (`catchKey`), which can only say why the key does
 *   nothing there.
 * Not on a layout said "Not here" to (OPT_OUT_KEY). `herdr` is placeMic's, plus `read(name)` (a promise of `{text,
 * tree}` of a layout's file, or null), `write(name, tree, expected)` (refused unless the file's text is still
 * `expected`, null for no file) and `catchKey()`. Nothing is written or switched once herdr shows another layout.
 * Returns the layout given the slot, or null when nothing was needed or possible.
 */
export async function keepSlot(herdr, { from, setupDone, journey = false, waitMs = 200 } = {}) {
  if (!setupDone) return null;
  // herdr closes the copies of the old layout before it names the new one: wait a moment for the name. A close for
  // any other reason (a change to this layout, a quit) sees no new name and changes nothing.
  for (let waited = 0; herdr.shared("layout") === from && waited < waitMs; waited += 25) await herdr.sleep(25);
  const to = herdr.shared("layout");
  if (typeof to !== "string" || !to || to === from) return null;
  const out = herdr.shared(OPT_OUT_KEY);
  if (Array.isArray(out) && out.includes(baseOf(to))) return null;
  const still = () => herdr.shared("layout") === to;
  try {
    const file = await herdr.read(to);
    if (!file || micIn(file.tree) || !tabNode(file.tree) || !still()) return null;
    const opts = { hidden: true, journey, notice: NOTICE.switched };
    if (to === "main") {
      herdr.catchKey();
      return to;
    }
    if (!BUILT_IN.includes(to)) {
      await herdr.write(to, withMic(file.tree, opts), file.text);
      return to;
    }
    const existing = typeof herdr.layouts === "function" ? herdr.layouts() : [];
    for (const copy of [copyName(to), copyName(to, { hidden: true })]) {
      if (!existing.includes(copy)) continue;
      const theirs = await herdr.read(copy);
      if (!theirs || !micIn(theirs.tree)) continue;
      if (!still()) return null;
      herdr.run("layout.switch", { name: copy });
      return copy;
    }
    const copy = copyName(to, { hidden: true });
    // Ours, but someone took the mic out of it: theirs to keep that way.
    if (existing.includes(copy)) return null;
    await herdr.write(copy, { ...withMic(file.tree, opts), title: copyTitle(to, { hidden: true }) }, null);
    if (!still()) return null;
    herdr.run("layout.switch", { name: copy });
    return copy;
  } catch {
    return null;
  }
}

/**
 * "Not here" on the switched notice: this layout keeps no slot. Our copy of herdr's layout gives way to herdr's own;
 * the person's layout loses the hidden copy from its file. Either is remembered (OPT_OUT_KEY) until "Add the mic"
 * there. Nothing on a layout that shows the mic. `herdr` is keepSlot's, plus `setShared` and `now`. Returns the
 * layout left without the slot, or null.
 */
export async function leaveOut(herdr) {
  const name = herdr.shared("layout");
  const file = await herdr.read(name);
  if (!file || micIn(file.tree) !== "hidden") return null;
  const base = baseOf(name);
  const out = herdr.shared(OPT_OUT_KEY);
  herdr.setShared(OPT_OUT_KEY, [...(Array.isArray(out) ? out.filter((n) => n !== base) : []), base]);
  herdr.setShared(PLACING_KEY, herdr.now());
  if (base !== name && BUILT_IN.includes(base)) {
    herdr.run("layout.switch", { name: base });
    return base;
  }
  await herdr.write(name, withoutMic(file.tree), file.text);
  return name;
}

/**
 * Why a hidden copy was placed, as its `props.notice`: it says so once, at the mic's spot (spec "Control without the
 * mic"). `skipped`: "Skip, use the key" in setup; `removed`: "Remove the mic"; `switched`: herdr showed a layout
 * without the mic and the mod gave it the hidden copy.
 */
export const NOTICE = { skipped: "skipped", removed: "removed", switched: "switched" };

function nodes(node, out = []) {
  if (!node || typeof node !== "object") return out;
  out.push(node);
  for (const c of node.children ?? []) nodes(c, out);
  return out;
}

/** The node that shows the active tab's terminals, where the mic floats; null when the layout has none. */
export function tabNode(layout) {
  return nodes(layout).find((n) => n.content && n.content.tab !== undefined) ?? null;
}

const isMic = (block) => block?.content?.mod === MOD;

/** How the mic is in the layout: `"shown"`, `"hidden"` (the key-only copy) or null. */
export function micIn(layout) {
  for (const n of nodes(layout)) {
    const mic = (n.floating ?? []).find(isMic);
    if (mic) return mic.content?.props?.hidden === true ? "hidden" : "shown";
  }
  return null;
}

/** A copy of `layout` without the mic, wherever it floats. */
export function withoutMic(layout) {
  const copy = JSON.parse(JSON.stringify(layout));
  for (const n of nodes(copy)) {
    if (!n.floating) continue;
    n.floating = n.floating.filter((b) => !isMic(b));
    if (n.floating.length === 0) delete n.floating;
  }
  return copy;
}

/**
 * A copy of `layout` with the mic floating at the bottom right of its tab node; `hidden` places the key-only copy,
 * and `notice` (NOTICE) says why, for the one-time notice. Any mic already there is replaced; its other props stay.
 * `journey` (only in a journey sandbox) adds the prop that lets it record what it shows, as the journeys' own mic
 * has. Throws when the layout shows no tab.
 */
export function withMic(layout, { hidden = false, journey = false, notice = null } = {}) {
  let props = {};
  for (const n of nodes(layout)) {
    const mic = (n.floating ?? []).find(isMic);
    if (mic) props = { ...(mic.content?.props ?? {}) };
  }
  delete props.hidden;
  delete props.notice;
  if (journey) props.journey = true;
  if (hidden && notice) props.notice = notice;
  const copy = withoutMic(layout);
  const node = tabNode(copy);
  if (!node) throw new PlacementError("this layout shows no terminals to put the mic over");
  const block = { id: MIC_ID, content: { mod: MOD, props: hidden ? { ...props, hidden: true } : props }, edge: "bottom", align: "end" };
  node.floating = [...(node.floating ?? []), block];
  return copy;
}
