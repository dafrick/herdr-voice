// The opt-in per-step timing (`JOURNEY_STEP_TIMING=<file>`, journey.ts): one JSON line per step that passed, with the
// time its body, its screenshot (settle's captures and pauses) and the release of held notes took. A measurement for
// speeding the journeys up; nothing asserts on it. A step that fails writes no line.
import { appendFileSync } from "node:fs";

/** One step's line. `path` is unique across journeys: the project, the journey file and the test's titles. */
export interface StepTiming {
  path: string;
  step: string;
  kind: string;
  bodyMs: number;
  shotMs: number;
  captures: number;
  captureMs: number;
  pauses: number;
  pauseMs: number;
  releaseMs: number;
}

/** Appends `timing` to `file` as one JSON line; with no file (the variable unset), does nothing. */
export function recordStepTiming(file: string, timing: StepTiming): void {
  if (!file) return;
  appendFileSync(file, `${JSON.stringify(timing)}\n`);
}
