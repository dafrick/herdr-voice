// What journey tests import (ADR 0021, design 2g): `test` with the `herdr` and `journey` fixtures, and `expect` with
// matchers for what herdr-app shows.
//
//   import { test, expect } from "../../../../scripts/journeys/journey.ts";
//   test.describe("Say hello", () => {
//     test("Greet", async ({ herdr, journey }) => {
//       await journey.you("greet", "You ask the mod to greet", { branch: "greet" }, () => herdr.do("journey-sample.greet"));
//       await journey.outcome("hello", "The mod says hello", () => expect(herdr).toShowNote("Hello"));
//     });
//   });
//
// Each test is one path through the journey; steps with the same id in different tests are the same step. Each step
// records its id, kind, title and branch as a `journey-step` annotation and attaches a screenshot taken after it; the
// reporter (reporter.ts) merges the paths into the storyboard.
import { expect as baseExpect, test as base } from "@playwright/test";
import type { TestInfo } from "@playwright/test";
import type { FrameRecord, StepKind, StepRecord } from "./lib/graph.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { clientName, modTraffic } from "./lib/coverage.ts";
import { Earful, earfulBinDir, placeInstalledEarful, scriptPath } from "./lib/earful.ts";
import { smokeTag } from "./select.ts";
import { Herdr, settleTally, waitMs } from "./lib/herdr.ts";
import type { Mod, StartOptions } from "./lib/herdr.ts";
import { recordStepTiming } from "./lib/step-timing.ts";

/** Opt-in per-step timing, off by default (lib/step-timing.ts). */
const stepTimingFile = process.env.JOURNEY_STEP_TIMING ?? "";

export type { Herdr, Earful };
export { waitMs };
export type { Release, Script, ScriptModel, Transcript } from "./lib/earful.ts";

/**
 * What each Playwright project (one per module with journeys) passes to the fixtures in its metadata. Not where the
 * reporter writes: a blob report keeps the metadata of the shard that ran it, so the reporter takes its folders from
 * the run it reports in (`storyboardsDir()/<project>/`, with its pictures in `pictures/`).
 */
export interface JourneyProject {
  /** The mods installed in the sandbox before it starts. */
  mods: Mod[];
}

export interface StepOptions {
  /** A second line under the title. */
  sub?: string;
  /** The name of the choice that led to this step, shown on the edge into it. */
  branch?: string;
  /** Animated pictures only: how long the step's screenshot shows, in ms (default 1000, at least 20). */
  hold?: number;
  /** Animated pictures only: a mouse pointer drawn there in the step's screenshot (`Herdr.shotPoint`). */
  pointer?: [number, number];
}

type StepBody = () => unknown | Promise<unknown>;
type StepFn = {
  (id: string, title: string, body: StepBody): Promise<void>;
  (id: string, title: string, options: StepOptions, body: StepBody): Promise<void>;
};
export type Journey = Record<StepKind, StepFn> & {
  /**
   * Journeys with an animated picture only (the reporter refuses it elsewhere, after the run): takes a screenshot
   * inside a step, shown before the step's own (after each typed character, say), with its own caption (default the
   * step's title), time in ms (default 1000) and drawn pointer.
   */
  frame(options?: FrameRecord): Promise<void>;
};


/**
 * Per-journey settings, set with `test.use({ journeyOptions: {...} })` in a journey file.
 * - `floating`: blocks to float over nodes of the journey layout (a mod with `"place": "none"`).
 * - `earful`: put Earful's test-mode build on the window's PATH, with the sandbox's own XDG folders; the path
 *   then starts it with its script through the `earful` fixture. `"installable"`: the same XDG folders but no
 *   Earful on PATH, for setup journeys that install it (`earful.serveRelease`). Either way a service the window
 *   starts reads the path's script (`EARFUL_TEST_SCRIPT`, see `earful.script`).
 * - `installedEarful`: with `earful: "installable"`, an Earful already in Earful's data folder when the window
 *   starts, as setup installs it, that reports this version (`placeInstalledEarful`; the path fills in its script
 *   with `earful.scriptInstalled`).
 * - `mergeKeys`: add each mod's keys.json to the sandbox's keys (default true; setup journeys turn it off).
 * - `shared`: values the mods share from the start (herdr-voice: that its setup has ended).
 * - `appearance`: "dark" runs the path in herdr-app's dark theme (default light).
 * - `pictures`: files this journey writes into its module, committed and checked by `journey-check` (`Picture`).
 * - `zoom`: herdr-app's own zoom (steps of 0.1), for a picture that shows a small part large. The window stays
 *   1400 x 900 pixels, so it holds less.
 * - `scale`: the display's scale instead, when the path clicks a float: its `bounds` stay exact under it
 *   (`Herdr.windowPoint`), not under `zoom`; but the window's bottom row is cut (`StartOptions.scale`).
 */
