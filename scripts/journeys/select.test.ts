import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { cleanGitEnv, makeTree, writeTree } from "../lib/fixture.ts";
import { changedFiles, describeSelection, select, selectChanged } from "./select.ts";
import type { Change, Selection } from "./select.ts";

const projects = [
  { name: "journey-sample", testDir: "scripts/journeys/sample/tests/journeys" },
  { name: "herdr-voice", testDir: "modules/herdr-voice/tests/journeys" },
];

/** A change with fixed content before and after; null is "not there". */
function change(path: string, before: string | null = "x", after: string | null = "x"): Change {
  return { path, before: () => before, after: () => after };
}

/** What a selection runs, in short: "all", "smoke", and the journey files, each with the file that selected it. */
function short(s: Selection): string[] {
  return [
    ...(s.all ? [`all <- ${s.all}`] : []),
    ...(s.smoke ? [`smoke <- ${s.smoke}`] : []),
    ...[...s.journeys].map(([j, why]) => `${j} <- ${why}`),
  ];
}

const run = (...changes: Change[]) => short(select(changes, { projects, read: () => null }));

test("docs, specs, decisions and the tools the journeys do not use run nothing", () => {
  for (const f of [
    "CONTRIBUTING.md", "modules/herdr-voice/README.md", "docs/adrs/0021-journeys-as-tests-storyboards-from-ci.md",
    "docs/architecture.md", "openspec/changes/x/tasks.md", "LICENSE", "modules/earful/CODEOWNERS",
    "modules/clerical/src/main.rs", "scripts/check/docs.ts", "scripts/adr.ts", "scripts/release.ts", "scripts/notices.ts",
    "scripts/protocol-needs.ts", "scripts/model-cache.ts", "scripts/codeowners.ts", "scripts/journeys/lib/output.test.ts",
    "modules/herdr-voice/tests/unit/rpc.test.ts", "modules/earful/tests/models/main.rs",
    "modules/earful/crates/earful/tests/sessions.rs", "modules/earful/crates/earful/src/session/tests.rs",
    "modules/earful/supply-chain/audits.toml", "modules/earful/about.toml", "modules/earful/THIRD-PARTY-NOTICES",
    ".github/workflows/codeql.yml", ".github/workflows/earful-release.yml",
    "gallery/herdr-voice/RECIPE.md", "gallery/herdr-voice/mods/herdr-voice/main.js", "gallery/herdr-voice/preview.png",
  ]) assert.deepEqual(run(change(f)), [], f);
});

test("root docs/ only: a module's demo GIF runs every journey", () => {
  assert.deepEqual(run(change("modules/herdr-voice/docs/demo.gif")), ["all <- modules/herdr-voice/docs/demo.gif"]);
});

test("a file no list names runs every journey", () => {
  assert.deepEqual(run(change("scripts/lib/tools.ts")), ["all <- scripts/lib/tools.ts"]);
  assert.deepEqual(run(change(".github/workflows/ci.yml")), ["all <- .github/workflows/ci.yml"]);
  assert.deepEqual(run(change("modules/herdr-voice/tests/journeys/helpers.ts")), ["all <- modules/herdr-voice/tests/journeys/helpers.ts"]);
});

test("a mod file runs every journey", () => {
  assert.deepEqual(run(change("modules/herdr-voice/mod/lib/rpc.js")), ["all <- modules/herdr-voice/mod/lib/rpc.js"]);
});

test("a journey file alone runs that journey; the runner's sample is a journey too", () => {
  const paste = "modules/herdr-voice/tests/journeys/paste.journey.ts";
  assert.deepEqual(run(change(paste)), [`${paste} <- ${paste}`]);
  assert.deepEqual(run(change(paste, null, "new")), [`${paste} <- ${paste}`]);
  const sample = "scripts/journeys/sample/tests/journeys/sample.journey.ts";
  assert.deepEqual(run(change(sample)), [`${sample} <- ${sample}`]);
});

test("a deleted journey file runs nothing, so Playwright is never asked for it", () => {
  assert.deepEqual(run(change("modules/herdr-voice/tests/journeys/limits.journey.ts", "old", null)), []);
});

test("real-audio journeys are never selected", () => {
  assert.deepEqual(run(change("modules/herdr-voice/tests/journeys/setup.real.journey.ts")), []);
});

test("Earful code runs the smoke set", () => {
  for (const f of ["modules/earful/crates/earful/src/session/run.rs", "modules/earful/Cargo.lock", "modules/earful/clients/ts/client.ts"]) {
    assert.deepEqual(run(change(f)), [`smoke <- ${f}`], f);
  }
});

