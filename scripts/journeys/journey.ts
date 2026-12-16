// What journey tests import (ADR 0018, design 2g): `test` with the `herdr` and `journey` fixtures, and `expect` with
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
import type { StepKind, StepRecord } from "./lib/graph.ts";
import { Herdr } from "./lib/herdr.ts";
import type { Mod } from "./lib/herdr.ts";

export type { Herdr };

/** What each Playwright project (one per module with journeys) passes to the fixtures in its metadata. */
export interface JourneyProject {
  /** Where the reporter writes the storyboards: the module's docs/journeys/. */
  docs: string;
  /** The mods installed in the sandbox before it starts. */
  mods: Mod[];
}

export interface StepOptions {
  /** A second line under the title. */
  sub?: string;
  /** The name of the choice that led to this step, shown on the edge into it. */
  branch?: string;
}

type StepBody = () => unknown | Promise<unknown>;
type StepFn = {
  (id: string, title: string, body: StepBody): Promise<void>;
  (id: string, title: string, options: StepOptions, body: StepBody): Promise<void>;
};
export type Journey = Record<StepKind, StepFn>;

export const annotationType = "journey-step";
export const shotPrefix = "journey-shot:";
const idPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** A note's identity across re-posts (journey-toast gives a held note a new overlay id). */
const noteKey = (n: { title: string; body: string }) => `${n.title}\n${n.body}`;

/** The step running now in this worker: matchers add what they asserted, and the notes they found shown. */
let current: { record: StepRecord; notes: Set<string> } | null = null;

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
      count++;
      await base.step(title, async () => {
        const notes = new Set<string>();
        current = { record, notes };
        try {
          await body();
        } finally {
          current = null;
        }
        if ((kind === "outcome" || kind === "check") && record.checks.length === 0) {
          throw new Error(`${kind} step "${id}" asserts nothing; use expect(herdr) to check what the person sees`);
        }
        // herdr closes a note after 5 s, so whether one is still in a screenshot would depend on timing. In journeys
        // notes are held open (journey-toast) until the step that asserts them with toShowNote ends, so every
        // screenshot shows the notes posted and not yet asserted, whatever the timing.
        const file = testInfo.outputPath(`${String(count).padStart(2, "0")}-${id}.png`);
        await herdr.shot(file);
        await testInfo.attach(`${shotPrefix}${id}`, { path: file, contentType: "image/png" });
        await herdr.releaseNotes((n) => notes.has(noteKey(n)));
      });
      testInfo.annotations.push({ type: annotationType, description: JSON.stringify(record) });
    }) as StepFn;
  return { you: step("you"), service: step("service"), check: step("check"), outcome: step("outcome"), note: step("note") };
}

export const test = base.extend<{ herdr: Herdr; journey: Journey }>({
  herdr: async ({}, use, testInfo) => {
    const project = testInfo.project.metadata as JourneyProject;
    // TODO(add-voice-dictation): start Earful built with `test-mode` and the journey's script here, once it exists
    // (ADR 0018); the placeholder mod needs no service.
    const herdr = await Herdr.start(project.mods);
    try {
      await use(herdr);
    } finally {
      // A failed path prints the window's and Weston's logs, so a CI failure can be read from the CI log alone.
      if (testInfo.status !== testInfo.expectedStatus) console.error(herdr.diagnostics());
      await herdr.stop();
    }
  },
  journey: async ({ herdr }, use, testInfo) => {
    await use(makeJourney(herdr, testInfo));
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
    const r = await poll(read, (x) => shown(x) !== this.isNot, options.timeout ?? 10_000);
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
    const status = await poll(() => herdr.status(), (s) => s.overlays.includes(name) !== this.isNot, options.timeout ?? 10_000);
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
