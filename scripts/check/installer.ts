// The mod release's installer, install.sh (add-curl-installer design 4).
//
//   node scripts/check/installer.ts          `just installer-check` (offline, in `just check`): shellcheck on the
//                                            template, modules/herdr-voice/install.sh, and its placeholders
//   node scripts/check/installer.ts verify [<tag>]
//                                            `just installer-verify` (online; the mod's release workflow): the
//                                            install.sh that releases/latest serves is its tag's template with that
//                                            release's versions, and is listed in that release's SHA256SUMS. With
//                                            <tag> (after publishing it), releases/latest must also be that tag,
//                                            asked three times before failing; a pre-release tag is a note.
//                                            `--released` takes the tag from GITHUB_REF_NAME (the release workflow).
//
// A latest release from before the installer (no template at its tag) is a note. The tag must be in the clone
// (CI checks out with fetch-depth 0; locally, `git fetch --tags`).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../lib/repo.ts";
import { assetUrl, installerAsset, installerTemplate, installerTemplateProblems, parseSums, releaseRepo, renderInstaller, sumsAsset } from "../lib/release.ts";
import { reportTool, run, skipped } from "../lib/tools.ts";
import type { ToolProblem } from "../lib/tools.ts";
import { fetchTimeoutMs } from "./earful-lock.ts";

/** The URL the README's one-liner downloads. */
export const latestInstallerUrl = `https://github.com/${releaseRepo}/releases/latest/download/${installerAsset}`;

/** `fetch`, or a fake of it in tests. */
export type InstallerFetch = (url: string, init?: { redirect?: "manual" | "follow"; signal?: AbortSignal }) => Promise<Response>;

const problem = (message: string, line?: number, rule = "installer.template"): ToolProblem => ({ file: installerTemplate, line, rule, message });

/** shellcheck (POSIX sh) and the placeholders, on the template under `root`. */
export function checkInstaller(root: string): { problems: ToolProblem[]; notes: string[] } {
  const problems: ToolProblem[] = [];
  const notes: string[] = [];
  const file = join(root, installerTemplate);
  if (!existsSync(file)) return { problems: [problem("is missing")], notes };
  for (const p of installerTemplateProblems(readFileSync(file, "utf8"))) problems.push(problem(p));
  const r = run("shellcheck", ["--shell=sh", "--format=json1", installerTemplate], { cwd: root });
  if (r.status === 127) {
    skipped(problems, notes, problem("shellcheck is not installed", undefined, "installer.shellcheck"));
  } else if (r.status !== 0) {
    let comments: { line: number; code: number; message: string }[] = [];
    try {
      comments = (JSON.parse(r.stdout) as { comments: typeof comments }).comments;
    } catch {
      problems.push({ ...problem("shellcheck failed", undefined, "installer.shellcheck"), output: r.output });
    }
    for (const c of comments) problems.push(problem(c.message, c.line, `installer.SC${c.code}`));
  }
  return { problems, notes };
}

