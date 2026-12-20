// quick-check's mapping from changed paths to checks (fast-checks design 1): the fail-safe paths run the full
// suite, a module's files run that module's checks, docs run only the text checks, and the real repo has no file the
// mapping does not know.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { alwaysRun, changedPaths, checkOrder, describePlan, plan, prPlan, rules, rustModuleSteps, rustModulesIn } from "./quick.ts";
import { workspacesOf } from "./rust.ts";
import { cleanGitEnv, makeTree } from "../lib/fixture.ts";
import { repoRoot } from "../lib/repo.ts";

/** The order of `just check` today, `test` expanded, without timing-check (it lands in its own change). */
const order = [
  "fmt-check", "lint-check", "earful-test", "clerical-test", "herdr-voice-test", "script-test", "aws-lc-check",
  "script-type-check", "schema-check", "client-check", "compat-check", "protocol-needs-check", "cli-check",
  "lock-check", "spec-check", "adr-check", "docs-check", "module-check", "mod-protocol-check", "mod-check",
  "mod-call-check", "journey-check", "just-check", "deps-check", "vet-check", "secrets-check", "suppress-check",
  "actions-check", "release-features-check", "notices-check",
];
const rust = ["clerical", "earful"];
const steps = (paths: string[]) => {
  const p = plan(paths, order, rust);
  assert.equal(p.full, null, `expected no full run for ${paths.join(", ")}, got: ${p.full}`);
  return p.steps.map((s) => s.step);
};
const text = alwaysRun.filter((s) => order.includes(s));
const full = (path: string) => plan([path], order, rust).full;

test("docs, plans and records run only the text checks", () => {
  for (const path of ["README.md", "docs/adrs/0002-prefer-static-checks.md", "openspec/changes/x/tasks.md", "modules/earful/README.md", "LICENSE", "modules/earful/CODEOWNERS"]) {
    assert.deepEqual(steps([path]), text, path);
  }
  assert.deepEqual(steps([]), text);
});