test("Earful's protocol, its test-mode build and the crate that defines the feature run every journey", () => {
  for (const f of [
    "modules/earful/schema/earful.openrpc.json", "modules/earful/crates/earful-proto/src/lib.rs",
    "modules/earful/justfile", "modules/earful/crates/earful/Cargo.toml",
  ]) assert.deepEqual(run(change(f)), [`all <- ${f}`], f);
});

test("a file that gains or loses test-mode code runs every journey", () => {
  const f = "modules/earful/crates/earful/src/models/download.rs";
  const gated = '#[cfg(feature = "test-mode")]\nfn fake() {}\n';
  assert.deepEqual(run(change(f, "fn real() {}\n", gated)), [`all <- ${f}`]);
  assert.deepEqual(run(change(f, gated, "fn real() {}\n")), [`all <- ${f}`]);
  assert.deepEqual(run(change(f, `${gated}// more`, gated)), [`all <- ${f}`]);
  assert.deepEqual(run(change(f, "fn real() {}\n", "fn real() { }\n")), [`smoke <- ${f}`]);
});

test("a module that only test-mode builds have (declared under the feature in its parent) runs every journey", () => {
  const parents: Record<string, string> = {
    "modules/earful/crates/earful/src/session/mod.rs": 'mod run;\n#[cfg(feature = "test-mode")]\npub mod testmode;\n',
    "modules/earful/crates/earful/src/audio/mod.rs": 'pub mod resample;\n#[cfg(any(test, feature = "test-mode"))]\nmod test_source;\n',
  };
  const s = (path: string) => short(select([change(path)], { projects, read: (p) => parents[p] ?? null }));
  assert.deepEqual(s("modules/earful/crates/earful/src/session/testmode.rs"), ["all <- modules/earful/crates/earful/src/session/testmode.rs"]);
  assert.deepEqual(s("modules/earful/crates/earful/src/audio/test_source.rs"), ["all <- modules/earful/crates/earful/src/audio/test_source.rs"]);
  assert.deepEqual(s("modules/earful/crates/earful/src/session/run.rs"), ["smoke <- modules/earful/crates/earful/src/session/run.rs"]);
  assert.deepEqual(s("modules/earful/crates/earful/src/audio/resample.rs"), ["smoke <- modules/earful/crates/earful/src/audio/resample.rs"]);
});

test("a module nested inside a test-mode module runs every journey, however deep", () => {
  const parents: Record<string, string> = {
    "modules/earful/crates/earful/src/session/mod.rs": 'mod run;\n#[cfg(feature = "test-mode")]\npub mod testmode;\n',
    "modules/earful/crates/earful/src/session/testmode/mod.rs": "mod log;\nmod deep;\n",
    "modules/earful/crates/earful/src/session/testmode/deep/mod.rs": "mod inner;\n",
  };
  const s = (path: string) => short(select([change(path)], { projects, read: (p) => parents[p] ?? null }));
  for (const f of ["session/testmode/log.rs", "session/testmode/deep/inner.rs", "session/testmode/mod.rs"]) {
    const path = `modules/earful/crates/earful/src/${f}`;
    assert.deepEqual(s(path), [`all <- ${path}`], f);
  }
  assert.deepEqual(s("modules/earful/crates/earful/src/session/run.rs"), ["smoke <- modules/earful/crates/earful/src/session/run.rs"]);
});

test("nothing in a mod's shipped folder is on the run-nothing list, Markdown included", () => {
  for (const f of ["modules/herdr-voice/mod/help.md", "modules/herdr-voice/mod/LICENSE", "scripts/journeys/sample/mod/notes.md"]) {
    assert.deepEqual(run(change(f)), [`all <- ${f}`], f);
  }
  assert.deepEqual(run(change("modules/herdr-voice/README.md")), []);
});

test("a move from the mod to docs/ runs every journey: both sides count", () => {
  assert.deepEqual(run(change("modules/herdr-voice/mod/lib/footer.js", "x", null), change("docs/footer.js", null, "x")), [
    "all <- modules/herdr-voice/mod/lib/footer.js",
  ]);
});

test("several files: the union, each target named by the first file that selected it", () => {
  const paste = "modules/herdr-voice/tests/journeys/paste.journey.ts";
  const dictate = "modules/herdr-voice/tests/journeys/dictate.journey.ts";
  assert.deepEqual(run(change("README.md"), change(paste), change("modules/earful/src/x.rs"), change(dictate)), [
    "smoke <- modules/earful/src/x.rs", `${dictate} <- ${dictate}`, `${paste} <- ${paste}`,
  ]);
  assert.deepEqual(run(change(paste), change("modules/herdr-voice/mod/main.js")), ["all <- modules/herdr-voice/mod/main.js"]);
});