export interface JourneyOptions {
  floating?: StartOptions["floating"];
  shared?: StartOptions["shared"];
  appearance?: StartOptions["appearance"];
  earful?: boolean | "installable";
  installedEarful?: string;
  mergeKeys?: boolean;
  pictures?: Picture[];
  zoom?: number;
  scale?: number;
}

/** A part of the 1100 px wide screenshot, in its pixels. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * A picture a journey writes into its module (the README demo, the gallery card), committed so docs can show it
 * and checked like code: `journey-run` rewrites it when a run makes one that differs beyond the screenshot
 * tolerance, and `journey-check` fails while the committed one differs. `gif` and `apng` need a journey of one
 * path, and only such a journey may take frames (`journey.frame()`), set `hold` or draw a `pointer`.
 */
export interface Picture {
  /** Where it goes, relative to the module's folder: `docs/demo.gif`, `preview.png`. */
  file: string;
  /**
   * - `gif`: every step's frames and screenshot, each with its time and its title below it (the README demo), or
   *   with a `header` instead;
   * - `apng`: the same as an animated PNG without titles, whose first frame is what a viewer that does not animate
   *   shows;
   * - `still`: the screenshot of `step` alone;
   * - `board`: a still made of parts of several steps' screenshots, joined by hand-drawn arrows (`board`).
   */
  kind: "gif" | "apng" | "still" | "board";
  /** The part of the screenshot to keep (default all of it). */
  crop?: Rect;
  /**
   * A picture this large with `centre` (screenshot pixels) in its middle: the crop shows where it reaches, the colour
   * of its top left pixel (the background) fills the rest. For a part at an edge of the window, which no crop can
   * centre.
   */
  canvas?: { width: number; height: number; centre: Rect };
  /** Its width in pixels, scaled to it (default 800 for a GIF, else the canvas's or the crop's). */
  width?: number;
  /** `still`: the step whose screenshot it is, from whichever path takes it. */
  step?: string;
  /**
   * `apng`, `gif`: the step whose first frame comes first, the steps before it moved to the end. The loop is the
   * same, but a viewer that does not animate shows that frame.
   */
  start?: string;
  /** `still`: a red ring, as if drawn by hand, around this part of the screenshot. */
  ring?: Rect;
  /**
   * Lines of text in a band at the top of the canvas (a social post's picture); a GIF with one has no captions. On a
   * board, drawn where its lines say, without a band.
   */
  header?: Header;
  /** `board`: its canvas, panels and arrows. */
  board?: Board;
}

/**
 * A picture of several steps' screenshots, on a canvas of its own, in its own pixels (the gallery card's states,
 * left to right). Its background is the colour of the first panel's top left pixel. It is scaled to the picture's
 * `width`.
 */
export interface Board {
  width: number;
  height: number;
  /** Each a step's screenshot, cropped to `crop` (screenshot pixels), its top left at `at`. */
  panels: { step: string; crop: Rect; at: [number, number] }[];
  /**
   * Each drawn as if by hand with the ring's red pen, from `from` to `to`, bowed up a little, with an open head; its
   * `label` is centred above its middle in the dev shell's pinned handwriting font, `size` pixels high.
   */
  arrows: { from: [number, number]; to: [number, number]; label: string; size: number }[];
}

/**
 * A band of text at the top of a picture's canvas, in the canvas's pixels and its background: the band takes the top
 * `height` pixels, and the canvas's `centre` is centred in the rest. Its lines are in the dev shell's pinned
 * monospace font, which herdr's terminal uses.
 */
export interface Header {
  height: number;
  /** Where every line starts, from the left. */
  x: number;
  lines: { text: string; size: number; colour: string; bold?: boolean; y: number }[];
}