test("every fail-safe path runs the full suite", () => {
  for (const path of [
    "justfile", "modules/earful/justfile", "flake.nix", "flake.lock", "nix/shell.nix", "rust-toolchain.toml",
    ".cargo/config.toml", "scripts/check/docs.ts", "scripts/check/quick.ts", "scripts/lib/repo.ts",
    ".github/workflows/ci.yml", ".github/CODEOWNERS", "lefthook.yml", "scripts/hook-env", "modules/earful/Cargo.lock",
    "pnpm-lock.yaml", "package.json", "modules/earful/clients/ts/package.json", "deny.toml", ".gitleaks.toml",
  ]) {
    assert.match(full(path) ?? "", new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} changed$`), path);
  }
});

test("a path no rule names runs the full suite and says so", () => {
  assert.match(full("somewhere/new.txt") ?? "", /somewhere\/new\.txt changed, and no rule in scripts\/check\/quick\.ts names it/);
  // One unknown path among known ones is enough.
  assert.notEqual(plan(["README.md", "tools/x.sh"], order, rust).full, null);
});

test("a Rust file runs fmt, clippy and the tests of its module only, never journeys or model tests", () => {
  const s = steps(["modules/earful/crates/earful/src/session/mod.rs"]);
  assert.deepEqual(s.slice(0, 3), ["fmt-check earful", "lint-check earful", "earful-test"]);
  for (const never of ["clerical-test", "herdr-voice-test", "script-test", "journey-check", "model-test", "fmt-check", "lint-check"]) {
    assert.ok(!s.includes(never), `${never} in ${s.join(", ")}`);
  }
  assert.deepEqual(steps(["modules/clerical/src/main.rs"]).slice(0, 3), ["fmt-check clerical", "lint-check clerical", "clerical-test"]);
});

test("two modules merge into one step per recipe, in the order of just check", () => {
  const s = steps(["modules/earful/crates/earful/src/lib.rs", "modules/clerical/src/main.rs"]);
  assert.deepEqual(s.slice(0, 4), ["fmt-check clerical earful", "lint-check clerical earful", "earful-test", "clerical-test"]);
  const positions = s.map((x) => order.indexOf(x.split(" ")[0]));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
});

test("the protocol runs the schema and client checks; a manifest runs the dependency checks", () => {
  assert.ok(steps(["modules/earful/schema/earful.openrpc.json"]).includes("schema-check"));
  assert.ok(steps(["modules/earful/crates/earful-proto/src/lib.rs"]).includes("mod-protocol-check"));
  const manifest = steps(["modules/earful/crates/earful/Cargo.toml"]);
  for (const s of ["deps-check", "vet-check", "notices-check", "earful-test"]) assert.ok(manifest.includes(s), s);
  assert.ok(steps(["modules/earful/supply-chain/audits.toml"]).includes("vet-check"));
  assert.ok(steps(["modules/earful/tests/models/PATHS"]).includes("actions-check"));
});

test("the mod runs its tests and herdr-app's checks; scripts run the script tests and type check", () => {
  const mod = steps(["modules/herdr-voice/mod/lib/earful.js"]);
  for (const s of ["herdr-voice-test", "mod-check", "mod-call-check", "mod-protocol-check"]) assert.ok(mod.includes(s), s);
  assert.ok(!mod.some((s) => s.startsWith("lint-check")));
  assert.deepEqual(steps(["scripts/journeys/run.ts"]).filter((s) => !text.includes(s)), ["script-test", "script-type-check"]);
  assert.ok(steps(["scripts/release.ts"]).includes("release-features-check"));
});

test("a step not in just check yet is left out, and the plan names what asked for each step", () => {
  assert.ok(!steps([]).includes("timing-check"));
  assert.ok(plan([], [...order, "timing-check"], rust).steps.some((s) => s.step === "timing-check"));
  const p = plan(["modules/clerical/src/main.rs"], order, rust);
  assert.match(describePlan(p, 1), /lint-check clerical \(modules\/clerical\/src\/main\.rs\)/);
  assert.match(describePlan(plan(["justfile"], order, rust), 1), /the full just check runs \(justfile changed\)/);
});

test("in this repo: every step is a recipe of just check, and no tracked file is unknown to the mapping", () => {
  const real = checkOrder(repoRoot);
  const named = new Set([...alwaysRun, ...rules.flatMap((r) => (typeof r.steps === "function" ? r.steps("earful") : r.steps)), ...rustModuleSteps("earful")]
    .map((s) => s.split(" ")[0]));
  // timing-check joins check_steps in the nightly-performance change; until then quick-check skips it.
  for (const recipe of named) assert.ok(real.includes(recipe) || recipe === "timing-check", `${recipe} is not a step of just check`);
  assert.ok(!real.includes("test"), "test is expanded into its parts");
  assert.deepEqual(rustModulesIn(repoRoot), rust);
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8", env: cleanGitEnv() }).split("\0").filter(Boolean);
  const unknown = files.filter((f) => /no rule/.test(plan([f], real, rust).full ?? ""));
  assert.deepEqual(unknown, [], "add a rule (or a fail-safe glob) for these files in scripts/check/quick.ts");
});

test("without origin/main it cannot tell what changed, which runs the full suite", () => {
  const root = makeTree({ "README.md": "x\n" });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, env: cleanGitEnv() });
  const r = changedPaths(root);
  assert.ok("error" in r && /origin\/main/.test(r.error), JSON.stringify(r));
});

test("fmt-check and lint-check take module names, and refuse one that is not a Rust module", () => {
  assert.deepEqual(workspacesOf(repoRoot, []), ["modules/clerical/Cargo.toml", "modules/earful/Cargo.toml"]);
  assert.deepEqual(workspacesOf(repoRoot, ["earful"]), ["modules/earful/Cargo.toml"]);
  assert.throws(() => workspacesOf(repoRoot, ["herdr-voice"]), /herdr-voice is not a module with a Cargo\.toml/);
});

test("pr-check: docs and records take the quick plan, any code or no change at all the full suite", () => {
  const pr = (paths: string[]) => prPlan(paths, order, rust);
  assert.equal(pr(["README.md", "openspec/changes/x/design.md"]).full, null);
  assert.deepEqual(pr(["modules/earful/supply-chain/audits.toml"]).steps.map((s) => s.step).filter((s) => !text.includes(s)), ["vet-check"]);
  assert.equal(pr(["README.md", "modules/clerical/src/main.rs"]).full, "modules/clerical/src/main.rs is code");
  assert.equal(pr(["scripts/journeys/run.ts"]).full, "scripts/journeys/run.ts is code");
  assert.equal(pr(["justfile"]).full, "justfile changed");
  assert.equal(pr([]).full, "no file changed against origin/main");
});
