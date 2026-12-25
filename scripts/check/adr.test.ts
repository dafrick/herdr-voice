import { test } from "node:test";
import assert from "node:assert/strict";
import { checkAdrs, forReview, parseAdr, scopeCovers } from "./adr.ts";
import { makeTree, writeTree } from "../lib/fixture.ts";

const recipes = ["adr-check", "docs-check", "test"];

interface Opts {
  number?: string;
  title?: string;
  status?: string;
  date?: string;
  authors?: string;
  scope?: string;
  supersedes?: string;
  overrides?: string;
  enforced?: string;
  summary?: string;
  sections?: string[];
  facts?: string[];
  body?: string;
}

const sectionNames = ["Summary", "Context", "Options considered", "Decision", "Consequences", "Links"];
const goodSummary =
  "In the context of a test, facing a need, we decided to do a thing and not another, to achieve a result, " +
  "accepting a cost.";

/** Writes an ADR as Markdown; every field can be replaced to build a failing example. */
function adr(o: Opts = {}): string {
  const number = o.number ?? "0000";
  const facts = o.facts ?? [
    `- Status: ${o.status ?? "Accepted"}`,
    `- Date: ${o.date ?? "2026-12-15"}`,
    `- Authors: ${o.authors ?? "@dafrick"}`,
    `- Scope: ${o.scope ?? "`**`"}`,
    "- Change: add-repo-foundation",
    `- Supersedes: ${o.supersedes ?? "none"}`,
    `- Overrides: ${o.overrides ?? "none"}`,
    `- Enforced by: ${o.enforced ?? "`adr-check`, review"}`,
  ];
  const sections = (o.sections ?? sectionNames).map((s) =>
    s === "Summary" ? `## Summary\n\n${o.summary ?? goodSummary}\n` : `## ${s}\n\nText.\n`,
  );
  return `# ${number}. ${o.title ?? "Do a thing"}\n\n${facts.join("\n")}\n\n${sections.join("\n")}${o.body ?? ""}`;
}

function tree(adrs: Record<string, string>): string {
  return makeTree({
    "docs/adrs/template.md": "# NNNN. <Decision>\n",
    "modules/earful/src/lib.rs": "",
    "modules/herdr-voice/mod/main.js": "",
    ...Object.fromEntries(Object.entries(adrs).map(([f, t]) => [`docs/adrs/${f}`, t])),
  });
}

/** The rules broken by a single ADR, as `line: rule`. */
function rulesFor(text: string, file = "0000-do-a-thing.md"): string[] {
  return checkAdrs(tree({ [file]: text }), recipes).map((p) => `${p.line ?? ""}: ${p.rule}`);
}

test("a well-formed record passes", () => {
  assert.deepEqual(checkAdrs(tree({ "0000-do-a-thing.md": adr() }), recipes), []);
});

test("parses the title, fact lines and summary", () => {
  const parsed = parseAdr("0000-do-a-thing.md", adr());
  assert.equal(parsed.number, "0000");
  assert.equal(parsed.title, "Do a thing");
  assert.equal(parsed.facts.get("Status")?.value, "Accepted");
  assert.equal(parsed.summary, goodSummary);
});

test("missing Summary section fails and names the ADR", () => {
  const problems = checkAdrs(tree({ "0000-do-a-thing.md": adr({ sections: sectionNames.slice(1) }) }), recipes);
  assert.deepEqual(problems.map((p) => `${p.file}: ${p.rule}`), ["docs/adrs/0000-do-a-thing.md: adr.sections"]);
});

test("sections out of order fail", () => {
  const sections = ["Summary", "Context", "Decision", "Options considered", "Consequences", "Links"];
  assert.deepEqual(rulesFor(adr({ sections })), [": adr.sections"]);
});

test("a missing fact line fails", () => {
  const facts = adr().split("\n").filter((l) => !l.startsWith("- Overrides:")).join("\n");
  assert.deepEqual(rulesFor(facts), [": adr.fact-lines"]);
});

