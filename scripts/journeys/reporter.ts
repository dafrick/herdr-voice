// The journey reporter (design 2g): collects each passing test's steps and screenshots, merges each journey's tests
// into its graph and writes the project's storyboards to .dev/journeys/storyboards/<project>/ (lib/output.ts), with
// a top index.html (ADR 0021, storyboards-as-artifacts design 1). A journey with a failed path gets no storyboard;
// its failure screenshots are in .dev/journeys/failures/. run.ts names the commit and each journey's number of paths
// in the plan file `JOURNEY_PLAN`, so a run of some paths says "k of n paths".
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import type { FullResult, Reporter, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import { repoRoot } from "../lib/repo.ts";
import type { DemoOptions } from "./journey.ts";
import { annotationType, demoAnnotation, shotPrefix, trafficAttachment } from "./journey.ts";
import { mergeGraph, slug } from "./lib/graph.ts";
import { failuresDir, storyboardsDir } from "./lib/projects.ts";
import type { Graph, PathRecord, StepRecord } from "./lib/graph.ts";
import { demoWidth, explainDifference, realTools, sharedStepDifferences, writeJourneys } from "./lib/output.ts";
import type { Demo } from "./lib/output.ts";
import { readPlan, reporterProblemsFile, resultsFile } from "./lib/plan.ts";
import type { PathResult } from "./lib/plan.ts";
import { renderTopIndex } from "./lib/storyboard.ts";
import type { RunInfo } from "./lib/storyboard.ts";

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
  private readonly projects = new Map<string, { out: string; demo: string; journeys: Map<string, Collected> }>();
  private failed: string[] = [];
  private readonly results: PathResult[] = [];
  /** `<project>/<journey>` of every journey with a failed path. */
  private readonly failedJourneys = new Set<string>();

  onTestEnd(test: TestCase, result: TestResult): void {
    const project = test.parent.project();
    if (project) {
      const body = result.attachments.find((a) => a.name === trafficAttachment)?.body;
      this.results.push({
        id: [project.name, relative(repoRoot, test.location.file), ...test.titlePath().slice(3)].join(" › "),
        status: result.status === "passed" ? "passed" : "failed",
        tags: test.tags,
        traffic: body ? (JSON.parse(body.toString("utf8")) as PathResult["traffic"]) : null,
        ms: result.duration,
      });
    }
    if (result.status !== "passed") {
      this.failed.push(test.titlePath().filter(Boolean).join(" › "));
      if (project) this.failedJourneys.add(`${project.name}/${journeyName(test.location.file)}`);
      return;
    }
    if (!project) return;
    // The folders of this run, not the project's metadata: a merged blob report keeps the metadata of its shard.
    const out = join(storyboardsDir(), project.name);
    const entry = this.projects.get(project.name) ?? { out, demo: join(out, "demo.gif"), journeys: new Map<string, Collected>() };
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
    const plan = readPlan();
    const problems: string[] = [];
    const written: { name: string; journeys: number }[] = [];
    for (const [projectName, p] of [...this.projects].sort()) {
      const graphs: Graph[] = [];
      const shots = new Map<string, Map<string, string>>();
      const passed = [...p.journeys].filter(([name]) => !this.failedJourneys.has(`${projectName}/${name}`)).sort();
      for (const [name, j] of passed) {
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
        demo = moduleDemo(passed);
      } catch (e) {
        problems.push((e as Error).message);
      }
      if (problems.length || graphs.length === 0) continue;
      const run: RunInfo = { commit: plan.commit, totals: new Map(Object.entries(plan.totals[projectName] ?? {})) };
      await writeJourneys(p.out, `${projectName} journeys`, graphs, shots, realTools, { out: p.demo, journey: demo }, run);
      written.push({ name: projectName, journeys: graphs.length });
    }
    const top = storyboardsDir();
    mkdirSync(top, { recursive: true });
    writeFileSync(resultsFile(), `${JSON.stringify(this.results, null, 2)}\n`);
    writeFileSync(reporterProblemsFile(), problems.map((p) => `${p}\n`).join(""));
    writeFileSync(join(top, "index.html"), renderTopIndex(written, { commit: plan.commit }, this.failed));
    console.log(`\njourneys: storyboards in ${relative(repoRoot, join(top, "index.html"))}`);
    if (this.failed.length || result.status !== "passed") {
      console.log(`journeys: ${this.failed.length || "some"} failed; their journeys have no storyboard`);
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
