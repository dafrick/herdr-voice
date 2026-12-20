// vet-check: cargo vet over each workspace, offline, with a vendored fake crates.io crate standing in for a new
// third-party dependency.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { approvers, auditApprovals, checkVet, copiesThatDiffer } from "./vet.ts";
import { writeTree } from "../lib/fixture.ts";
import { goodTree, manifest } from "../lib/cargo-fixture.ts";

const config = '\n# cargo-vet config file\n\n[cargo-vet]\nversion = "0.10"\n';
const exemption = '\n[[exemptions.thirdparty]]\nversion = "1.0.0"\ncriteria = "safe-to-deploy"\nnotes = "Synthetic crate for a test. Approved by @owner on 2026-12-19; ends 2027-03-19."\n';

/** A repo whose module depends on `thirdparty` 1.0.0 from a vendored crates.io source. */
function treeWithThirdParty(supplyChainConfig: string, supplyChainAudits = "\n# cargo-vet audits file\n\n[audits]\n"): string {
  const root = goodTree();
  writeTree(root, {
    "modules/demo/Cargo.toml": manifest.replace("[workspace]", '[dependencies]\nthirdparty = "1.0.0"\n\n[workspace]'),
    "modules/demo/.cargo/config.toml": '[source.crates-io]\nreplace-with = "vendored"\n\n[source.vendored]\ndirectory = "vendor"\n',
    "modules/demo/vendor/thirdparty/Cargo.toml": '[package]\nname = "thirdparty"\nversion = "1.0.0"\nedition = "2021"\nlicense = "MIT"\n',
    "modules/demo/vendor/thirdparty/src/lib.rs": "",
    "modules/demo/vendor/thirdparty/.cargo-checksum.json": '{"files":{},"package":null}',
    "modules/demo/supply-chain/config.toml": supplyChainConfig,
    "modules/demo/supply-chain/audits.toml": supplyChainAudits,
    "modules/demo/supply-chain/imports.lock": "\n# cargo-vet imports lock\n",
  });
  execFileSync("cargo", ["generate-lockfile", "--offline"], { cwd: join(root, "modules/demo"), stdio: "ignore" });
  return root;
}

const rules = (problems: { file: string; line?: number; rule: string }[]) =>
  problems.map((p) => `${p.file}${p.line ? `:${p.line}` : ""}: ${p.rule}`);