export const annotationType = "journey-step";
/** The attachment with a path's protocol traffic from the mod's connections (lib/coverage.ts `Traffic`). */
export const trafficAttachment = "earful-traffic";
export const shotPrefix = "journey-shot:";
/** What the reporter needs to know of a journey to make its pictures. */
export interface JourneyPictures {
  pictures: Picture[];
  /** The journey's `zoom` or `scale`: a drawn pointer is as much larger. */
  zoom: number;
}

/** The annotation that lists a journey's pictures; its description is the JSON of its `JourneyPictures`. */
export const picturesAnnotation = "journey-pictures";
const idPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** A note's identity across re-posts (journey-toast gives a held note a new overlay id). */
const noteKey = (n: { title: string; body: string }) => `${n.title}\n${n.body}`;

/**
 * The step running now in this worker: matchers add what they asserted, the notes they found shown, and the mods
 * whose shown words they checked (released after the step's screenshot, see `toShowInMod`).
 */
let current: { record: StepRecord; notes: Set<string>; mods: Set<string> } | null = null;

/** A GIF frame's time: browsers show a delay under 20 ms as 100 ms. */
export function checkHold(hold: number | undefined, what: string): void {
  if (hold !== undefined && !(Number.isInteger(hold) && hold >= 20)) throw new Error(`${what}: hold ${hold}: give whole milliseconds, at least 20`);
}

function recordCheck(text: string): void {
  current?.record.checks.push(text);
}

function makeJourney(herdr: Herdr, testInfo: TestInfo): Journey {
  let count = 0;
  const step = (kind: StepKind): StepFn =>
    (async (id: string, title: string, a: StepOptions | StepBody, b?: StepBody) => {
      const options = typeof a === "function" ? {} : a;
      const body = typeof a === "function" ? a : b!;
      if (!idPattern.test(id)) throw new Error(`step id "${id}": use lower case letters, digits and single dashes`);
      const record: StepRecord = { id, kind, title, checks: [] };
      if (options.sub !== undefined) record.sub = options.sub;
      if (options.branch !== undefined) record.branch = options.branch;
      checkHold(options.hold, `step "${id}"`);
      if (options.hold !== undefined) record.hold = options.hold;
      if (options.pointer !== undefined) record.pointer = options.pointer;
      count++;
      await base.step(title, async () => {
        const notes = new Set<string>();
        const mods = new Set<string>();
        current = { record, notes, mods };
        const t0 = Date.now(); // timing: the opt-in step timing's measurement, never asserted
        try {
          await body();
        } finally {
          current = null;
        }
        const t1 = Date.now(); // timing: the opt-in step timing's measurement, never asserted
        settleTally.reset();
        if ((kind === "outcome" || kind === "check") && record.checks.length === 0) {
          throw new Error(`${kind} step "${id}" asserts nothing; use expect(herdr) to check what the person sees`);
        }
        // herdr closes a note after 5 s, so whether one is still in a screenshot would depend on timing. In journeys
        // notes are held open (journey-toast) until the step that asserts them with toShowNote ends, so every
        // screenshot shows the notes posted and not yet asserted, whatever the timing.
        const file = testInfo.outputPath(`${String(count).padStart(2, "0")}-${id}.png`);
        await herdr.shot(file).catch(async (e: Error) => {
          // The last frame, for the report: it shows what kept changing (or what hung).
          await testInfo.attach(`unsettled-${id}`, { path: file, contentType: "image/png" }).catch(() => {});
          throw e;
        });
        await testInfo.attach(`${shotPrefix}${id}`, { path: file, contentType: "image/png" });
        const t2 = Date.now(); // timing: the opt-in step timing's measurement, never asserted
        await herdr.releaseNotes((n) => notes.has(noteKey(n)));
        for (const mod of mods) await herdr.do(`${mod}.journey-release`);
        if (stepTimingFile) {
          const { captures, captureMs, pauses, pauseMs } = settleTally;
          // timing: the opt-in step timing's measurement, never asserted
          const releaseMs = Date.now() - t2;
          // titlePath starts with the journey file, so the line names one path across journeys and projects.
          const path = [testInfo.project.name, ...testInfo.titlePath].join(" › ");
          recordStepTiming(process.env, { path, step: id, kind, bodyMs: t1 - t0, shotMs: t2 - t1, captures, captureMs, pauses, pauseMs, releaseMs });
        }
      });
      testInfo.annotations.push({ type: annotationType, description: JSON.stringify(record) });
    }) as StepFn;
  const frame = async (options: FrameRecord = {}) => {
    if (!current) throw new Error("journey.frame() takes a frame inside a step; call it in a step's body");
    const record = current.record;
    checkHold(options.hold, `a frame of step "${record.id}"`);
    const frames = (record.frames ??= []);
    frames.push({ ...options });
    const key = `${record.id}.${frames.length}`;
    const file = testInfo.outputPath(`${String(count).padStart(2, "0")}-${key}.png`);
    await herdr.shot(file);
    await testInfo.attach(`${shotPrefix}${key}`, { path: file, contentType: "image/png" });
  };
  return { you: step("you"), service: step("service"), check: step("check"), outcome: step("outcome"), note: step("note"), frame };
}

