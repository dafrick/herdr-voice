// `just release-features-check`: release builds of Earful leave out test mode (ADR 0021, add-voice-dictation task
// 9.0). Test mode replaces the microphone and Whisper with a script, so a release build that had it would accept a
// test script. `cargo tree` resolves each package a release ships (the service, `earful`, with the defaults, since it
// links no engine (isolate-speech-engine task 4.4); the engine worker, `earful-transcribe`, with the defaults and the
// defaults with `vulkan`, task 5.1), over
// normal and build dependencies only, and fails when the `test-mode` feature,
// `hound` (its WAV reader) or `earful-script` (the script's format) is in it.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { repoRoot } from "../lib/repo.ts";
import { earfulVersion, modVersion, releaseNotesProblems } from "../lib/release.ts";
import { reportTool, run } from "../lib/tools.ts";
import type { ToolProblem } from "../lib/tools.ts";

/** The feature sets release builds use, on top of the defaults. A release that turns on another feature set must add
 * it here; the check only sees the sets listed. */
export const releaseFeatureSets: string[][] = [[], ["vulkan"]];

/** The packages a release ships, each with the feature sets its release builds use. */
export const releasePackages: { pkg: string; featureSets: string[][] }[] = [
  { pkg: "earful", featureSets: [[]] },
  { pkg: "earful-transcribe", featureSets: releaseFeatureSets },
];

/** What must not be in a release build: the feature itself, and the crates only it pulls in (the WAV reader and the
 * test script's format). */
const testOnly = [/ feature "test-mode"/, /^hound v/, /^earful-script v/];

/** The lines of `cargo tree --prefix none` output that show test mode. */
export function testOnlyLines(tree: string): string[] {
  return tree.split("\n").filter((line) => testOnly.some((re) => re.test(line)));
}

export interface ReleaseOptions {
  /** The Cargo workspace, relative to the repo root. */
  manifest?: string;
  /** The package a release builds. */
  pkg?: string;
  /** The feature sets to check. */
  featureSets?: string[][];
}

/** Problems for every release feature set whose resolved tree has test mode in it. */
export function checkRelease(root: string, opts: ReleaseOptions = {}): ToolProblem[] {
  const manifest = opts.manifest ?? "modules/earful/Cargo.toml";
  const pkg = opts.pkg ?? "earful";
  const cwd = join(root, dirname(manifest));
  return (opts.featureSets ?? releaseFeatureSets).flatMap((features): ToolProblem[] => {
    const base = ["tree", "--locked", "--manifest-path", join(root, manifest), "-p", pkg];
    const edges = ["-e", "normal,build,features", "--target", "all", "--prefix", "none"];
    const flags = features.length ? ["--features", features.join(",")] : [];
    const name = features.length ? `default + ${features.join(", ")}` : "default";
    // The package's own features show only in the inverted tree; its dependencies in the normal one.
    const trees = [run("cargo", [...base, ...edges, ...flags], { cwd }), run("cargo", [...base, ...edges, ...flags, "-i", pkg], { cwd })];
    const failed = trees.find((r) => r.status !== 0);
    if (failed) {
      return [{ file: manifest, rule: "release.tree", message: `cargo tree failed for the ${name} features`, output: failed.output }];
    }
    const lines = [...new Set(trees.flatMap((r) => testOnlyLines(r.output)))];
    return lines.length === 0
      ? []
      : [
          {
            file: manifest,
            rule: "release.test-mode",
            message: `a release build of ${pkg} (${name} features) includes test mode: ${lines.join("; ")}; keep test-mode out of default and release features`,
          },
        ];
  });
}

/** Problems for every package of `packages` in the workspace `manifest`. */
export function checkReleasePackages(
  root: string,
  manifest = "modules/earful/Cargo.toml",
  packages = releasePackages,
): ToolProblem[] {
  return packages.flatMap(({ pkg, featureSets }) => checkRelease(root, { manifest, pkg, featureSets }));
}

/** A module whose version is not 0.0.0 must have its release notes: a non-empty `## <version>` section in
 * `modules/<module>/CHANGELOG.md` with no placeholder left in its prose. `release-publish` needs it; failing here is
 * cheaper than failing at the tag. */
export function checkChangelogs(root: string): ToolProblem[] {
  const modules: [string, string][] = [["earful", earfulVersion(root)], ["herdr-voice", modVersion(root)]];
  return modules.flatMap(([module, version]): ToolProblem[] => {
    if (version === "0.0.0") return [];
    const file = `modules/${module}/CHANGELOG.md`;
    const text = existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8") : "";
    return releaseNotesProblems(text, version).map((problem) => ({ file, rule: "release.changelog", message: `${file} ${problem}` }));
  });
}

if (import.meta.main) reportTool("release-features-check", [...checkReleasePackages(repoRoot), ...checkChangelogs(repoRoot)]);
