// The journey reporter (design 2g): collects each passing test's steps and screenshots, merges each journey's tests
// into its graph and writes the module's docs/journeys/ (lib/output.ts). It writes only when every journey passed and
// run.ts asked for it (JOURNEY_WRITE=1), so a filtered or failing run never leaves half a storyboard.
import { basename, join, relative } from "node:path";
import type { FullResult, Reporter, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import { repoRoot } from "../lib/repo.ts";
import type { DemoOptions, JourneyProject } from "./journey.ts";
import { annotationType, demoAnnotation, shotPrefix } from "./journey.ts";
import { mergeGraph, slug } from "./lib/graph.ts";
import { failuresDir } from "./lib/projects.ts";
import type { Graph, PathRecord, StepRecord } from "./lib/graph.ts";
import { demoWidth, explainDifference, realTools, sharedStepDifferences, writeJourneys } from "./lib/output.ts";
import type { Demo } from "./lib/output.ts";

interface Collected {
  title: string;
  paths: PathRecord[];
  /** Per path name: step id (or `<step>.<n>`, a frame inside it) → screenshot file. */
  shots: Map<string, Map<string, string>>;
  /** Set when the journey is the module's demo (`journeyOptions.demo`). */
  demo?: DemoOptions;
}

/** The journey's name: its file name without `.journey.ts`. */
export function journeyName(file: string): string {
  return basename(file).replace(/\.journey\.ts$/, "");
}

/** The journey's title: the outermost `test.describe` around the test, else its name. */
function journeyTitle(test: TestCase): string {
  let s: Suite | undefined = test.parent;
  let title = "";
  while (s && s.type === "describe") {
    title = s.title;
    s = s.parent;
  }
  return title || journeyName(test.location.file);
}

/**
 * The module's demo journey and its frames, or null: at most one journey is the demo, and only it may take frames
 * inside steps or set `hold`.
 */
export function moduleDemo(journeys: [string, Pick<Collected, "paths" | "demo">][]): NonNullable<Demo["journey"]> | null {
  const demos = journeys.filter(([, j]) => j.demo).map(([name]) => name);
  if (demos.length > 1) throw new Error(`a module has one demo journey; ${demos.join(" and ")} both are`);
  for (const [name, j] of journeys) {
    if (!j.demo && j.paths.some((path) => path.steps.some((s) => s.frames || s.hold !== undefined))) {
      throw new Error(`journey ${name}: journey.frame() and hold are for the demo journey (journeyOptions.demo) only`);
    }
  }
  const demo = journeys.find(([, j]) => j.demo);
  return demo ? demoFrames(demo[0], demo[1]) : null;
}

/** The demo GIF's frames: each step's frames, then its screenshot, captioned with its title alone. */
export function demoFrames(name: string, j: Pick<Collected, "paths" | "demo">): NonNullable<Demo["journey"]> {
  if (j.paths.length !== 1) throw new Error(`the demo journey has ${j.paths.length} paths; give it one`);
  const frames = j.paths[0].steps.flatMap((s) => [
    ...(s.frames ?? []).map((f, i) => ({ shot: `${s.id}.${i + 1}`, caption: f.caption ?? s.title, hold: f.hold })),
    { shot: s.id, caption: s.title, hold: s.hold },
  ]);
  return { name, look: { width: demoWidth, ...(j.demo?.crop ? { crop: j.demo.crop } : {}) }, frames };
}

export default class JourneyReporter implements Reporter {
  private readonly projects = new Map<string, { docs: string; demo: string; journeys: Map<string, Collected> }>();
  private failed: string[] = [];

  onTestEnd(test: TestCase, result: TestResult): void {
    if (result.status !== "passed") {
      this.failed.push(test.titlePath().filter(Boolean).join(" › "));
      return;
    }
    const project = test.parent.project();
    if (!project) return;
    const meta = project.metadata as JourneyProject;
    const entry = this.projects.get(project.name) ?? { docs: meta.docs, demo: meta.demo, journeys: new Map<string, Collected>() };
    this.projects.set(project.name, entry);
    const name = journeyName(test.location.file);
    const j: Collected = entry.journeys.get(name) ?? { title: journeyTitle(test), paths: [], shots: new Map() };
    entry.journeys.set(name, j);
    const annotations = (result as TestResult & { annotations?: TestCase["annotations"] }).annotations ?? test.annotations;
    const steps = annotations.filter((a) => a.type === annotationType).map((a) => JSON.parse(a.description!) as StepRecord);
    const demo = annotations.find((a) => a.type === demoAnnotation);
    if (demo) j.demo = JSON.parse(demo.description!) as DemoOptions;
    j.paths.push({ name: test.title, steps });
    j.shots.set(test.title, new Map(
      result.attachments.filter((a) => a.name.startsWith(shotPrefix) && a.path).map((a) => [a.name.slice(shotPrefix.length), a.path!]),
    ));
  }

  async onEnd(result: FullResult): Promise<{ status?: FullResult["status"] } | undefined> {
    if (this.failed.length || result.status !== "passed") {
      console.log(`\njourneys: ${this.failed.length || "some"} failed; storyboards not written`);
      return undefined;
    }
    if (process.env.JOURNEY_WRITE !== "1") {
      console.log("\njourneys: passed; storyboards are written only by `just journey-run`");
      return undefined;
    }
    const problems: string[] = [];
    for (const [projectName, p] of [...this.projects].sort()) {
      const graphs: Graph[] = [];
      const shots = new Map<string, Map<string, string>>();
      for (const [name, j] of [...p.journeys].sort()) {
        try {
          const g = mergeGraph(name, j.title, j.paths);
          graphs.push(g);
          // Each step's screenshot comes from the first path (by name) that takes it.
          const byStep = new Map<string, string>();
          for (const path of g.paths) {
            for (const [id, file] of j.shots.get(path.name) ?? []) if (!byStep.has(id)) byStep.set(id, file);
          }
          shots.set(name, byStep);
          for (const d of sharedStepDifferences(g, j.shots)) {
            const dir = join(failuresDir(), name);
            const why = explainDifference(d.first, d.shot, dir, `${d.step}-${slug(d.firstPath)}-vs-${slug(d.path)}`);
            problems.push(`journey ${name}: ${d.message}: ${why}`);
          }
        } catch (e) {
          problems.push(`journey ${name}: ${(e as Error).message}`);
        }
      }
      let demo: Demo["journey"] = null;
      try {
        demo = moduleDemo([...p.journeys]);
      } catch (e) {
        problems.push((e as Error).message);
      }
      if (problems.length) continue;
      const changed = writeJourneys(p.docs, `${projectName} journeys`, graphs, shots, realTools, { out: p.demo, journey: demo });
      const shown = relative(repoRoot, p.docs);
      console.log(changed.length ? `journeys: ${shown}: ${changed.length} files changed\n${changed.map((f) => `  ${f}`).join("\n")}` : `journeys: ${shown}: up to date`);
    }
    if (problems.length) {
      console.error(problems.join("\n"));
      return { status: "failed" };
    }
    return undefined;
  }

  printsToStdio(): boolean {
    return false;
  }
}
