// release-features-check: cargo tree over a fixture crate whose release features do or do not turn on test-mode.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkChangelogs, checkRelease, checkReleasePackages, releasePackages, testOnlyLines } from "./release.ts";
import { makeTree, writeTree } from "../lib/fixture.ts";
import { goodTree, manifest } from "../lib/cargo-fixture.ts";

/** A repo whose `demo` crate has a `test-mode` and a `vulkan` feature, with `features` as its feature table. */
function treeWith(features: string): string {
  const root = goodTree();
  writeTree(root, { "modules/demo/Cargo.toml": manifest.replace("[workspace]", `[features]\n${features}\n[workspace]`) });
  return root;
}

const opts = { manifest: "modules/demo/Cargo.toml", pkg: "demo" };
const rules = (problems: { rule: string }[]) => problems.map((p) => p.rule);

test("passes when no release feature set turns on test-mode", () => {
  const root = treeWith('default = []\nvulkan = []\ntest-mode = []\n');
  assert.deepEqual(rules(checkRelease(root, opts)), []);
});

test("fails when the default features include test-mode", () => {
  const root = treeWith('default = ["test-mode"]\nvulkan = []\ntest-mode = []\n');
  const problems = checkRelease(root, opts);
  assert.deepEqual(rules(problems), ["release.test-mode", "release.test-mode"]);
  assert.match(problems[0].message, /default features/);
  assert.match(problems[0].message, /test-mode/);
});

test("fails when a release feature pulls test-mode in", () => {
  const root = treeWith('default = []\nvulkan = ["test-mode"]\ntest-mode = []\n');
  const problems = checkRelease(root, opts);
  assert.deepEqual(rules(problems), ["release.test-mode"]);
  assert.match(problems[0].message, /vulkan/);
});

test("fails when cargo tree cannot resolve a feature set", () => {
  const root = treeWith("test-mode = []\n");
  assert.deepEqual(rules(checkRelease(root, opts)), ["release.tree"]);
});

test("checks the engine worker's package as well as the service's", () => {
  assert.deepEqual(
    releasePackages.map((p) => p.pkg),
    ["earful", "earful-transcribe"],
  );
  // The service has no `vulkan` feature (it links no engine, isolate-speech-engine task 4.4); the worker has.
  assert.deepEqual(releasePackages.map((p) => p.featureSets), [[[]], [[], ["vulkan"]]]);
  // Each package with its own feature sets: a problem in any of them is reported, naming the package.
  const root = treeWith('default = ["test-mode"]\nvulkan = []\ntest-mode = []\n');
  const problems = checkReleasePackages(root, "modules/demo/Cargo.toml", [{ pkg: "demo", featureSets: [[]] }]);
  assert.deepEqual(rules(problems), ["release.test-mode"]);
  assert.match(problems[0].message, /of demo/);
  const clean = treeWith('default = []\nvulkan = []\ntest-mode = []\n');
  assert.deepEqual(checkReleasePackages(clean, "modules/demo/Cargo.toml", [{ pkg: "demo", featureSets: [[], ["vulkan"]] }]), []);
});

test("finds the feature, the WAV reader and the test script's crate in tree output", () => {
  const tree = 'earful v0.0.0 (/x)\nearful feature "default" (command-line)\nearful feature "test-mode" (command-line)\nhound v3.5.1\nhound feature "default"\nearful-script v0.1.2 (/x/crates/earful-script)\nserde v1.0.0\n';
  assert.deepEqual(testOnlyLines(tree), ['earful feature "test-mode" (command-line)', "hound v3.5.1", "earful-script v0.1.2 (/x/crates/earful-script)"]);
  assert.deepEqual(testOnlyLines("serde v1.0.0\nshound v1.0.0\nmy-earful-script v1.0.0\n"), []);
});

// A module whose version is not 0.0.0 needs release notes: its change log's `## <version>` section.
const changelogTree = (earful: string, mod: string, files: Record<string, string> = {}) =>
  makeTree({
    "modules/earful/Cargo.toml": `[workspace.package]\nversion = "${earful}"\n`,
    "modules/herdr-voice/mod/mod.json": JSON.stringify({ version: mod }),
    ...files,
  });

test("a version other than 0.0.0 needs a non-empty change log section", () => {
  assert.deepEqual(rules(checkChangelogs(changelogTree("0.0.0", "0.0.0"))), []);
  const ok = changelogTree("0.1.0-rc.1", "0.0.0", { "modules/earful/CHANGELOG.md": "# Change log\n\n## 0.1.0-rc.1\n\nFirst.\n" });
  assert.deepEqual(rules(checkChangelogs(ok)), []);
  const missing = checkChangelogs(changelogTree("0.1.0-rc.1", "0.0.0"));
  assert.deepEqual(rules(missing), ["release.changelog"]);
  assert.match(missing[0].message, /modules\/earful\/CHANGELOG.md has no "## 0.1.0-rc.1" section/);
  const other = changelogTree("0.1.0-rc.1", "0.0.0", { "modules/earful/CHANGELOG.md": "## 0.1.0\n\nx\n\n## 0.1.0-rc.1\n\n\n" });
  assert.deepEqual(rules(checkChangelogs(other)), ["release.changelog"], "an empty section does not count");
});

test("the version's section may not keep a placeholder in its prose; code may", () => {
  const log = (body: string) => changelogTree("0.1.0-rc.1", "0.0.0", { "modules/earful/CHANGELOG.md": `## 0.1.0-rc.1\n\n${body}\n` });
  const placeholder = checkChangelogs(log("Needs herdr-app <tested version>, from https://herdr.dev."));
  assert.deepEqual(rules(placeholder), ["release.changelog"]);
  assert.match(placeholder[0].message, /"## 0\.1\.0-rc\.1" still has the placeholder <tested version>/);
  assert.deepEqual(rules(checkChangelogs(log("Run `tar -xzf earful-<version>.tar.gz`.\n\n```sh\ngh attestation verify earful-0.1.0-rc.1-linux-<arch>.tar.gz\n```\n\nSee <https://herdr.dev>."))), []);
});

test("a missing section says to rename an Unreleased one", () => {
  const problems = checkChangelogs(changelogTree("0.2.0", "0.0.0", { "modules/earful/CHANGELOG.md": "## Unreleased\n\nNew.\n\n## 0.1.0\n\nOld.\n" }));
  assert.deepEqual(rules(problems), ["release.changelog"]);
  assert.match(problems[0].message, /rename "## Unreleased" to "## 0\.2\.0"/);
});

test("the mod's version is checked the same way", () => {
  const root = changelogTree("0.0.0", "0.2.0");
  const problems = checkChangelogs(root);
  assert.deepEqual(rules(problems), ["release.changelog"]);
  assert.match(problems[0].message, /modules\/herdr-voice\/CHANGELOG.md has no "## 0.2.0" section/);
});