/** `git show <tag>:<path>` in this clone: null when the tag has no such file; throws when the tag is missing. */
function gitShow(tag: string, path: string): string | null {
  if (run("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], { cwd: repoRoot }).status !== 0) {
    throw new Error(`tag ${tag} is not in this clone; run \`git fetch --tags\``);
  }
  const r = run("git", ["show", `${tag}:${path}`], { cwd: repoRoot });
  return r.status === 0 ? r.stdout : null;
}

/** Fetches `url`, trying a network failure or an HTTP error other than 404 three times; null on a 404. */
async function get(fetchFn: InstallerFetch, url: string): Promise<string | null> {
  let last = "";
  for (let n = 1; n <= 3; n++) {
    try {
      const r = await fetchFn(url, { signal: AbortSignal.timeout(fetchTimeoutMs) });
      if (r.status === 404) return null;
      if (r.ok) return await r.text();
      last = `HTTP ${r.status}`;
    } catch (e) {
      last = (e as Error).message;
    }
  }
  throw new Error(`cannot download ${url}: ${last} (3 tries)`);
}

/** Checks the install.sh that releases/latest serves against its tag's template and its release's SHA256SUMS. */
export async function verifyInstaller(
  opts: { fetch?: InstallerFetch; show?: (tag: string, path: string) => string | null; expectTag?: string; retryDelayMs?: number } = {},
): Promise<{ problems: ToolProblem[]; notes: string[] }> {
  const fetchFn = opts.fetch ?? fetch;
  const show = opts.show ?? gitShow;
  const problems: ToolProblem[] = [];
  const notes: string[] = [];
  const fail = (message: string, rule = "installer.release") => {
    problems.push(problem(message, undefined, rule));
    return { problems, notes };
  };
  const expected = opts.expectTag;
  if (expected !== undefined) {
    const v = expected.match(/^herdr-voice-v(.+)$/)?.[1];
    if (!v) return fail(`${expected} is not a herdr-voice release tag`);
    if (v.includes("-")) {
      notes.push(`${installerTemplate}: installer.release: ${expected} is a pre-release, which is never Latest; nothing to check`);
      return { problems, notes };
    }
  }
  const delay = opts.retryDelayMs ?? 10_000;
  try {
    let tag: string | undefined;
    for (let n = 1; n <= 3; n++) {
      if (n > 1 && delay > 0) await new Promise((r) => setTimeout(r, delay));
      const head = await fetchFn(latestInstallerUrl, { redirect: "manual", signal: AbortSignal.timeout(fetchTimeoutMs) });
      tag = (head.headers.get("location") ?? "").match(/\/releases\/download\/([^/]+)\//)?.[1];
      if (!tag) return fail(`${latestInstallerUrl} answered HTTP ${head.status} without a release to redirect to`);
      if (expected === undefined || tag === expected) break;
    }
    if (!tag) return fail(`${latestInstallerUrl} redirects to no release`);
    if (expected !== undefined && tag !== expected) {
      return fail(`releases/latest is ${tag}, not ${expected}, the release just published (3 tries); the README's installer would install ${tag}`);
    }
    const version = tag.match(/^herdr-voice-v(.+)$/)?.[1];
    if (!version) return fail(`releases/latest is ${tag}, not a herdr-voice release; only a stable herdr-voice release may be Latest`);
    const published = await get(fetchFn, assetUrl(tag, installerAsset));
    const tagTemplate = show(tag, installerTemplate);
    if (published === null) {
      if (tagTemplate === null) {
        notes.push(`${installerTemplate}: installer.release: ${tag} predates the installer; the next herdr-voice release publishes one`);
        return { problems, notes };
      }
      return fail(`${tag} has no ${installerAsset}, but its tag has ${installerTemplate}`);
    }
    if (tagTemplate === null) return fail(`${tag} has an ${installerAsset}, but its tag has no ${installerTemplate}`);
    const lock = show(tag, "modules/herdr-voice/mod/earful.lock.json");
    const earfulVersion = lock === null ? null : (JSON.parse(lock) as { version?: string }).version;
    if (typeof earfulVersion !== "string") return fail(`${tag} has no modules/herdr-voice/mod/earful.lock.json with a version`);
    if (published !== renderInstaller(tagTemplate, version, earfulVersion)) {
      fail(`${tag}'s ${installerAsset} is not ${installerTemplate} at ${tag} with version ${version} and Earful ${earfulVersion}`);
    }
    const sums = await get(fetchFn, assetUrl(tag, sumsAsset));
    const listed = sums === null ? undefined : parseSums(sums).get(installerAsset);
    const actual = createHash("sha256").update(published).digest("hex");
    if (listed === undefined) fail(`${sumsAsset} of ${tag} has no line for ${installerAsset}`);
    else if (listed !== actual) fail(`${tag}'s ${installerAsset} has SHA-256 ${actual}, but its ${sumsAsset} says ${listed}`);
    if (problems.length === 0) notes.push(`${tag}'s ${installerAsset} is its template with version ${version}, listed in ${sumsAsset}`);
  } catch (e) {
    return fail((e as Error).message, "installer.network");
  }
  return { problems, notes };
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === undefined) {
    const { problems, notes } = checkInstaller(repoRoot);
    reportTool("installer-check", problems, notes);
  } else if (mode === "verify" && process.argv.length <= 4) {
    // `--released`: the tag the release workflow runs for (GITHUB_REF_NAME), as a workflow step passes no variables.
    let expectTag: string | undefined = process.argv[3];
    if (expectTag === "--released") {
      expectTag = process.env.GITHUB_REF_NAME;
      if (!expectTag) {
        console.error("installer-verify: --released needs GITHUB_REF_NAME, the tag being released (GitHub Actions sets it)");
        process.exit(2);
      }
    }
    const { problems, notes } = await verifyInstaller({ expectTag });
    reportTool("installer-verify", problems, notes);
  } else {
    console.error("usage: node scripts/check/installer.ts [verify [<tag> | --released]]");
    process.exit(2);
  }
}
