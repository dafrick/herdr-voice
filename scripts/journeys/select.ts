// Which journeys a change runs (ADR 0021, storyboards-as-artifacts design 2): one rule for `just check` and CI.
// `select` is a pure function of the changed files; `changedFiles` and `selectChanged` are the git wrapper.
//
// Each changed file falls into the first group that matches, and the selection is the union over the files:
//   1. never run:       real-audio journeys (`*.real.journey.ts`);
//   2. runs nothing:    `runsNothing` below, kept short: a wrong entry hides a broken journey until the nightly run;
//   3. that journey:    a journey file of a project, added or changed (a deleted one runs nothing), and the smoke
//                       set too when the file has or had a `@smoke` tag;
//   4. the smoke set:   any other Earful file, except its protocol and its test mode (group 5);
//   5. every journey:   everything else, including every file the groups above do not name.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { globMatches } from "../lib/repo.ts";
import { cleanGitEnv } from "../lib/tools.ts";

/** A changed file, with its content before the change and now (null when it was not, or is no longer, there). */
export interface Change {
  path: string;
  before: () => string | null;
  after: () => string | null;
}

/** What a run must include; each value names the file that selected it (or why everything runs). */
export interface Selection {
  all: string | null;
  smoke: string | null;
  /** Journey file → the file that selected it. */
  journeys: Map<string, string>;
}

export interface SelectContext {
  /** The journey projects: their folders of `*.journey.ts` files. */
  projects: { name: string; testDir: string }[];
  /** A file's content in the working tree, or null; used to find a module declared only for test mode. */
  read: (path: string) => string | null;
}

/** Group 1: never selected (the real-audio journeys of add-agent-exploratory-testing). */
export const neverRun = ["**/*.real.journey.ts"];

/** Group 2: files known not to affect journeys. */
export const runsNothing = [
  // Docs and plans. Root docs/ only, so a module's docs/demo.gif is not on the list.
  "**/*.md", "docs/**", "openspec/**", "LICENSE", "**/CODEOWNERS",
  // Other modules and tools the journeys do not use.
  "modules/clerical/**", "scripts/check/**", "scripts/adr.ts", "scripts/release*.ts", "scripts/notices*.ts",
  "scripts/protocol-needs*.ts", "scripts/model-cache.ts", "scripts/codeowners.ts",
  // Tests that are not journeys (a `*.test.ts` in a journeys folder is not on the list: see `isTestOutsideJourneys`).
  "modules/*/tests/unit/**", "modules/earful/tests/**", "modules/earful/crates/*/tests/**", "**/tests.rs",
  // Earful's supply chain and metadata.
  "modules/earful/supply-chain/**", "modules/earful/about.toml", "modules/earful/clerical.toml",
  "modules/earful/clippy.toml", "modules/earful/THIRD-PARTY-NOTICES",
  // Workflows the journeys do not run in.
  ".github/workflows/codeql.yml", ".github/workflows/scorecard.yml", ".github/workflows/model-test.yml",
  ".github/workflows/earful-release.yml", ".github/workflows/herdr-voice-release.yml", ".github/workflows/gallery.yml",
  // The herdr.dev/mods folder: a copy of a published release, which CI's gallery job checks (add-mod-gallery).
  "gallery/**",
];

/** Earful files that are its protocol or its test-mode build: they run every journey (group 5), not the smoke set. */
export const earfulRunsAll = [
  "modules/earful/schema/**", "modules/earful/crates/earful-proto/**", "modules/earful/justfile",
  "modules/earful/crates/earful/Cargo.toml",
];

const testModeMark = 'feature = "test-mode"';
/** The tag of the smoke set's paths (Playwright's `tag` option). */
export const smokeTag = "@smoke";

const matchesAny = (globs: string[], path: string) => globs.some((g) => globMatches(g, path));

/** Every `*.test.ts` outside `modules/*\/tests/journeys/`, where a test file could be part of a journey run. */
function isTestOutsideJourneys(path: string): boolean {
  return path.endsWith(".test.ts") && !globMatches("modules/*/tests/journeys/**", path);
}

/** What a mod ships (herdr loads it, the release zips it): never on the run-nothing list, whatever the file. */
export const shipped = ["modules/*/mod/**", "scripts/journeys/sample/mod/**"];

/** True when the file is in groups 1 or 2: no journey depends on it (also what the local stamp leaves out). */
export function ignoredBySelection(path: string): boolean {
  if (matchesAny(neverRun, path)) return true;
  if (matchesAny(shipped, path)) return false;
  return matchesAny(runsNothing, path) || isTestOutsideJourneys(path);
}

/** The journey file a path is, or null: `<testDir>/<name>.journey.ts` of a project. */
export function journeyFile(path: string, projects: SelectContext["projects"]): string | null {
  if (!path.endsWith(".journey.ts")) return null;
  return projects.some((p) => dirname(path) === p.testDir) ? path : null;
}

/**
 * The Rust module file's parent: the file that declares it (`mod <name>;`). For `src/a/b.rs` that is `src/a/mod.rs`
 * or `src/a.rs`; for `src/a/mod.rs` the same one level up, or the crate's `lib.rs` and `main.rs`.
 */
function parentModuleFiles(path: string): string[] {
  const dir = dirname(path);
  const up = basename(path) === "mod.rs" ? dirname(dir) : dir;
  return [join(up, "mod.rs"), `${up}.rs`, join(up, "lib.rs"), join(up, "main.rs")].filter((p) => p !== path);
}

