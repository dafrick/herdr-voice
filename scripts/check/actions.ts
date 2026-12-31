// `just actions-check`, the part zizmor cannot express (ADR 0005, ADR 0019, design 2b, 2i and 2j). For every
// workflow in .github/workflows/:
// - every `run:` step is exactly `nix develop -c just <recipe>` (arguments allowed), so CI installs no tools and
//   holds no test logic of its own. The one exception is the `required` job, which only collects the other jobs'
//   results: its steps may run `exit 1` and nothing else, so it needs no checkout and no Nix.
// - the jobs in `inlineScriptJobs` (the owner-approval check, which must check out nothing) may instead run an inline
//   Python script, `python3 -I - <<'PY'` to the one `PY` line that ends it, with no `${{ }}` expression in it; such a
//   job may use no action, so it checks out nothing and runs nothing but that script, and neither it nor its steps
//   may set `if:` or `continue-on-error:`, which could pass it without the script deciding.
// - a `run:` step sets no `env:` but the keys in `allowedRunEnv`, each only to the values allowed there (GH_TOKEN to
//   the job's own token), and no `working-directory:`, either of which could point just or the shell somewhere else;
// - no `env:` of the workflow or a job sets a variable that changes what the shell, just or the loader runs
//   (`BASH_ENV`, `ENV`, `PATH`, `JUST_*`, `LD_*`, `NIX_CONFIG`, ...);
// - no step and no `defaults.run` sets `shell:` or `working-directory:`;
// - every `uses:` names an action in `allowedActions`, pinned to a full commit hash with the version as a comment
//   (`@<40 hex> # v1.2.3`). Local `./` actions, reusable workflows and `docker://` images are refused, because this
//   check cannot see the commands inside them; allow one here only with a reason.
// - the workflow sets `permissions:` at the top, and only to `read` or `none`; a job that needs more asks for it.
// - ci.yml's `models` path filter, which runs the model tests on a pull request, is exactly the globs in
//   modules/earful/tests/models/PATHS (design 2h, fast-checks design 3);
// - each release workflow runs its dry run on pull requests that change any workflow, the justfile, or any file its
//   scripts import (`releaseEntries`), so a release cannot break unseen (fast-checks design 3).
// - the `required` job's conditions read exactly the jobs in its `needs:` (or all of them, through `needs.*`): a job
//   read but not needed has an empty result, which fails every run, and a job needed but never read could fail
//   unseen.
// zizmor (run by the same recipe with the pedantic persona) covers everything else.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { globMatches, report, repoRoot } from "../lib/repo.ts";
import { importsOf } from "./quick.ts";
import type { Problem } from "../lib/repo.ts";
import { get, parseYaml, unsupported, YamlError } from "../lib/yaml.ts";
import type { Node, Scalar } from "../lib/yaml.ts";

export const workflowDir = ".github/workflows";

/** The job whose steps may run `exit 1`: the aggregator the `main` ruleset requires (design 3a). */
export const requiredJob = "required";

/**
 * Jobs, by workflow, that may run an inline Python script instead of a recipe (enforce-owner-approval design 3).
 * The owner-approval decision runs on `pull_request_target` and must not check out the pull request, so it cannot
 * reach the dev shell; its re-run job runs on reviews and does as little. Add no other job here.
 */
export const inlineScriptJobs = new Map<string, string>([
  [`${workflowDir}/owner-approval.yml`, "owner-approval"],
  [`${workflowDir}/owner-approval-rerun.yml`, "owner-approval-rerun"],
]);

/** An inline script: Python from a quoted heredoc, whose terminator is its last line and only there. */
function isInlineScript(command: string): boolean {
  const lines = command.split("\n");
  return lines.length > 2 && lines[0] === "python3 -I - <<'PY'" && lines.at(-1) === "PY" && lines.filter((l) => l === "PY").length === 1;
}

