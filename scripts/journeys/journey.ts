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

/** The step running now in this worker; matchers add what they asserted to it. */
let current: StepRecord | null = null;

function recordCheck(text: string): void {
  current?.checks.push(text);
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
        current = record;
        try {
          await body();
        } finally {
          current = null;
        }
        if ((kind === "outcome" || kind === "check") && record.checks.length === 0) {
          throw new Error(`${kind} step "${id}" asserts nothing; use expect(herdr) to check what the person sees`);
        }
        const file = testInfo.outputPath(`${String(count).padStart(2, "0")}-${id}.png`);
        await herdr.shot(file);
        await testInfo.attach(`${shotPrefix}${id}`, { path: file, contentType: "image/png" });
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
  /** A notification with this title or body is shown (waits for it, up to `timeout` ms). */
  async toShowNote(herdr: Herdr, text: string, options: { timeout?: number } = {}) {
    const shows = (notes: { title: string; body: string }[]) => notes.some((n) => n.title === text || n.body === text);
    // Every note seen while waiting, for the message: a note can come and go before the wait ends.
    const seen = new Set<string>();
    const notes = await poll(() => {
      const now = herdr.notes();
      for (const n of now) seen.add(JSON.stringify(n.body ? `${n.title}: ${n.body}` : n.title));
      return now;
    }, (n) => shows(n) !== this.isNot, options.timeout ?? 10_000);
    const pass = shows(notes);
    if (pass !== this.isNot) recordCheck(`${this.isNot ? "no" : "shows"} note "${text}"`);
    const shown = [...seen].join(", ") || "none";
    return {
      pass,
      name: "toShowNote",
      expected: text,
      actual: shown,
      message: () => `${this.isNot ? "expected no" : "expected a"} note "${text}"; notes seen: ${shown}`,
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