/**
 * True when the Rust file is a module that only test-mode builds have: its parent declares it under the feature, or
 * its parent is itself such a module, at any depth up to the crate root.
 */
function declaredForTestMode(path: string, read: SelectContext["read"]): boolean {
  if (!path.endsWith(".rs") || ["lib.rs", "main.rs"].includes(basename(path))) return false;
  const name = basename(path) === "mod.rs" ? basename(dirname(path)) : basename(path, ".rs");
  // `#[cfg(...test-mode...)]` on the line or lines right before `[pub[(...)]] mod <name>;`.
  const declared = new RegExp(`#\\[cfg\\([^\\]]*${testModeMark}[^\\]]*\\)\\]\\s*(?:pub(?:\\([^)]*\\))?\\s+)?mod\\s+${name}\\s*;`);
  const parents = parentModuleFiles(path).filter((p) => read(p) !== null);
  return parents.some((p) => declared.test(read(p) ?? "")) || parents.some((p) => declaredForTestMode(p, read));
}

/** True when an Earful file is part of its protocol or its test mode, before or after the change. */
function earfulTestModeOrProtocol(c: Change, read: SelectContext["read"]): boolean {
  if (matchesAny(earfulRunsAll, c.path)) return true;
  if ([c.before(), c.after()].some((text) => text?.includes(testModeMark))) return true;
  return declaredForTestMode(c.path, read);
}

/** The journeys the changed files select (design 2). */
export function select(changes: Change[], ctx: SelectContext): Selection {
  const s: Selection = { all: null, smoke: null, journeys: new Map() };
  for (const c of [...changes].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    if (ignoredBySelection(c.path)) continue;
    const journey = journeyFile(c.path, ctx.projects);
    if (journey) {
      if (c.after() !== null && !s.journeys.has(journey)) s.journeys.set(journey, c.path);
      // A tag added or removed changes the smoke set, so its coverage check runs in the same change.
      if ([c.before(), c.after()].some((text) => text?.includes(smokeTag))) s.smoke ??= c.path;
      continue;
    }
    if (c.path.startsWith("modules/earful/") && !earfulTestModeOrProtocol(c, ctx.read)) {
      s.smoke ??= c.path;
      continue;
    }
    s.all ??= c.path;
  }
  // Every journey includes the rest.
  if (s.all) return { all: s.all, smoke: null, journeys: new Map() };
  // Ordered by name, so the printed selection does not depend on the order git listed the files in.
  s.journeys = new Map([...s.journeys].sort(([a], [b]) => (a < b ? -1 : 1)));
  return s;
}

/** The selection as the lines journey-check prints. */
export function describeSelection(s: Selection): string {
  // A reason is a file that changed, or already a sentence (`all` was asked for, git failed).
  const because = (why: string) => (why.includes(" ") ? why : `${why} changed`);
  if (s.all) return `journeys: every journey (${because(s.all)})`;
  const lines = [
    ...(s.smoke ? [`  the @smoke paths (${because(s.smoke)})`] : []),
    ...[...s.journeys].map(([j, why]) => `  ${j} (${why === j ? "it changed" : because(why)})`),
  ];
  return lines.length ? `journeys selected:\n${lines.join("\n")}` : "journeys: no journey selected by the changed files";
}

function git(root: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", env: cleanGitEnv(), maxBuffer: 64 * 1024 * 1024 });
  return { ok: !r.error && r.status === 0, out: r.error ? r.error.message : `${r.stdout}${r.status === 0 ? "" : r.stderr}` };
}

/**
 * The files changed since the merge base with `origin/main`, the working tree and untracked files included, with
 * renames as both sides (`--no-renames`); or why they cannot be found.
 */
export function changedFiles(root: string): { files: Change[] } | { error: string } {
  if (!git(root, ["rev-parse", "--git-dir"]).ok) return { error: "this is not a git checkout" };
  if (!git(root, ["rev-parse", "--verify", "--quiet", "origin/main^{commit}"]).ok) return { error: "there is no origin/main" };
  const base = git(root, ["merge-base", "HEAD", "origin/main"]);
  if (!base.ok) return { error: "git cannot find the merge base with origin/main (a shallow checkout?)" };
  const sha = base.out.trim();
  const diff = git(root, ["diff", "--no-renames", "--name-only", "-z", sha]);
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!diff.ok || !untracked.ok) return { error: `git diff failed: ${(diff.ok ? untracked : diff).out.trim()}` };
  const paths = [...new Set([...diff.out.split("\0"), ...untracked.out.split("\0")].filter(Boolean))].sort();
  return {
    files: paths.map((path) => ({
      path,
      before: () => {
        const r = spawnSync("git", ["show", `${sha}:${path}`], { cwd: root, encoding: "utf8", env: cleanGitEnv(), maxBuffer: 256 * 1024 * 1024 });
        return r.status === 0 ? r.stdout : null;
      },
      after: () => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null),
    })),
  };
}

/**
 * The selection for the working tree. When the changed files cannot be found, everything runs and the reason says
 * why; in CI (`CI` set) that is an error, so a lost `fetch-depth: 0` cannot turn into a silent full run.
 */
export function selectChanged(root: string, ctx: SelectContext, env: NodeJS.ProcessEnv = process.env): Selection {
  const r = changedFiles(root);
  if ("error" in r) {
    if (env.CI) throw new Error(`journey-check: cannot find the merge base with origin/main to select journeys: ${r.error}; check out with fetch-depth: 0`);
    return { all: `${r.error}, so every journey runs`, smoke: null, journeys: new Map() };
  }
  return select(r.files, ctx);
}