/** The actions a workflow may use (owner/repo[/path]); each has no `run:` input of ours to hide commands in. */
export const allowedActions = new Set([
  "actions/checkout",
  "cachix/install-nix-action",
  "nix-community/cache-nix-action",
  "dorny/paths-filter",
  "github/codeql-action/init",
  "github/codeql-action/analyze",
  "github/codeql-action/upload-sarif",
  "ossf/scorecard-action",
  // Cargo's build output in CI and the model cache (design 2h, 2j); restore and save are the same action, split.
  "actions/cache",
  "actions/cache/restore",
  "actions/cache/save",
  // Release files between the build, pack and publish jobs (design 5).
  "actions/upload-artifact",
  "actions/download-artifact",
  // Signed build provenance for release files (ADR 0005).
  "actions/attest-build-provenance",
  // main's storyboards as the reference on GitHub Pages (ADR 0021): the first packs a folder, the second publishes
  // it from a job that alone has `pages: write`.
  "actions/upload-pages-artifact",
  "actions/deploy-pages",
]);

/**
 * Environment variables a `run:` step may set, with the values each may have. GH_TOKEN lets `gh` in a recipe use
 * the job's own token, whose rights the job's `permissions:` limit (releases, the model-test issue); never another
 * secret.
 */
export const allowedRunEnv = new Map<string, RegExp>([["GH_TOKEN", /^\$\{\{ github\.token \}\}$/]]);
const allowedRunEnvText: Record<string, string> = { GH_TOKEN: "`${{ github.token }}`" };

/** The workflow whose `models` path filter must equal `modelPathsFile`. */
export const modelWorkflow = `${workflowDir}/ci.yml`;

/**
 * A release workflow that runs on pull requests, and the scripts its jobs run, whose imports its pull-request paths
 * must cover. None does: the releases' dry runs on pull requests are ci.yml jobs (`releaseJobs`).
 */
export const releaseEntries: Record<string, string[]> = {};

/** The releases' dry runs: ci.yml jobs, each behind the changes job's filter of its name, which must cover the same. */
export const releaseWorkflow = `${workflowDir}/ci.yml`;
export const releaseJobs = [
  { job: "mod-release", entries: ["scripts/release.ts", "scripts/check/mod.ts"] },
  { job: "earful-release", entries: ["scripts/release.ts"] },
];
export const modelPathsFile = "modules/earful/tests/models/PATHS";

/** Variables that change what the shell, just, Nix or the dynamic loader run, refused in any `env:`. */
const dangerousEnv = /^(BASH_ENV|ENV|PATH|SHELLOPTS|BASHOPTS|PS4|IFS|PROMPT_COMMAND|NIX_CONFIG|NIX_PATH|NIX_USER_CONF_FILES|JUST_.*|LD_.*|DYLD_.*|NODE_OPTIONS|GIT_.*)$/;

const allowedRun = /^nix develop -c just [a-z][a-z0-9-]*(?: [A-Za-z0-9._\/=:@+-]+)*$/;
const pinnedUses = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.\/-]+)@([0-9a-f]{40})$/;
const versionComment = /^v?\d+(\.\d+)*\S*$/;

/** A step's label for messages: its `name`, its `id`, or its position. */
function stepLabel(step: Node, index: number): string {
  const name = get(step, "name");
  if (name?.kind === "scalar" && name.value) return `"${name.value}"`;
  const id = get(step, "id");
  if (id?.kind === "scalar" && id.value) return `"${id.value}"`;
  return `#${index + 1}`;
}