test("the selection is printed with the reason for each part", () => {
  const paste = "modules/herdr-voice/tests/journeys/paste.journey.ts";
  assert.match(describeSelection(select([change("README.md")], { projects, read: () => null })), /no journey selected/);
  assert.match(describeSelection(select([change(paste)], { projects, read: () => null })), /paste\.journey\.ts \(it changed\)/);
  assert.match(describeSelection(select([change("modules/earful/src/x.rs")], { projects, read: () => null })), /the @smoke paths \(modules\/earful\/src\/x\.rs changed\)/);
});

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    encoding: "utf8",
    env: cleanGitEnv(),
  });
}

/** A repo whose `origin/main` is its first commit, on a branch with one more commit. */
function repoWithMain(): string {
  const origin = makeTree({ "README.md": "# Fixture\n", "modules/m/mod/a.js": "a\n", "modules/m/mod/b.js": "b\n" });
  git(origin, "init", "-q", "-b", "main");
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "first");
  const root = makeTree({});
  git(root, "clone", "-q", `file://${origin}`, ".");
  git(root, "checkout", "-q", "-b", "work");
  writeTree(root, { "modules/m/mod/b.js": "b2\n" });
  git(root, "commit", "-q", "-am", "change b");
  return root;
}

test("changed files: the diff from the merge base with origin/main, the working tree and untracked files", () => {
  const root = repoWithMain();
  writeTree(root, { "README.md": "# Edited\n", "new.txt": "new\n" });
  const r = changedFiles(root);
  assert.ok("files" in r, JSON.stringify(r));
  assert.deepEqual(r.files.map((c) => c.path), ["README.md", "modules/m/mod/b.js", "new.txt"]);
  const b = r.files.find((c) => c.path === "modules/m/mod/b.js")!;
  assert.equal(b.before(), "b\n");
  assert.equal(b.after(), "b2\n");
  assert.equal(r.files.find((c) => c.path === "new.txt")!.before(), null);
});

test("changed files: a rename lists both sides, the old one as gone", () => {
  const root = repoWithMain();
  mkdirSync(join(root, "docs"));
  git(root, "mv", "modules/m/mod/a.js", "docs/a.js");
  git(root, "commit", "-q", "-m", "move a");
  const r = changedFiles(root);
  assert.ok("files" in r, JSON.stringify(r));
  assert.deepEqual(r.files.map((c) => c.path), ["docs/a.js", "modules/m/mod/a.js", "modules/m/mod/b.js"]);
  const old = r.files.find((c) => c.path === "modules/m/mod/a.js")!;
  assert.equal(old.before(), "a\n");
  assert.equal(old.after(), null);
});

test("when git cannot say what changed: everything runs locally with the reason, and in CI it is an error", () => {
  const noMain = makeTree({ "README.md": "x\n" });
  git(noMain, "init", "-q", "-b", "main");
  git(noMain, "add", ".");
  git(noMain, "commit", "-q", "-m", "first");
  const local = selectChanged(noMain, { projects, read: () => null }, {});
  assert.match(local.all!, /origin\/main/);
  assert.throws(() => selectChanged(noMain, { projects, read: () => null }, { CI: "true" }), /cannot find the merge base with origin\/main/);
  const notRepo = makeTree({ "README.md": "x\n" });
  assert.match(selectChanged(notRepo, { projects, read: () => null }, {}).all!, /git/);
});

test("a shallow checkout has no merge base: an error in CI", () => {
  const root = repoWithMain();
  git(root, "push", "-q", "origin", "work");
  const shallow = makeTree({});
  git(shallow, "clone", "-q", "--depth", "1", "--branch", "work", `file://${root}/.git`, ".");
  git(shallow, "fetch", "-q", "--depth", "1", "origin", "main:refs/remotes/origin/main");
  assert.throws(() => selectChanged(shallow, { projects, read: () => null }, { CI: "1" }), /cannot find the merge base/);
});

test("a journey file that has or had a @smoke tag also selects the smoke set, so removing a tag runs the coverage check", () => {
  const settings = "modules/herdr-voice/tests/journeys/settings.journey.ts";
  const tagged = 'test("Buttons say they worked", { tag: "@smoke" }, async () => {});\n';
  const untagged = 'test("Buttons say they worked", async () => {});\n';
  assert.deepEqual(run(change(settings, tagged, untagged)), [`smoke <- ${settings}`, `${settings} <- ${settings}`]);
  assert.deepEqual(run(change(settings, untagged, tagged)), [`smoke <- ${settings}`, `${settings} <- ${settings}`]);
  assert.deepEqual(run(change(settings, untagged, untagged)), [`${settings} <- ${settings}`]);
  // A deleted journey that had tagged paths: nothing of it runs, but the smoke set does.
  assert.deepEqual(run(change(settings, tagged, null)), [`smoke <- ${settings}`]);
});
