// The journey reporter (design 2g): collects each passing test's steps and screenshots, merges each journey's tests
// into its graph and writes the project's storyboards to .dev/journeys/storyboards/<project>/ (lib/output.ts), with
// a top index.html (ADR 0021, storyboards-as-artifacts design 1). A journey with a failed path gets no storyboard;
// its failure screenshots are in .dev/journeys/failures/. run.ts names the commit and each journey's number of paths
// in the plan file `JOURNEY_PLAN`, so a run of some paths says "k of n paths".
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import type { FullResult, Reporter, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import { repoRoot } from "../lib/repo.ts";
import type { JourneyPictures, Picture } from "./journey.ts";
import { annotationType, picturesAnnotation, shotPrefix, trafficAttachment } from "./journey.ts";
import { mergeGraph, slug } from "./lib/graph.ts";
import { failuresDir, picturesDir, storyboardsDir } from "./lib/projects.ts";
import type { Graph, PathRecord, StepRecord } from "./lib/graph.ts";
import { demoWidth, explainDifference, realTools, sharedStepDifferences, writeJourneys } from "./lib/output.ts";
import type { PictureJob } from "./lib/output.ts";
import { readPlan, reporterProblemsFile, resultsFile } from "./lib/plan.ts";
import type { PathResult } from "./lib/plan.ts";
import { renderTopIndex } from "./lib/storyboard.ts";
import type { RunInfo } from "./lib/storyboard.ts";

interface Collected {
  title: string;
  paths: PathRecord[];
  /** Per path name: step id (or `<step>.<n>`, a frame inside it) → screenshot file. */
  shots: Map<string, Map<string, string>>;
  /** Set when the journey writes pictures (`journeyOptions.pictures`). */
  pictures?: JourneyPictures;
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
 * The module's pictures, each with its frames: no two write the same file, only a journey with an animated picture
 * (`gif`, `apng`) may take frames inside steps, set `hold` or draw a `pointer`, and a still's step must exist.
 */
export function modulePictures(journeys: [string, Pick<Collected, "paths" | "pictures">][]): PictureJob[] {
  const animated = (j: Pick<Collected, "pictures">) => j.pictures?.pictures.some((p) => p.kind === "gif" || p.kind === "apng") === true;
  const owner = new Map<string, string>();
  const jobs: PictureJob[] = [];
  for (const [name, j] of journeys) {
    const extras = j.paths.some((path) => path.steps.some((s) => s.frames || s.hold !== undefined || s.pointer));
    if (extras && !animated(j)) {
      throw new Error(`journey ${name}: journey.frame(), hold and pointer are for a journey with an animated picture (journeyOptions.pictures) only`);
    }
    for (const picture of j.pictures?.pictures ?? []) {
      const other = owner.get(picture.file);
      if (other) throw new Error(`two pictures write ${picture.file}: journeys ${other} and ${name}`);
      owner.set(picture.file, name);
      jobs.push(pictureJob(name, j, picture));
    }
  }
  return jobs;
}

/**
 * One picture's frames and look. An animation shows each step's frames, then its screenshot, captioned with its title
 * alone (a GIF shows the captions); a still is its step's screenshot; a board is its panels' screenshots, in order.
 */
export function pictureJob(name: string, j: Pick<Collected, "paths" | "pictures">, picture: Picture): PictureJob {
  const look = {
    width: picture.width ?? (picture.kind === "gif" ? demoWidth : (picture.board?.width ?? picture.canvas?.width ?? picture.crop?.width ?? 1100)),
    ...(picture.crop ? { crop: picture.crop } : {}),
    ...(picture.canvas ? { canvas: picture.canvas } : {}),
    ...(picture.ring ? { ring: picture.ring } : {}),
    ...(picture.header ? { header: picture.header } : {}),
    ...(picture.board ? { board: picture.board } : {}),
    scale: j.pictures?.zoom ?? 1,
  };
  const steps = j.paths.flatMap((p) => p.steps);
  if (picture.kind === "board") {
    if (!picture.board) throw new Error(`journey ${name}: picture ${picture.file} is a board without its board`);
    const frames = picture.board.panels.map((panel) => {
      const step = steps.find((s) => s.id === panel.step);
      if (!step) throw new Error(`journey ${name}: picture ${picture.file} has a panel of step "${panel.step}", which no path takes`);
      return { shot: step.id, caption: step.title };
    });
    return { journey: name, picture, look, frames };
  }
  if (picture.kind === "still") {
    const step = steps.find((s) => s.id === picture.step);
    if (!step) throw new Error(`journey ${name}: picture ${picture.file} is the screenshot of step "${picture.step ?? ""}", which no path takes`);
    return { journey: name, picture, look, frames: [{ shot: step.id, caption: step.title }] };
  }
  if (j.paths.length !== 1) throw new Error(`journey ${name} has ${j.paths.length} paths; an animated picture (${picture.file}) needs one`);
  const pointer = (p: [number, number] | undefined) => (p ? { pointer: p } : {});
  const frames = j.paths[0].steps.flatMap((s) => [
    ...(s.frames ?? []).map((f, i) => ({ shot: `${s.id}.${i + 1}`, caption: f.caption ?? s.title, hold: f.hold, ...pointer(f.pointer) })),
    { shot: s.id, caption: s.title, hold: s.hold, ...pointer(s.pointer) },
  ]);
  if (picture.start === undefined) return { journey: name, picture, look, frames };
  const first = frames.findIndex((f) => f.shot.split(".")[0] === picture.start);
  if (first < 0) throw new Error(`journey ${name}: picture ${picture.file} starts at step "${picture.start}", which its path does not take`);
  return { journey: name, picture, look, frames: [...frames.slice(first), ...frames.slice(0, first)] };
}

export default class JourneyReporter implements Reporter {
  private readonly projects = new Map<string, { out: string; journeys: Map<string, Collected> }>();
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
    const entry = this.projects.get(project.name) ?? { out, journeys: new Map<string, Collected>() };
    this.projects.set(project.name, entry);
    const name = journeyName(test.location.file);
    const j: Collected = entry.journeys.get(name) ?? { title: journeyTitle(test), paths: [], shots: new Map() };
    entry.journeys.set(name, j);
    const annotations = (result as TestResult & { annotations?: TestCase["annotations"] }).annotations ?? test.annotations;
    const steps = annotations.filter((a) => a.type === annotationType).map((a) => JSON.parse(a.description!) as StepRecord);
    const pictures = annotations.find((a) => a.type === picturesAnnotation);
    if (pictures) j.pictures = JSON.parse(pictures.description!) as JourneyPictures;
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
      let jobs: PictureJob[] = [];
      try {
        jobs = modulePictures(passed);
      } catch (e) {
        problems.push((e as Error).message);
      }
      if (problems.length || graphs.length === 0) continue;
      const run: RunInfo = { commit: plan.commit, totals: new Map(Object.entries(plan.totals[projectName] ?? {})) };
      await writeJourneys(p.out, `${projectName} journeys`, graphs, shots, realTools, { dir: picturesDir(p.out), jobs }, run);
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