function checkUses(file: string, where: string, uses: Node): Problem[] {
  const problem = (rule: string, message: string): Problem[] => [{ file, line: uses.line, rule, message: `${where}: ${message}` }];
  if (uses.kind !== "scalar") return problem("actions.uses-pinned", "`uses:` must be a string");
  const ref = uses.value.trim();
  if (ref.startsWith("./") || ref.startsWith("docker://") || ref.includes("/.github/workflows/")) {
    return problem("actions.uses-allowed", `\`${ref}\` is a local action, an image or a reusable workflow, whose commands this check cannot see`);
  }
  const m = ref.match(pinnedUses);
  if (!m) return problem("actions.uses-pinned", `pin \`${ref}\` to a full commit hash, e.g. \`owner/action@<40 hex> # v1.2.3\``);
  if (!allowedActions.has(m[1])) {
    return problem("actions.uses-allowed", `\`${m[1]}\` is not in the allowed actions; add it to \`allowedActions\` in scripts/check/actions.ts with a reason`);
  }
  if (!uses.comment || !versionComment.test(uses.comment)) {
    return problem("actions.uses-version", `add the version the hash belongs to as a comment, e.g. \`${ref} # v1.2.3\``);
  }
  return [];
}

function checkRun(file: string, where: string, job: string, run: Node): Problem[] {
  const command = run.kind === "scalar" ? run.value.trim() : "";
  if (run.kind === "scalar" && allowedRun.test(command)) return [];
  if (job === requiredJob && command === "exit 1") return [];
  if (inlineScriptJobs.get(file) === job && isInlineScript(command)) {
    if (!command.includes("${{")) return [];
    return [{ file, line: run.line, rule: "actions.inline-script", message: `${where}: an inline script may hold no \`\${{ }}\` expression; read the event from GITHUB_EVENT_PATH` }];
  }
  const shown = command.split("\n")[0] + (command.includes("\n") ? " ..." : "");
  const exception = job === requiredJob ? " or `exit 1`" : "";
  return [{
    file,
    line: run.line,
    rule: "actions.run-step",
    message: `${where} runs \`${shown}\`; a step may only run \`nix develop -c just <recipe>\`${exception} (ADR 0019): put the commands in a just recipe`,
  }];
}

/** `shell:` and `working-directory:` in a step or a `defaults.run`. */
function checkShell(file: string, where: string, node: Node | undefined): Problem[] {
  const out: Problem[] = [];
  const shell = get(node, "shell");
  if (shell) out.push({ file, line: shell.line, rule: "actions.shell", message: `${where} sets \`shell:\`; use the default shell` });
  const dir = get(node, "working-directory");
  if (dir) {
    out.push({ file, line: dir.line, rule: "actions.working-directory", message: `${where} sets \`working-directory:\`; recipes run from the repo root` });
  }
  return out;
}

/** An `env:` mapping: `allowed` (if given) lists the only keys and values it may have; otherwise dangerous keys are refused. */
function checkEnv(file: string, where: string, env: Node | undefined, allowed?: Map<string, RegExp>): Problem[] {
  if (!env) return [];
  if (env.kind !== "map") {
    return [{ file, line: env.line, rule: "actions.env", message: `${where}: write \`env:\` as a block mapping` }];
  }
  return env.entries.flatMap((e) => {
    if (allowed && !allowed.has(e.key)) {
      return [{ file, line: e.line, rule: "actions.env", message: `${where} sets \`${e.key}\`; a run step may set only ${[...allowed.keys()].join(", ") || "nothing"}` }];
    }
    if (allowed) {
      const value = e.value.kind === "scalar" ? e.value.value.trim() : "";
      if (!allowed.get(e.key)!.test(value)) {
        return [{ file, line: e.line, rule: "actions.env", message: `${where}: ${e.key} may only be ${allowedRunEnvText[e.key] ?? "an allowed value"}` }];
      }
    }
    if (!allowed && dangerousEnv.test(e.key)) {
      return [{ file, line: e.line, rule: "actions.env", message: `${where} sets \`${e.key}\`, which changes what the shell, just or Nix runs` }];
    }
    return [];
  });
}

