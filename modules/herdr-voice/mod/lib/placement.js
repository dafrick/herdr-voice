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

/**
 * The name of our copy of a built-in layout (add-uninstall design 2): `<name>-herdr-voice`, or `<name>-herdr-voice-<n>`
 * when that name is taken by something not ours (copyFor). One copy per layout: whether it shows the mic is the
 * float's `hidden` prop, and its title, the one Settings shows, says it: "+ mic", or "+ key" for "Skip, use the key".
 * herdr-app takes no structural edit on its own layouts (a float is one), so even the hidden copy needs a copy.
 * 0.1.4 and older named copies `<name>-mic` and `<name>-key`; those still count as ours (isCopy).
 */
export function copyName(name, { n = 1 } = {}) {
  return n > 1 ? `${name}-herdr-voice-${n}` : `${name}-herdr-voice`;
}
export function copyTitle(name, { hidden = false } = {}) {
  return `${{ main: "Herdr", terminals: "Terminals", win98: "Herdr 98" }[name] ?? name} + ${hidden ? "key" : "mic"}`;
}

const NEW_COPY = new RegExp(`^(${BUILT_IN.join("|")})-herdr-voice(-[0-9]+)?$`);
const OLD_COPY = new RegExp(`^(${BUILT_IN.join("|")})-(mic|key)$`);

/** Whether `name` is a name of our copies of a built-in layout, this version's or an older one's. */
export function isCopy(name) {
  return typeof name === "string" && (NEW_COPY.test(name) || OLD_COPY.test(name));
}

/** The layout our copy was made from (`main` for `main-herdr-voice-2` or `main-key`), else `name`. */
export function baseOf(name) {
  if (typeof name !== "string") return name;
  return NEW_COPY.exec(name)?.[1] ?? OLD_COPY.exec(name)?.[1] ?? name;
}

/**
 * Whether the layout `name` with the tree `tree` is a copy the mod made (add-uninstall design 3): a copy's name, and
 * the mod's float in it or the copy's title. A layout with such a name and neither is the person's.
 */
export function isOurCopy(name, tree) {
  if (!isCopy(name) || !tree || typeof tree !== "object") return false;
  const base = baseOf(name);
  return micIn(tree) !== null || tree.title === copyTitle(base) || tree.title === copyTitle(base, { hidden: true });
}

/** The layout names settings.json holds options for (`layouts.<name>`), from its text; [] when unreadable. */
export function optionNames(settingsText) {
  try {
    const layouts = JSON.parse(settingsText ?? "")?.layouts;
    return layouts && typeof layouts === "object" && !Array.isArray(layouts) ? Object.keys(layouts) : [];
  } catch {
    return [];
  }
}

/**
 * Which copy of herdr's layout `base` to use (add-uninstall design 2): `{name, reuse}`. A copy of ours that is there
 * already, an older version's too, is reused (switch to it). Else the first of `<base>-herdr-voice`, `-2`, `-3`, …
 * with no layout file and no options in settings.json. A name whose only trace is the options of a copy the manifest
 * says the mod made has those cleared first (`dropOptions`); a name taken by anything else is skipped, so herdr's
 * "already has layout options" never comes. `herdr` is placeMic's; `layouts`, `read`, `settingsText`, `manifest` and
 * `dropOptions` are each optional.
 */
export async function copyFor(herdr, base) {
  const existing = typeof herdr.layouts === "function" ? (herdr.layouts() ?? []) : [];
  const read = async (name) => (typeof herdr.read === "function" ? ((await herdr.read(name))?.tree ?? null) : null);
  for (const name of existing) {
    if (isCopy(name) && baseOf(name) === base && isOurCopy(name, await read(name))) return { name, reuse: true };
  }
  const options = optionNames(typeof herdr.settingsText === "function" ? await herdr.settingsText() : null);
  const recorded = (typeof herdr.manifest === "function" ? herdr.manifest()?.copies : null) ?? {};
  for (let n = 1; n < 100; n++) {
    const name = copyName(base, { n });
    if (existing.includes(name)) continue;
    if (!options.includes(name)) return { name, reuse: false };
    if (recorded[name] === base && typeof herdr.dropOptions === "function") {
      try {
        await herdr.dropOptions(name);
        return { name, reuse: false };
      } catch {
        // Couldn't clear them (settings.json changed meanwhile, say): the next name instead.
      }
    }
  }
  throw new PlacementError("there is no free name for a copy of this layout");
}

/**
 * Puts the mic (or, with `hidden`, the key-only copy) into the shown layout. On a built-in layout it first makes
 * our copy (or switches to the one an earlier setup made, copyFor) and edits only once herdr shows the copy: if the
 * switch does not happen in time, it stops without touching the built-in layout. `herdr` is `{run, layout, layouts,
 * shared, sleep}`, with copyFor's `read`, `settingsText`, `manifest` and `dropOptions`, and `record(change)`
 * (lib/manifest.js), each optional. Rejects with the reason.
 */
