// `just actions-check`, the part zizmor cannot express (ADR 0005, ADR 0019, design 2b and 2i). For every workflow
// in .github/workflows/:
// - every `run:` step is exactly `nix develop -c just <recipe>` (arguments allowed), so CI installs no tools and
//   holds no test logic of its own. The one exception is the `required` job, which only collects the other jobs'
//   results: its steps may run `exit 1` and nothing else, so it needs no checkout and no Nix.
// - no step and no `defaults.run` sets `shell:`, which could run any command around the allowed one;
// - every `uses:` is pinned to a full commit hash with the version as a comment (`@<40 hex> # v1.2.3`), a local
//   `./` action, or a `docker://` image pinned by digest;
// - the workflow sets `permissions:` at the top, and only to `read` or `none`; a job that needs more asks for it.
// zizmor (run by the same recipe with the pedantic persona) covers everything else.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { report, repoRoot } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";
import { get, parseYaml, unsupported, YamlError } from "../lib/yaml.ts";
import type { Node, Scalar } from "../lib/yaml.ts";

export const workflowDir = ".github/workflows";

/** The job whose steps may run `exit 1`: the aggregator the `main` ruleset requires (design 3a). */
export const requiredJob = "required";

const allowedRun = /^nix develop -c just [a-z][a-z0-9-]*(?: [A-Za-z0-9._\/=:@+-]+)*$/;
const pinnedUses = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.\/-]+@[0-9a-f]{40}$/;
const pinnedDocker = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/;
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
  if (uses.kind !== "scalar") return [{ file, line: uses.line, rule: "actions.uses-pinned", message: `${where}: \`uses:\` must be a string` }];
  const ref = uses.value.trim();
  if (ref.startsWith("./")) return [];
  if (ref.startsWith("docker://")) {
    return pinnedDocker.test(ref)
      ? []
      : [{ file, line: uses.line, rule: "actions.uses-pinned", message: `${where}: pin \`${ref}\` to an image digest (\`@sha256:...\`)` }];
  }
  if (!pinnedUses.test(ref)) {
    return [{
      file,
      line: uses.line,
      rule: "actions.uses-pinned",
      message: `${where}: pin \`${ref}\` to a full commit hash, e.g. \`owner/action@<40 hex> # v1.2.3\``,
    }];
  }
  if (!uses.comment || !versionComment.test(uses.comment)) {
    return [{
      file,
      line: uses.line,
      rule: "actions.uses-version",
      message: `${where}: add the version the hash belongs to as a comment, e.g. \`${ref} # v1.2.3\``,
    }];
  }
  return [];
}

function checkRun(file: string, where: string, job: string, run: Node): Problem[] {
  const command = run.kind === "scalar" ? run.value.trim() : "";
  if (run.kind === "scalar" && allowedRun.test(command)) return [];
  if (job === requiredJob && command === "exit 1") return [];
  const shown = command.split("\n")[0] + (command.includes("\n") ? " ..." : "");
  const exception = job === requiredJob ? " or `exit 1`" : "";
  return [{
    file,
    line: run.line,
    rule: "actions.run-step",
    message: `${where} runs \`${shown}\`; a step may only run \`nix develop -c just <recipe>\`${exception} (ADR 0019): put the commands in a just recipe`,
  }];
}

function checkShell(file: string, where: string, node: Node | undefined): Problem[] {
  const shell = get(node, "shell");
  if (!shell) return [];
  return [{ file, line: shell.line, rule: "actions.shell", message: `${where} sets \`shell:\`; use the default shell` }];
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

  const problems: Problem[] = [...checkPermissions(file, doc), ...checkShell(file, "`defaults.run`", get(get(doc, "defaults"), "run"))];
  const jobs = get(doc, "jobs");
  if (jobs?.kind !== "map") return [...problems, { file, line: 1, rule: "actions.yaml", message: "has no `jobs:` mapping" }];

  for (const { key: job, value, line } of jobs.entries) {
    if (value.kind !== "map") {
      problems.push({ file, line, rule: "actions.yaml", message: `job ${job}: write the job as a block mapping` });
      continue;
    }
    problems.push(...checkShell(file, `job ${job}: \`defaults.run\``, get(get(value, "defaults"), "run")));
    const jobUses = get(value, "uses");
    if (jobUses) problems.push(...checkUses(file, `job ${job}`, jobUses));
    const steps = get(value, "steps");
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
      if (run) problems.push(...checkRun(file, where, job, run));
      problems.push(...checkShell(file, where, step));
    });
  }
  return problems;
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