export const test = base.extend<{ journeyOptions: JourneyOptions; herdr: Herdr; journey: Journey; earful: Earful }>({
  journeyOptions: [{}, { option: true }],
  herdr: async ({ journeyOptions }, use, testInfo) => {
    const project = testInfo.project.metadata as JourneyProject;
    const herdr = await Herdr.start(project.mods, process.env, {
      floating: journeyOptions.floating,
      path: journeyOptions.earful === true ? earfulBinDir() : undefined,
      isolate: Boolean(journeyOptions.earful),
      env: journeyOptions.earful ? { EARFUL_TEST_SCRIPT: scriptPath("{root}") } : {},
      mergeKeys: journeyOptions.mergeKeys,
      shared: journeyOptions.shared,
      appearance: journeyOptions.appearance,
      zoom: journeyOptions.zoom,
      scale: journeyOptions.scale,
      prepare: journeyOptions.installedEarful ? (h) => placeInstalledEarful(h, journeyOptions.installedEarful!) : undefined,
    });
    try {
      await use(herdr);
    } finally {
      // A failed path, whatever failed (a matcher, a wait, a hung command, the test's timeout), prints the window's
      // and Weston's logs, so a CI failure can be read from the CI log alone, and attaches them with the window as
      // it was at the end.
      if (testInfo.status !== testInfo.expectedStatus) {
        const why = herdr.diagnostics();
        console.error(why);
        await testInfo.attach("herdr-diagnostics", { body: why, contentType: "text/plain" });
        const last = testInfo.outputPath("last-frame.png");
        const shot = await herdr.sandbox(["shot", last], waitMs).then(() => true, () => false);
        if (shot) await testInfo.attach("last-frame", { path: last, contentType: "image/png" });
      }
      await herdr.stop();
    }
  },
  journey: async ({ herdr, journeyOptions }, use, testInfo) => {
    if (journeyOptions.pictures) {
      const description = JSON.stringify({ pictures: journeyOptions.pictures, zoom: journeyOptions.zoom ?? journeyOptions.scale ?? 1 } satisfies JourneyPictures);
      testInfo.annotations.push({ type: picturesAnnotation, description });
    }
    await use(makeJourney(herdr, testInfo));
  },
  // Earful in test mode (ADR 0021): the path starts it with its script (`earful.start(...)`); stopped at the end.
  // Then the mod's own protocol traffic from Earful's log is attached for the smoke set's coverage check
  // (storyboards-as-artifacts design 3); a `@smoke` path without it fails.
  earful: async ({ herdr }, use, testInfo) => {
    const earful = new Earful(herdr);
    try {
      await use(earful);
    } finally {
      if (testInfo.status !== testInfo.expectedStatus) {
        console.error(earful.diagnostics());
        await testInfo.attach("earful-diagnostics", { body: earful.diagnostics(), contentType: "text/plain" });
      }
      await earful.stop();
    }
    const project = testInfo.project.metadata as JourneyProject;
    const client = project.mods.map((m) => (existsSync(join(m.dir, "lib/earful.js")) ? clientName(m.dir) : null)).find(Boolean);
    if (!client) return;
    const traffic = modTraffic(earful.protocolLog(), client);
    await testInfo.attach(trafficAttachment, { body: JSON.stringify(traffic), contentType: "application/json" });
    if (testInfo.tags.includes(smokeTag) && !traffic?.methods.length) {
      throw new Error(`a @smoke path must reach Earful from the mod: ${traffic ? "the mod made no call" : "Earful wrote no protocol log"} (${earful.protocolLogFile})`);
    }
  },
});