function checkPermissions(file: string, root: Node): Problem[] {
  const perms = get(root, "permissions");
  if (!perms) {
    return [{
      file,
      line: 1,
      rule: "actions.permissions",
      message: "set `permissions:` at the top, e.g. `contents: read`; give a job more only where it needs it",
    }];
  }
  if (perms.kind === "scalar") {
    if (perms.value === "{}") return [];
    return [{ file, line: perms.line, rule: "actions.permissions", message: `top-level \`permissions: ${perms.value}\`; list each scope as \`read\` or \`none\`, or use \`{}\`` }];
  }
  if (perms.kind !== "map") return [{ file, line: perms.line, rule: "actions.permissions", message: "`permissions:` must be a mapping" }];
  return perms.entries.flatMap((e) => {
    const v = e.value.kind === "scalar" ? e.value.value : "";
    return v === "read" || v === "none"
      ? []
      : [{ file, line: e.line, rule: "actions.permissions", message: `top-level \`${e.key}: ${v}\`; grant write access in the job that needs it` }];
  });
}

/** Every problem in one workflow file (`file` relative to `root`). */
export function checkWorkflow(root: string, file: string): Problem[] {
  const source = readFileSync(join(root, file), "utf8");
  const unsupportedHere = unsupported(source).map((u) => ({
    file,
    line: u.line,
    rule: "actions.yaml",
    message: `uses ${u.what}; write workflows in plain block-style YAML so the check can read them`,
  }));
  if (unsupportedHere.length) return unsupportedHere;
  let doc: Node;
  try {
    doc = parseYaml(source);
  } catch (e) {
    if (!(e instanceof YamlError)) throw e;
    return [{ file, line: e.line, rule: "actions.yaml", message: `cannot read: ${e.message}` }];
  }
  if (doc.kind !== "map") return [{ file, line: 1, rule: "actions.yaml", message: "a workflow must be a mapping" }];

  const problems: Problem[] = [
    ...checkPermissions(file, doc),
    ...checkModelPaths(root, file, doc),
    ...checkReleasePaths(root, file, doc),
    ...checkShell(file, "`defaults.run`", get(get(doc, "defaults"), "run")),
    ...checkEnv(file, "the workflow `env:`", get(doc, "env")),
  ];
  const jobs = get(doc, "jobs");
  if (jobs?.kind !== "map") return [...problems, { file, line: 1, rule: "actions.yaml", message: "has no `jobs:` mapping" }];

  for (const { key: job, value, line } of jobs.entries) {
    if (value.kind !== "map") {
      problems.push({ file, line, rule: "actions.yaml", message: `job ${job}: write the job as a block mapping` });
      continue;
    }
    if (job === requiredJob) problems.push(...checkRequiredNeeds(file, value, line));
    problems.push(...checkShell(file, `job ${job}: \`defaults.run\``, get(get(value, "defaults"), "run")));
    problems.push(...checkEnv(file, `job ${job}: \`env:\``, get(value, "env")));
    const jobUses = get(value, "uses");
    if (jobUses) problems.push(...checkUses(file, `job ${job}`, jobUses));
    const steps = get(value, "steps");
    if (inlineScriptJobs.get(file) === job) problems.push(...checkInlineJob(file, job, value));
    if (!steps) continue;
    if (steps.kind !== "seq") {
      problems.push({ file, line: steps.line, rule: "actions.yaml", message: `job ${job}: write \`steps:\` as a block sequence` });
      continue;
    }
    steps.items.forEach((step, i) => {
      const where = `job ${job}, step ${stepLabel(step, i)}`;
      if (step.kind !== "map") {
        const flow = (step as Scalar).flow;
        problems.push({ file, line: step.line, rule: "actions.yaml", message: `${where}: ${flow ? "write the step in block style" : "a step must be a mapping"}` });
        return;
      }
      const uses = get(step, "uses");
      const run = get(step, "run");
      if (uses) problems.push(...checkUses(file, where, uses));
      if (run) {
        problems.push(...checkRun(file, where, job, run));
        problems.push(...checkEnv(file, where, get(step, "env"), allowedRunEnv));
      } else {
        problems.push(...checkEnv(file, where, get(step, "env")));
      }
      problems.push(...checkShell(file, where, step));
    });
  }
  return problems;
}