test("fact lines out of order fail", () => {
  const facts = [
    "- Date: 2026-12-15",
    "- Status: Accepted",
    "- Authors: @dafrick",
    "- Scope: `**`",
    "- Change: none",
    "- Supersedes: none",
    "- Overrides: none",
    "- Enforced by: review",
  ];
  assert.deepEqual(rulesFor(adr({ facts })), [": adr.fact-lines"]);
});

test("a file name that does not match the number fails", () => {
  assert.deepEqual(rulesFor(adr({ number: "0001" }), "0000-do-a-thing.md"), ["1: adr.file-name"]);
  assert.deepEqual(rulesFor(adr(), "0000_do_a_thing.md"), ["1: adr.file-name"]);
});

test("a summary of two sentences fails", () => {
  assert.deepEqual(rulesFor(adr({ summary: `${goodSummary} It is good.` })), ["14: adr.summary-sentence"]);
});

test("a summary of 130 words fails and names the ADR", () => {
  const summary = `In the context of ${"many words ".repeat(62)}we decided.`;
  const problems = checkAdrs(tree({ "0000-do-a-thing.md": adr({ summary }) }), recipes);
  assert.deepEqual(problems.map((p) => `${p.file}: ${p.rule}`), ["docs/adrs/0000-do-a-thing.md: adr.summary-length"]);
  assert.match(problems[0].message, /130 words/);
});

test("an unknown status fails", () => {
  assert.deepEqual(rulesFor(adr({ status: "Done" })), ["3: adr.status"]);
});

test("a Proposed record fails", () => {
  const problems = checkAdrs(tree({ "0000-do-a-thing.md": adr({ status: "Proposed" }) }), recipes);
  assert.deepEqual(problems.map((p) => p.rule), ["adr.proposed"]);
  assert.match(problems[0].message, /Accepted or Rejected/);
});

test("for review (--allow-proposed), a Proposed record is a note, not a problem; every other finding stays", () => {
  const problems = checkAdrs(tree({ "0000-do-a-thing.md": adr({ status: "Proposed", authors: "Claude" }) }), recipes);
  const review = forReview(problems);
  assert.deepEqual(review.notes.map((p) => p.rule), ["adr.proposed"]);
  assert.deepEqual(review.problems.map((p) => p.rule), problems.map((p) => p.rule).filter((r) => r !== "adr.proposed"));
  assert.ok(review.problems.length > 0, "the Authors finding still fails");
});

test("Rejected and Deprecated are valid statuses", () => {
  assert.deepEqual(rulesFor(adr({ status: "Rejected" })), []);
  assert.deepEqual(rulesFor(adr({ status: "Deprecated" })), []);
});

test("an invalid date fails", () => {
  assert.deepEqual(rulesFor(adr({ date: "15.12.2026" })), ["4: adr.date"]);
});

test("an agent as author fails and names the Authors line", () => {
  for (const authors of ["Claude", "@claude", "@dafrick, @copilot", "@renovate[bot]", "dafrick"]) {
    const problems = checkAdrs(tree({ "0000-do-a-thing.md": adr({ authors }) }), recipes);
    assert.deepEqual(problems.map((p) => `${p.file}:${p.line}: ${p.rule}`), ["docs/adrs/0000-do-a-thing.md:5: adr.authors"], authors);
  }
});

test("several handles pass", () => {
  assert.deepEqual(rulesFor(adr({ authors: "@dafrick, @some-one" })), []);
});

test("Enforced by naming a check that does not exist fails", () => {
  assert.deepEqual(rulesFor(adr({ enforced: "`lint-check`, review" })), ["10: adr.enforced-by"]);
  assert.deepEqual(rulesFor(adr({ enforced: "lint, review" })), ["10: adr.enforced-by"]);
  assert.deepEqual(rulesFor(adr({ enforced: "" })), ["10: adr.enforced-by"]);
  assert.deepEqual(rulesFor(adr({ enforced: "review" })), []);
});

