// vet-check: cargo vet over each workspace, offline, with a vendored fake crates.io crate standing in for a new
// third-party dependency.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { checkVet } from "./vet.ts";
import { writeTree } from "../lib/fixture.ts";
import { goodTree, manifest } from "../lib/cargo-fixture.ts";

const config = '\n# cargo-vet config file\n\n[cargo-vet]\nversion = "0.10"\n';
const exemption = '\n[[exemptions.thirdparty]]\nversion = "1.0.0"\ncriteria = "safe-to-deploy"\nnotes = "Synthetic crate for a test."\n';

/** A repo whose module depends on `thirdparty` 1.0.0 from a vendored crates.io source. */
function treeWithThirdParty(supplyChainConfig: string): string {
  const root = goodTree();
  writeTree(root, {
    "modules/demo/Cargo.toml": manifest.replace("[workspace]", '[dependencies]\nthirdparty = "1.0.0"\n\n[workspace]'),
    "modules/demo/.cargo/config.toml": '[source.crates-io]\nreplace-with = "vendored"\n\n[source.vendored]\ndirectory = "vendor"\n',
    "modules/demo/vendor/thirdparty/Cargo.toml": '[package]\nname = "thirdparty"\nversion = "1.0.0"\nedition = "2021"\nlicense = "MIT"\n',
    "modules/demo/vendor/thirdparty/src/lib.rs": "",
    "modules/demo/vendor/thirdparty/.cargo-checksum.json": '{"files":{},"package":null}',
    "modules/demo/supply-chain/config.toml": supplyChainConfig,
    "modules/demo/supply-chain/audits.toml": "\n# cargo-vet audits file\n\n[audits]\n",
    "modules/demo/supply-chain/imports.lock": "\n# cargo-vet imports lock\n",
  });
  execFileSync("cargo", ["generate-lockfile", "--offline"], { cwd: join(root, "modules/demo"), stdio: "ignore" });
  return root;
}

const rules = (problems: { file: string; line?: number; rule: string }[]) =>
  problems.map((p) => `${p.file}${p.line ? `:${p.line}` : ""}: ${p.rule}`);

test("passes when every third-party crate has an audit or an exemption with notes", () => {
  assert.deepEqual(rules(checkVet(treeWithThirdParty(config + exemption), { offline: true })), []);
});

test("fails on a new crate with no audit or exemption and names it", () => {
  const problems = checkVet(treeWithThirdParty(config), { offline: true });
  assert.deepEqual(rules(problems), ["modules/demo/Cargo.toml: vet.unvetted"]);
  assert.match(problems[0].output ?? "", /thirdparty/);
});

test("fails on an exemption without notes and names its line", () => {
  const problems = checkVet(treeWithThirdParty(config + exemption.replace(/notes = .*\n/, "")), { offline: true });
  assert.deepEqual(rules(problems), ["modules/demo/supply-chain/config.toml:7: vet.exemption-reason"]);
});

test("fails on a workspace without a supply-chain folder", () => {
  const root = goodTree();
  assert.deepEqual(rules(checkVet(root, { offline: true })), ["modules/demo/supply-chain/config.toml: vet.missing"]);
});

test("fails on an exemption with empty notes", () => {
  for (const empty of ['notes = ""', "notes = '  '", 'notes = """\n"""']) {
    const problems = checkVet(treeWithThirdParty(config + exemption.replace(/notes = .*\n/, `${empty}\n`)), { offline: true });
    assert.ok(rules(problems).includes("modules/demo/supply-chain/config.toml:7: vet.exemption-reason"), empty);
  }
});