test("passes when every third-party crate has an audit or an exemption with notes, an approver and an end", () => {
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

test("passes on an exemption that ends with an event instead of a date", () => {
  const until = exemption.replace(/ends 2027-03-19\./, "until Earful ships on Windows.");
  assert.deepEqual(rules(checkVet(treeWithThirdParty(config + until), { offline: true })), []);
});

test("fails on an exemption without an approver or an end and names its line", () => {
  for (const notes of [
    "Synthetic crate for a test.",
    "Synthetic crate for a test. Ends 2027-03-19.",
    "Synthetic crate for a test. Approved by @owner on 2026-12-19.",
    "Synthetic crate for a test. Approved by owner on 2026-12-19; ends 2027-03-19.",
    "Synthetic crate for a test. Approved by @owner on 19.12.2026; ends 2027-03-19.",
    "Synthetic crate for a test. Approved by @owner on 2026-12-19; ends soon.",
    "Synthetic crate for a test. Approved by @owner on 2026-12-19; until .",
    "Approved by @owner on 2026-12-19; ends 2027-03-19. Synthetic crate for a test.",
  ]) {
    const problems = checkVet(treeWithThirdParty(config + exemption.replace(/notes = .*\n/, `notes = "${notes}"\n`)), { offline: true });
    assert.deepEqual(rules(problems), ["modules/demo/supply-chain/config.toml:7: vet.exemption-approval"], notes);
    assert.match(problems[0].message, /Approved by @<handle> on <date>; ends <date>\./, notes);
  }
});

test("reads the approver and the end from multi-line notes", () => {
  const multi = exemption.replace(/notes = .*\n/, 'notes = """\nSynthetic crate for a test.\nApproved by @owner on 2026-12-19; ends 2027-03-19.\n"""\n');
  assert.deepEqual(rules(checkVet(treeWithThirdParty(config + multi), { offline: true })), []);
});

test("passes on an exemption whose approval is pending, until the date pending approvals are accepted to", () => {
  for (const end of ["ends 2027-03-19", "until Earful ships on Windows"]) {
    const pending = exemption.replace(/Approved by @owner on 2026-12-19; ends 2027-03-19\./, `Approval pending (@owner); ${end}.`);
    const tree = treeWithThirdParty(config + pending);
    assert.deepEqual(rules(checkVet(tree, { offline: true, today: "2026-12-20", pendingUntil: "2027-01-19" })), [], end);
    assert.deepEqual(rules(checkVet(tree, { offline: true, today: "2027-01-19", pendingUntil: "2027-01-19" })), [], end);
  }
});

test("fails on a pending approval after that date and names its line", () => {
  const pending = exemption.replace(/Approved by @owner on 2026-12-19/, "Approval pending (@owner)");
  const problems = checkVet(treeWithThirdParty(config + pending), { offline: true, today: "2027-01-20", pendingUntil: "2027-01-19" });
  assert.deepEqual(rules(problems), ["modules/demo/supply-chain/config.toml:7: vet.exemption-pending"]);
  assert.match(problems[0].message, /2027-01-19/);
});

test("fails on a pending approval without a handle or an end", () => {
  for (const tail of ["Approval pending (owner); ends 2027-03-19.", "Approval pending (@owner).", "Approval pending; ends 2027-03-19."]) {
    const notes = `Synthetic crate for a test. ${tail}`;
    const problems = checkVet(treeWithThirdParty(config + exemption.replace(/notes = .*\n/, `notes = "${notes}"\n`)), {
      offline: true,
      today: "2026-12-20",
      pendingUntil: "2027-01-19",
    });
    assert.deepEqual(rules(problems), ["modules/demo/supply-chain/config.toml:7: vet.exemption-approval"], tail);
  }
});

const agent = "agentbox agent <agent@agentbox>";
const owner = "@owner <owner@users.noreply.github.com>";
const audit = (who: string, notes: string) =>
  `\n# cargo-vet audits file\n\n[[audits.thirdparty]]\nwho = "${who}"\ncriteria = "safe-to-deploy"\nversion = "1.0.0"\nnotes = "${notes}"\n`;
const pendingNotes = "AI-agent audit (not a human attestation; human review pending). Read it all.";
const check = (who: string, notes: string) => auditApprovals("audits.toml", audit(who, notes), ["owner"]);

test("accepts an audit marked pending, and one a listed approver approved", () => {
  assert.deepEqual(check(agent, pendingNotes), { problems: [], pending: 1 });
  assert.deepEqual(check("Someone Else <someone@example.org>", pendingNotes), { problems: [], pending: 1 });
  assert.deepEqual(check(owner, "AI-agent audit. Read it all."), { problems: [], pending: 0 });
  assert.deepEqual(check(owner, "Read it all."), { problems: [], pending: 0 });
});

test("fails on an unmarked audit whose who is not a listed approver as @handle <email>, and names its line", () => {
  for (const who of [agent, "agentbox <agent@elsewhere>", "Owner <owner@users.noreply.github.com>", "@owner", "@stranger <s@example.org>"]) {
    for (const notes of ["Read it all.", "AI-agent audit. Read it all."]) {
      const { problems } = check(who, notes);
      assert.deepEqual(rules(problems), ["audits.toml:4: vet.audit-approval"], `${who}: ${notes}`);
      assert.match(problems[0].message, /human review pending/, who);
    }
  }
});

test("fails on an audit that names a listed approver but is still marked pending", () => {
  const { problems } = check(owner, pendingNotes);
  assert.deepEqual(rules(problems), ["audits.toml:4: vet.audit-approval"]);
});

test("reads the approvers from CODEOWNERS", () => {
  const root = goodTree();
  writeTree(root, { ".github/CODEOWNERS": "# @commented\n* @owner\n/docs/ @other-one @owner\n" });
  assert.deepEqual(approvers(root).sort(), ["other-one", "owner"]);
});

test("fails on an AI agent's unmarked audit through the whole check", () => {
  const tree = treeWithThirdParty(config, audit(agent, "Read it all."));
  writeTree(tree, { ".github/CODEOWNERS": "* @owner\n" });
  assert.deepEqual(rules(checkVet(tree, { offline: true })), ["modules/demo/supply-chain/audits.toml:4: vet.audit-approval"]);
});

test("passes on a crate whose only audit is pending, and notes how many audits await review", () => {
  const notes: string[] = [];
  const tree = treeWithThirdParty(config, audit(agent, pendingNotes));
  assert.deepEqual(rules(checkVet(tree, { offline: true }, notes)), []);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /^modules\/demo\/supply-chain\/audits\.toml: 1 AI-agent audit awaits a person's review/);
});

test("passes on an audit a code owner approved, through the whole check", () => {
  const tree = treeWithThirdParty(config, audit(owner, "AI-agent audit. Read it all."));
  writeTree(tree, { ".github/CODEOWNERS": "* @owner\n" });
  assert.deepEqual(rules(checkVet(tree, { offline: true })), []);
});

test("a fuzz workspace's copy of a module's record must match it; its own records are its own", () => {
  const module = [
    "[[audits.getrandom]]",
    'who = "Someone <someone@example.org>"',
    'criteria = "safe-to-deploy"',
    'version = "0.2.2"',
    'notes = "Approved by @owner on 2026-12-20."',
    "",
    "[[trusted.serde]]",
    'criteria = "safe-to-deploy"',
    "user-id = 3",
    'start = "2019-03-01"',
    'end = "2027-12-16"',
    "",
  ].join("\n");
  const same = module.replace("[[audits.getrandom]]", "[audits]\n\n[[audits.getrandom]]");
  assert.deepEqual(copiesThatDiffer("fuzz/audits.toml", same, "audits.toml", module), []);
  const own = `${same}\n[[audits.libfuzzer-sys]]\nwho = "x"\ncriteria = "safe-to-run"\nversion = "0.4.7"\n`;
  assert.deepEqual(copiesThatDiffer("fuzz/audits.toml", own, "audits.toml", module), [], "a crate only the fuzz workspace has");
  // The module's audit was approved since; the copy still says it is pending.
  const stale = same.replace("Approved by @owner on 2026-12-20.", "AI-agent audit (not a human attestation; human review pending).");
  const problems = copiesThatDiffer("fuzz/audits.toml", stale, "audits.toml", module);
  assert.equal(problems.length, 1);
  assert.equal(problems[0].rule, "vet.copy-differs");
  assert.match(problems[0].message, /\[\[audits\.getrandom\]\] differs from every \[\[audits\.getrandom\]\] in audits\.toml/);
  const ended = same.replace('end = "2027-12-16"', 'end = "2027-06-16"');
  assert.equal(copiesThatDiffer("fuzz/audits.toml", ended, "audits.toml", module).length, 1, "a trust entry too");
});