/**
 * An inline-script job uses no action, at the job or in a step, and has no `if:` or `continue-on-error:` there: a
 * skipped job or step, or an error let through, passes the job without its script deciding (header).
 */
function checkInlineJob(file: string, job: string, value: Node): Problem[] {
  const steps = get(value, "steps");
  const nodes = [value, ...(steps?.kind === "seq" ? steps.items : [])];
  const problems: Problem[] = [];
  for (const node of nodes) {
    const uses = get(node, "uses");
    if (uses) {
      problems.push({
        file,
        line: uses.line,
        rule: "actions.inline-script",
        message: `job ${job} runs an inline script, so it may use no action: it must check out and run nothing else`,
      });
    }
    for (const key of ["if", "continue-on-error"]) {
      const v = get(node, key);
      if (v) {
        problems.push({
          file,
          line: v.line,
          rule: "actions.inline-script",
          message: `job ${job} runs an inline script and sets \`${key}:\`, which could let it pass without the script deciding`,
        });
      }
    }
  }
  return problems;
}

/** The jobs a `needs:` names: `[a, b]`, a block sequence or one name. */
function neededJobs(needs: Node | undefined): string[] {
  if (!needs) return [];
  if (needs.kind === "seq") return needs.items.flatMap((i) => (i.kind === "scalar" ? [i.value] : []));
  if (needs.kind !== "scalar") return [];
  return needs.value.replace(/^\[|\]$/g, "").split(",").map((n) => n.trim()).filter(Boolean);
}

/** The `required` job reads exactly the jobs it needs (header). */
function checkRequiredNeeds(file: string, job: Node, line: number): Problem[] {
  const needs = get(job, "needs");
  const needed = new Set(neededJobs(needs));
  const steps = get(job, "steps");
  const conditions = [get(job, "if"), ...(steps?.kind === "seq" ? steps.items.map((s) => get(s, "if")) : [])]
    .flatMap((c) => (c?.kind === "scalar" ? [c.value] : []))
    .join("\n");
  const read = new Set([...conditions.matchAll(/needs\.([A-Za-z0-9_-]+|\*)\./g)].map((m) => m[1]));
  const at = needs?.line ?? line;
  const problems: Problem[] = [];
  const unneeded = [...read].filter((j) => j !== "*" && !needed.has(j));
  if (unneeded.length) {
    problems.push({ file, line: at, rule: "actions.required-needs", message: `job ${requiredJob} reads ${unneeded.join(", ")} but does not need it; add it to \`needs:\`, or its empty result fails every run` });
  }
  const unread = read.has("*") ? [] : [...needed].filter((j) => !read.has(j));
  if (unread.length) {
    problems.push({ file, line: at, rule: "actions.required-needs", message: `job ${requiredJob} needs ${unread.join(", ")} but never checks its result; check it in the condition` });
  }
  return problems;
}

/** The globs in a PATHS file: one per line, `#` starts a comment. */
export function readPaths(text: string): string[] {
  return text.split("\n").map((l) => l.replace(/#.*$/, "").trim()).filter(Boolean);
}

/** The globs of one filter in a dorny/paths-filter `filters:` block: the `- '<glob>'` lines under `<name>:`. */
export function filterGlobs(filters: string, name: string): string[] | null {
  const lines = filters.split("\n");
  const start = lines.findIndex((l) => l.trim() === `${name}:`);
  if (start < 0) return null;
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    const m = l.match(/^\s*-\s*'([^']*)'\s*$/);
    if (m) out.push(m[1]);
    else if (l.trim() && !l.trim().startsWith("#")) break;
  }
  return out;
}

