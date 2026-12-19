// Putting the mic into a layout (spec "Mod places the mic on request", design 11, task 7.7): a floating block over
// the layout's tab node (`content.tab`), at the bottom right. herdr-app's built-in layouts take no structural edits,
// so on one of those the mod makes a copy (`layout.clone`) and edits the copy. "Skip, use the key" places a hidden
// copy instead (it draws nothing), so a copy runs to take the toggle key.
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
export async function placeMic(herdr, { hidden = false, journey = false, waitMs = 2000 } = {}) {
  const name = herdr.shared("layout");
  if (isCopy(name)) {
    // Our copy from an earlier setup: edited in place, its title saying what it now holds ("+ mic" or "+ key").
    const base = name.replace(/-(mic|key)$/, "");
    herdr.run("layout.set", { layout: { ...withMic(herdr.layout(), { hidden, journey }), title: copyTitle(base, { hidden }) } });
    return name;
  }
  if (!BUILT_IN.includes(name)) {
    herdr.run("layout.set", { layout: withMic(herdr.layout(), { hidden, journey }) });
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
  herdr.run("layout.set", { layout: { ...withMic(herdr.layout(), { hidden, journey }), title: copyTitle(name, { hidden }) } });
  return copy;
}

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
 * A copy of `layout` with the mic floating at the bottom right of its tab node; `hidden` places the key-only copy.
 * Any mic already there is replaced; its other props stay. `journey` (only in a journey sandbox) adds the prop that
 * lets it record what it shows, as the journeys' own mic has. Throws when the layout shows no tab.
 */
export function withMic(layout, { hidden = false, journey = false } = {}) {
  let props = {};
  for (const n of nodes(layout)) {
    const mic = (n.floating ?? []).find(isMic);
    if (mic) props = { ...(mic.content?.props ?? {}) };
  }
  delete props.hidden;
  if (journey) props.journey = true;
  const copy = withoutMic(layout);
  const node = tabNode(copy);
  if (!node) throw new PlacementError("this layout shows no terminals to put the mic over");
  const block = { id: MIC_ID, content: { mod: MOD, props: hidden ? { ...props, hidden: true } : props }, edge: "bottom", align: "end" };
  node.floating = [...(node.floating ?? []), block];
  return copy;
}