test("a scope that matches no file fails", () => {
  assert.deepEqual(rulesFor(adr({ scope: "`modules/missing/**`" })), ["6: adr.scope"]);
  assert.deepEqual(rulesFor(adr({ scope: "modules/earful/**" })), ["6: adr.scope"]);
  assert.deepEqual(rulesFor(adr({ scope: "`modules/earful/**`, `modules/herdr-voice/**`" })), []);
});

test("a broken link fails", () => {
  assert.deepEqual(rulesFor(adr({ body: "\n- [gone](0099-gone.md)\n" })), ["36: adr.broken-link"]);
});

test("Supersedes and Superseded by must match", () => {
  const ok = tree({
    "0000-old.md": adr({ number: "0000", title: "Old", status: "Superseded by [0001](0001-new.md)" }),
    "0001-new.md": adr({ number: "0001", title: "New", supersedes: "[0000](0000-old.md)" }),
  });
  assert.deepEqual(checkAdrs(ok, recipes), []);

  const oldNotMarked = tree({
    "0000-old.md": adr({ number: "0000", title: "Old" }),
    "0001-new.md": adr({ number: "0001", title: "New", supersedes: "[0000](0000-old.md)" }),
  });
  assert.deepEqual(checkAdrs(oldNotMarked, recipes).map((p) => `${p.file}: ${p.rule}`), [
    "docs/adrs/0001-new.md: adr.supersedes",
  ]);

  const newNotListing = tree({
    "0000-old.md": adr({ number: "0000", title: "Old", status: "Superseded by [0001](0001-new.md)" }),
    "0001-new.md": adr({ number: "0001", title: "New" }),
  });
  assert.deepEqual(checkAdrs(newNotListing, recipes).map((p) => `${p.file}: ${p.rule}`), [
    "docs/adrs/0000-old.md: adr.supersedes",
  ]);
});

test("Overrides must point to a broader record, and the failure names both", () => {
  const mod = tree({
    "0000-mod.md": adr({ number: "0000", title: "Mod", scope: "`modules/herdr-voice/**`" }),
    "0001-earful.md": adr({
      number: "0001",
      title: "Earful",
      scope: "`modules/earful/**`",
      overrides: "[0000](0000-mod.md)",
    }),
  });
  const problems = checkAdrs(mod, recipes);
  assert.deepEqual(problems.map((p) => `${p.file}: ${p.rule}`), ["docs/adrs/0001-earful.md: adr.overrides"]);
  assert.match(problems[0].message, /0000/);
  assert.match(problems[0].message, /0001/);

  const broader = tree({
    "0000-all.md": adr({ number: "0000", title: "All", scope: "`**`" }),
    "0001-earful.md": adr({ number: "0001", title: "Earful", scope: "`modules/earful/**`", overrides: "[0000](0000-all.md)" }),
  });
  assert.deepEqual(checkAdrs(broader, recipes), []);
});

test("scopeCovers compares globs by prefix", () => {
  assert.ok(scopeCovers(["**"], ["modules/earful/**"]));
  assert.ok(scopeCovers(["modules/**"], ["modules/earful/**", "modules/herdr-voice/mod/main.js"]));
  assert.ok(!scopeCovers(["modules/earful/**"], ["modules/herdr-voice/**"]));
  assert.ok(!scopeCovers(["modules/earful/**"], ["**"]));
});

test("two records with the same number fail", () => {
  const dup = tree({
    "0000-a.md": adr({ number: "0000", title: "A" }),
    "0000-b.md": adr({ number: "0000", title: "B" }),
  });
  assert.deepEqual(checkAdrs(dup, recipes).map((p) => p.rule), ["adr.number-unique"]);
});

test("template.md is not checked", () => {
  const root = tree({ "0000-do-a-thing.md": adr() });
  writeTree(root, { "docs/adrs/template.md": "anything\n" });
  assert.deepEqual(checkAdrs(root, recipes), []);
});

test("Enforced by may name a check planned in an open change's unchecked task", () => {
  const root = tree({ "0000-do-a-thing.md": adr({ enforced: "`lint-check`, review" }) });
  writeTree(root, { "openspec/changes/add-x/tasks.md": "- [x] 1.1 Done\n- [ ] 1.2 Add `lint-check` (clippy)\n" });
  assert.deepEqual(checkAdrs(root, recipes), []);
});