/** ci.yml's `models` filter must be the globs in PATHS, so the file is the one place to change. */
function checkModelPaths(root: string, file: string, doc: Node): Problem[] {
  if (file !== modelWorkflow || !existsSync(join(root, modelPathsFile))) return [];
  const want = readPaths(readFileSync(join(root, modelPathsFile), "utf8"));
  const steps = get(get(get(doc, "jobs"), "changes"), "steps");
  const filter = steps?.kind === "seq" ? steps.items.find((st) => { const u = get(st, "uses"); return u?.kind === "scalar" && u.value.startsWith("dorny/paths-filter@"); }) : undefined;
  const filters = get(get(filter, "with"), "filters");
  const have = filters?.kind === "scalar" ? filterGlobs(filters.value, "models") : null;
  if (have && have.join("\n") === want.join("\n")) return [];
  return [{
    file,
    line: (filters ?? filter)?.line ?? 1,
    rule: "actions.model-paths",
    message: `the \`models\` filter of the changes job must list the globs in ${modelPathsFile}, in order: ${want.join(", ")}`,
  }];
}

/** Every file `start` imports, directly or not (relative imports only), `start` included. */
export function importClosure(root: string, start: string[]): string[] {
  const seen = new Set<string>();
  const queue = [...start];
  while (queue.length) {
    const f = queue.pop()!;
    if (seen.has(f) || !existsSync(join(root, f))) continue;
    seen.add(f);
    queue.push(...importsOf(root, f));
  }
  return [...seen].sort();
}

/** A release workflow's pull-request paths must cover the workflows, the justfile and what its scripts import. */
function checkReleasePaths(root: string, file: string, doc: Node): Problem[] {
  if (file === releaseWorkflow) return releaseJobs.filter((r) => get(get(doc, "jobs"), r.job)).flatMap((r) => checkReleaseFilter(root, file, doc, r.job, r.entries));
  const entries = releaseEntries[file];
  if (!entries) return [];
  const paths = get(get(get(doc, "on"), "pull_request"), "paths");
  const globs = paths?.kind === "seq" ? paths.items.map((i) => (i.kind === "scalar" ? i.value : "")) : [];
  const needed = [".github/workflows/x.yml", "justfile", ...importClosure(root, entries)];
  const missing = needed.filter((f) => !globs.some((g) => globMatches(g, f)));
  return missing.map((f) => ({
    file,
    line: (paths ?? get(doc, "on"))?.line ?? 1,
    rule: "actions.release-paths",
    message: `\`on.pull_request.paths\` does not cover ${f === ".github/workflows/x.yml" ? "every workflow (`.github/workflows/**`)" : f}, which the release depends on`,
  }));
}

/** A ci.yml release filter must cover the workflows, the justfile and what its release's scripts import. */
function checkReleaseFilter(root: string, file: string, doc: Node, job: string, entries: string[]): Problem[] {
  const steps = get(get(get(doc, "jobs"), "changes"), "steps");
  const filter = steps?.kind === "seq" ? steps.items.find((st) => { const u = get(st, "uses"); return u?.kind === "scalar" && u.value.startsWith("dorny/paths-filter@"); }) : undefined;
  const filters = get(get(filter, "with"), "filters");
  const globs = (filters?.kind === "scalar" ? filterGlobs(filters.value, job) : null) ?? [];
  const needed = [".github/workflows/x.yml", "justfile", ...importClosure(root, entries)];
  return needed.filter((f) => !globs.some((g) => globMatches(g, f))).map((f) => ({
    file,
    line: (filters ?? get(doc, "jobs"))?.line ?? 1,
    rule: "actions.release-paths",
    message: `the \`${job}\` filter of the changes job does not cover ${f === ".github/workflows/x.yml" ? "every workflow (`.github/workflows/**`)" : f}, which the release depends on`,
  }));
}

/** Every workflow file, relative to `root`. */
export function workflowFiles(root: string): string[] {
  const dir = join(root, workflowDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((f) => `${workflowDir}/${f}`);
}

/** Every problem in the workflows under `root`. */
export function checkActions(root: string): Problem[] {
  return workflowFiles(root).flatMap((f) => checkWorkflow(root, f));
}

if (import.meta.main) report("actions-check", checkActions(repoRoot));