export async function placeMic(herdr, { hidden = false, journey = false, notice = null, waitMs = 2000 } = {}) {
  const name = herdr.shared("layout");
  const opts = { hidden, journey, notice };
  // Adding the mic is the person's word on this layout: a "Not here" for it no longer holds.
  if (!hidden) {
    const out = herdr.shared(OPT_OUT_KEY);
    if (Array.isArray(out) && out.includes(baseOf(name))) herdr.setShared?.(OPT_OUT_KEY, out.filter((n) => n !== baseOf(name)));
  }
  if (isCopy(name)) {
    // Our copy from an earlier setup: edited in place, its title saying what it now holds ("+ mic" or "+ key").
    herdr.run("layout.set", { layout: { ...withMic(herdr.layout(), opts), title: copyTitle(baseOf(name), { hidden }) } });
    return name;
  }
  if (!BUILT_IN.includes(name)) {
    herdr.run("layout.set", { layout: withMic(herdr.layout(), opts) });
    herdr.record?.({ float: name });
    return name;
  }
  // A copy from an earlier setup (on rc.1, "Remove the mic" left one without the mic) is used, not cloned again:
  // herdr refuses a clone onto an existing name with a toast, not an error (rc.1 UX trial).
  const { name: copy, reuse } = await copyFor(herdr, name);
  if (reuse) herdr.run("layout.switch", { name: copy });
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
  herdr.record?.({ copy, base: name });
  return copy;
}

/**
 * The shown layout changed from `from` to one without a copy of the mic: give it the hidden copy, so the key still
 * dictates there and its progress shows at the mic's spot (design 24). Run after setup has ended (`setupDone`) by
 * the keeper the closing mic opens, as herdr names the new layout a moment after it closes the old layout's copies.
 * - A layout the person owns: the hidden copy goes into its file. Our copy someone took the mic out of stays so.
 * - herdr's "Terminals" and "Herdr 98": herdr shows our copy instead, the first with a copy of the mic, else a new
 *   "<name>-herdr-voice" with the hidden copy, written before the switch, since the switch closes the keeper. A copy is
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
  if (Array.isArray(out) && out.includes(baseOf(to))) {
    // No slot, but its listener answers the palette there (main.js Listener, add-uninstall design 6).
    herdr.openListener?.(baseOf(to));
    return null;
  }
  const still = () => herdr.shared("layout") === to;
  try {
    const file = await herdr.read(to);
    if (!file || micIn(file.tree) || !tabNode(file.tree) || !still()) return null;
    const opts = { hidden: true, journey, notice: NOTICE.switched };
    if (to === "main") {
      herdr.catchKey();
      return to;
    }
    // Ours, but someone took the mic out of it: theirs to keep that way, whichever way herdr came to it.
    if (isCopy(to)) return null;
    if (!BUILT_IN.includes(to)) {
      await herdr.write(to, withMic(file.tree, opts), file.text);
      herdr.record?.({ float: to });
      return to;
    }
    const existing = typeof herdr.layouts === "function" ? herdr.layouts() : [];
    // Our copies of it, this version's and older ones': the first with the mic is shown instead.
    const copies = existing.filter((n) => isCopy(n) && baseOf(n) === to);
    for (const copy of copies) {
      const theirs = await herdr.read(copy);
      if (!theirs || !micIn(theirs.tree)) continue;
      if (!still()) return null;
      herdr.run("layout.switch", { name: copy });
      return copy;
    }
    // Ours, but someone took the mic out of it: theirs to keep that way.
    if (copies.length) return null;
    const { name: copy } = await copyFor({ layouts: herdr.layouts, settingsText: herdr.settingsText }, to);
    await herdr.write(copy, { ...withMic(file.tree, opts), title: copyTitle(to, { hidden: true }) }, null);
    herdr.record?.({ copy, base: to });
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
 * there. Nothing on a layout that shows the mic. `herdr` is keepSlot's, plus `setShared`. Returns the
 * layout left without the slot, or null.
 */
export async function leaveOut(herdr) {
  const name = herdr.shared("layout");
  const file = await herdr.read(name);
  if (!file || micIn(file.tree) !== "hidden") return null;
  const base = baseOf(name);
  const out = herdr.shared(OPT_OUT_KEY);
  herdr.setShared(OPT_OUT_KEY, [...(Array.isArray(out) ? out.filter((n) => n !== base) : []), base]);
  // herdr's own layout gets its listener from the keeper there (keepSlot); the person's from here, before the write
  // closes this copy (main.js Listener, add-uninstall design 6).
  if (base !== name && BUILT_IN.includes(base)) {
    herdr.run("layout.switch", { name: base });
    return base;
  }
  herdr.openListener?.(name);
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