test("a check named only in a ticked task is not planned", () => {
  const root = tree({ "0000-do-a-thing.md": adr({ enforced: "`lint-check`, review" }) });
  writeTree(root, { "openspec/changes/add-x/tasks.md": "- [x] 1.2 Add `lint-check`\n" });
  assert.deepEqual(checkAdrs(root, recipes).map((p) => p.rule), ["adr.enforced-by"]);
});

test("a check named only in an archived change is not planned", () => {
  const root = tree({ "0000-do-a-thing.md": adr({ enforced: "`lint-check`, review" }) });
  writeTree(root, { "openspec/changes/archive/2026-01-01-add-x/tasks.md": "- [ ] 1.2 Add `lint-check`\n" });
  assert.deepEqual(checkAdrs(root, recipes).map((p) => p.rule), ["adr.enforced-by"]);
});

test("a planned name must match as a whole word", () => {
  const root = tree({ "0000-do-a-thing.md": adr({ enforced: "`lint-check`, review" }) });
  writeTree(root, { "openspec/changes/add-x/tasks.md": "- [ ] 1.2 Add `lint-check-all`\n" });
  assert.deepEqual(checkAdrs(root, recipes).map((p) => p.rule), ["adr.enforced-by"]);
});

test("an empty summary fails", () => {
  const problems = checkAdrs(tree({ "0000-do-a-thing.md": adr({ summary: "" }) }), recipes);
  assert.deepEqual(problems.map((p) => p.rule), ["adr.summary-sentence"]);
  assert.match(problems[0].message, /empty/);
});

test("Enforced by names must be review, test or end in -check", () => {
  const root = tree({ "0000-do-a-thing.md": adr({ enforced: "`layout`, review" }) });
  writeTree(root, { "openspec/changes/add-x/tasks.md": "- [ ] 7.7 Call `layout` and layout.set\n" });
  assert.deepEqual(checkAdrs(root, [...recipes, "layout"]).map((p) => p.rule), ["adr.enforced-by"]);
  assert.deepEqual(rulesFor(adr({ enforced: "`test`, review" })), []);
});

test("a planned check must appear backticked in an unchecked task", () => {
  const root = tree({ "0000-do-a-thing.md": adr({ enforced: "`lint-check`, review" }) });
  writeTree(root, { "openspec/changes/add-x/tasks.md": "- [ ] 1.2 Add lint-check (clippy)\n" });
  assert.deepEqual(checkAdrs(root, recipes).map((p) => p.rule), ["adr.enforced-by"]);
});

test("an impossible date fails", () => {
  assert.deepEqual(rulesFor(adr({ date: "2026-02-31" })), ["4: adr.date"]);
});

test("a malformed percent-escape in a link is reported with its line, not a crash", () => {
  assert.deepEqual(rulesFor(adr({ body: "\n- [y](foo%zz.md)\n" })), ["36: adr.broken-link"]);
});

test("a link to a missing heading fails; a link to an existing heading passes", () => {
  const root = tree({
    "0000-a.md": adr({ number: "0000", title: "A", body: "\n- [b](0001-b.md#no-such-heading)\n- [ok](0001-b.md#options-considered)\n- [self](#decision)\n" }),
    "0001-b.md": adr({ number: "0001", title: "B" }),
  });
  assert.deepEqual(checkAdrs(root, recipes).map((p) => `${p.file}:${p.line}: ${p.rule}`), [
    "docs/adrs/0000-a.md:36: adr.broken-link",
  ]);
});

test("a CRLF file gets one clear line-ending error", () => {
  const problems = checkAdrs(tree({ "0000-do-a-thing.md": adr().replace(/\n/g, "\r\n") }), recipes);
  assert.deepEqual(problems.map((p) => p.rule), ["adr.line-endings"]);
  assert.match(problems[0].message, /CRLF/);
});
