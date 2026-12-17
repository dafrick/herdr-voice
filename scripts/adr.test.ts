import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { listAdrs, newAdr, nextSteps, slugify } from "./adr.ts";
import { makeTree } from "./lib/fixture.ts";

const template = readFileSync(join(import.meta.dirname, "..", "docs", "adrs", "template.md"), "utf8");

function record(n: string, title: string, status: string, scope: string, summary = "We decided a thing."): string {
  return [
    `# ${n}. ${title}`,
    "",
    `- Status: ${status}`,
    "- Date: 2026-12-14",
    "- Authors: @dafrick",
    `- Scope: ${scope}`,
    "- Change: add-repo-foundation",
    "- Supersedes: none",
    "- Overrides: none",
    "- Enforced by: `adr-check`, review",
    "",
    "## Summary",
    "",
    summary,
    "",
    "## Context",
    "",
    "Not read by the list.",
    "",
  ].join("\n");
}

function tree(): string {
  return makeTree({
    "docs/adrs/template.md": template,
    "docs/adrs/0000-everything.md": record("0000", "Everything", "Accepted", "`**`"),
    "docs/adrs/0001-old-earful.md": record("0001", "Old Earful", "Superseded by [0002](0002-new-earful.md)", "`modules/earful/**`"),
    "docs/adrs/0002-new-earful.md": record("0002", "New Earful", "Proposed", "`modules/earful/**`"),
    "docs/adrs/0003-mod.md": record("0003", "Mod", "Accepted", "`modules/herdr-voice/**`"),
    "modules/earful/crates/earful/src/sink.rs": "",
    "modules/herdr-voice/mod/main.js": "",
  });
}

test("slugify makes a kebab-case file name", () => {
  assert.equal(slugify("Add a Unix socket transport"), "add-a-unix-socket-transport");
  assert.equal(slugify("  Use C++ & Rust! "), "use-c-rust");
});

test("adr new copies the template to the next number with title, date and status Proposed", () => {
  const root = tree();
  const path = newAdr(root, "Add a Unix socket transport", "2026-12-15");
  assert.equal(path, "docs/adrs/0004-add-a-unix-socket-transport.md");
  const text = readFileSync(join(root, path), "utf8");
  const lines = text.split("\n");
  assert.equal(lines[0], "# 0004. Add a Unix socket transport");
  assert.equal(lines[2], "- Status: Proposed");
  assert.equal(lines[3], "- Date: 2026-12-15");
  assert.ok(text.includes("## Summary") && text.includes("## Links"));
});

test("adr new refuses an empty title", () => {
  assert.throws(() => newAdr(tree(), "  ", "2026-12-15"), /title/);
});

test("adr list prints number, status and title, aligned, oldest first", () => {
  assert.equal(
    listAdrs(tree(), {}),
    [
      "0000  Accepted            Everything",
      "0001  Superseded by 0002  Old Earful",
      "0002  Proposed            New Earful",
      "0003  Accepted            Mod",
      "",
    ].join("\n"),
  );
});

test("adr list with a path lists only the records whose scope covers it", () => {
  const out = listAdrs(tree(), { path: "modules/earful/crates/earful/src/sink.rs" });
  assert.deepEqual(out.trim().split("\n").map((l) => l.slice(0, 4)), ["0000", "0001", "0002"]);
  const dir = listAdrs(tree(), { path: "modules/herdr-voice" });
  assert.deepEqual(dir.trim().split("\n").map((l) => l.slice(0, 4)), ["0000", "0003"]);
});

test("adr list says so when nothing matches", () => {
  const root = makeTree({ "docs/adrs/template.md": template });
  assert.equal(listAdrs(root, {}), "0 records\n");
});

test("adr list --verbose adds every fact line and the summary", () => {
  const out = listAdrs(tree(), { verbose: true });
  const first = out.split("\n\n")[0];
  assert.equal(
    first,
    [
      "0000  Everything",
      "  Status:       Accepted",
      "  Date:         2026-12-14",
      "  Authors:      @dafrick",
      "  Scope:        **",
      "  Change:       add-repo-foundation",
      "  Supersedes:   none",
      "  Overrides:    none",
      "  Enforced by:  adr-check, review",
      "  Summary:      We decided a thing.",
    ].join("\n"),
  );
});

test("adr list --json has the verbose fields", () => {
  const records = JSON.parse(listAdrs(tree(), { json: true, path: "modules/herdr-voice/mod/main.js" }));
  assert.deepEqual(records[1], {
    number: "0003",
    title: "Mod",
    file: "docs/adrs/0003-mod.md",
    status: "Accepted",
    date: "2026-12-14",
    authors: ["@dafrick"],
    scope: ["modules/herdr-voice/**"],
    change: "add-repo-foundation",
    supersedes: [],
    overrides: [],
    enforcedBy: ["adr-check", "review"],
    summary: "We decided a thing.",
  });
});

test("the CLI exits 2 on an unknown flag or subcommand", () => {
  const script = join(import.meta.dirname, "adr.ts");
  for (const args of [["list", "--bogus"], ["frobnicate"], []]) {
    const r = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /usage/i);
  }
});

test("adr new's next steps name the rules a new record most often misses", () => {
  for (const word of ["ADR 0000", "Authors", "never an agent", "Proposed", "Accepted or Rejected", "Overrides", "adr-list"]) {
    assert.ok(nextSteps.includes(word), word);
  }
});