async function poll<T>(read: () => Promise<T> | T, done: (v: T) => boolean, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await read();
    if (done(v) || Date.now() > deadline) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

export const expect = baseExpect.extend({
  /**
   * A notification whose visible text contains `text` is open (waits for it, up to `timeout` ms). The stock toast
   * shows only the first line of the title and of the body, cut with "…" when wider than the toast, so only those
   * first lines count; check long text in the screenshot. The note must also be open: one journey-toast overlay per
   * recorded note, so a record whose toast is gone does not count.
   */
  async toShowNote(herdr: Herdr, text: string, options: { timeout?: number } = {}) {
    const firstLine = (s: string) => s.split("\n", 1)[0];
    const matches = (n: { title: string; body: string }) => firstLine(n.title).includes(text) || firstLine(n.body).includes(text);
    const seen = new Set<string>();
    const read = async () => {
      const notes = herdr.notes();
      const open = (await herdr.status()).overlays.filter((o) => o === "journey-toast").length;
      for (const n of notes) seen.add(JSON.stringify(n.body ? `${n.title}: ${n.body}` : n.title));
      return { notes, consistent: open === notes.length };
    };
    const shown = (r: { notes: { title: string; body: string }[]; consistent: boolean }) => r.consistent && r.notes.some(matches);
    const r = await poll(read, (x) => shown(x) !== this.isNot, options.timeout ?? waitMs);
    const pass = shown(r);
    if (pass !== this.isNot) {
      recordCheck(`${this.isNot ? "no" : "shows"} note "${text}"`);
      if (pass) for (const n of r.notes.filter(matches)) current?.notes.add(noteKey(n));
    }
    const list = [...seen].join(", ") || "none";
    return {
      pass,
      name: "toShowNote",
      expected: text,
      actual: list,
      message: () => `${this.isNot ? "expected no" : "expected a"} note showing "${text}"; notes seen: ${list}${r.consistent ? "" : " (some no longer open)"}`,
    };
  },

  /**
   * A mod shows a word or text (waits for it, up to `timeout` ms). Mods record what they show in journeys, as
   * shared `journey.shown.<mod>` = `{shown: string[]}` (herdr-voice: its state, text, action and badge). A mod's
   * timed forms (a check mark, a note) are held while it is in a journey, so screenshots do not depend on
   * timing; the step that asserts one releases it after its screenshot by sending `<mod>.journey-release`.
   * `keep: true` leaves it held, for a path whose next steps use it (clicking a note's action). Words match
   * exactly (`"mic"` is not `"nomic"`). A mod may record parts under `<mod>/<part>` (`herdr-voice/popup`).
   */
  async toShowInMod(herdr: Herdr, mod: string, text: string, options: { timeout?: number; keep?: boolean } = {}) {
    const read = () => ((herdr.shared(`journey.shown.${mod}`) as { shown?: string[] } | undefined)?.shown ?? []);
    const has = (shown: string[]) => shown.includes(text);
    const shown = await poll(read, (s) => has(s) !== this.isNot, options.timeout ?? waitMs);
    const pass = has(shown);
    if (pass !== this.isNot) {
      recordCheck(`${mod} ${this.isNot ? "does not show" : "shows"} "${text}"`);
      if (!options.keep) current?.mods.add(mod.split("/")[0]);
    }
    return {
      pass,
      name: "toShowInMod",
      expected: text,
      actual: shown,
      message: () => `expected ${mod} ${this.isNot ? "not " : ""}to show "${text}"; it shows: ${shown.join(", ") || "nothing"}`,
    };
  },

  /** No notification is open (herdr-app's own, drawn by journey-toast). */
  async toShowNoNotes(herdr: Herdr) {
    const notes = herdr.notes();
    const pass = notes.length === 0;
    if (pass !== this.isNot) recordCheck(this.isNot ? "a notification is open" : "no notification");
    const list = notes.map((n) => (n.body ? `${n.title}: ${n.body}` : n.title)).join(", ");
    return {
      pass,
      name: "toShowNoNotes",
      expected: [],
      actual: notes,
      message: () => (this.isNot ? "expected a notification" : `expected no notification; open: ${list}`),
    };
  },

  /**
   * A floating block with this id is in the shown layout (herdr-app status), e.g. a mic a mod placed. `hidden:
   * true` asks that it draws nothing (zero size, as herdr-voice's key-only copy), `hidden: false` that it draws.
   */
  async toShowFloat(herdr: Herdr, id: string, options: { timeout?: number; hidden?: boolean } = {}) {
    type Floats = Record<string, { bounds?: number[] }>;
    const matches = (f: Floats) => {
      const b = f[id]?.bounds;
      if (!f[id]) return false;
      if (options.hidden === undefined) return true;
      const empty = !b || (b[2] === 0 && b[3] === 0);
      return options.hidden ? empty : !empty;
    };
    const floats = await poll(async () => ((await herdr.status()).floats as Floats | undefined) ?? {}, (f) => matches(f) !== this.isNot, options.timeout ?? waitMs);
    const ids = Object.keys(floats);
    const pass = matches(floats);
    const how = options.hidden === undefined ? "" : options.hidden ? ", drawing nothing" : ", drawn";
    if (pass !== this.isNot) recordCheck(`${this.isNot ? "no" : "shows"} floating block "${id}"${how}`);
    return {
      pass,
      name: "toShowFloat",
      expected: id,
      actual: ids,
      message: () => `expected ${this.isNot ? "no" : "a"} floating block "${id}"; floats: ${ids.join(", ") || "none"}`,
    };
  },

  /** herdr-app shows this layout (herdr-app status). */
  async toShowLayout(herdr: Herdr, name: string, options: { timeout?: number } = {}) {
    const status = await poll(() => herdr.status(), (s) => (s.layout === name) !== this.isNot, options.timeout ?? waitMs);
    const pass = status.layout === name;
    if (pass !== this.isNot) recordCheck(`${this.isNot ? "does not show" : "shows"} layout "${name}"`);
    return { pass, name: "toShowLayout", expected: name, actual: status.layout, message: () => `expected layout ${name}; it shows ${status.layout}` };
  },

  /** A terminal's visible text contains `text` (waits for it, up to `timeout` ms; `hc read`). */
  async toShowInTerminal(herdr: Herdr, terminal: string, text: string, options: { timeout?: number } = {}) {
    const read = () => herdr.terminalText(terminal).catch((e: Error) => `(cannot read ${terminal}: ${e.message})`);
    const screen = await poll(read, (s) => s.includes(text) !== this.isNot, options.timeout ?? waitMs);
    const pass = screen.includes(text);
    if (pass !== this.isNot) recordCheck(`the terminal ${this.isNot ? "does not show" : "shows"} "${text}"`);
    return {
      pass,
      name: "toShowInTerminal",
      expected: text,
      actual: screen,
      message: () => `expected the terminal ${this.isNot ? "not " : ""}to show "${text}"; it shows:\n${screen}`,
    };
  },

  /** herdr-app status reports no error from a file or mod. */
  async toReportNoErrors(herdr: Herdr) {
    const { errors } = await herdr.status();
    const pass = errors.length === 0;
    if (pass !== this.isNot) recordCheck(this.isNot ? "herdr-app reports an error" : "herdr-app reports no error");
    return {
      pass,
      name: "toReportNoErrors",
      expected: [],
      actual: errors,
      message: () => (this.isNot ? "expected herdr-app to report an error" : `herdr-app reports:\n${errors.join("\n")}`),
    };
  },

  /** herdr-app status lists this overlay (a mod opened as a dialog, popup or window). */
  async toShowOverlay(herdr: Herdr, name: string, options: { timeout?: number } = {}) {
    const status = await poll(() => herdr.status(), (s) => s.overlays.includes(name) !== this.isNot, options.timeout ?? waitMs);
    const pass = status.overlays.includes(name);
    if (pass !== this.isNot) recordCheck(`${this.isNot ? "no" : "shows"} overlay "${name}"`);
    return {
      pass,
      name: "toShowOverlay",
      expected: name,
      actual: status.overlays,
      message: () => `${this.isNot ? "expected no" : "expected an"} overlay "${name}"; overlays: ${status.overlays.join(", ") || "none"}`,
    };
  },
});
