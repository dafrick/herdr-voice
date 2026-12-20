// `just vet-check`: every third-party crate has a recorded cargo-vet audit, imported or our own, or an exemption
// with notes saying why, who approved it and when it ends (ADR 0005, ADR 0020, design 2b); an AI agent's audit is
// marked pending until a person approves it, and the pending ones are counted in a note. Each module's workspace
// keeps its records in `supply-chain/`; audits published by Mozilla, Google, the Bytecode Alliance, Embark Studios
// and ISRG are imported (Earful also imports Zcash and Ariel OS, both in cargo-vet's registry).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { repoRoot } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";
import { cargoWorkspaces, reportTool, run } from "../lib/tools.ts";
import type { ToolProblem } from "../lib/tools.ts";

/**
 * The last day an exemption may say "Approval pending (@<handle>)" instead of who approved it. After it, the
 * approver must have approved or the exemption must go; move this date only with the owner's agreement.
 */
export const PENDING_UNTIL = "2027-01-19";

export interface VetOptions {
  /** No network at all (for tests): `cargo vet --frozen`. */
  offline?: boolean;
  /** Today as YYYY-MM-DD (for tests); defaults to the current UTC date. */
  today?: string;
  /** The last day a pending approval is accepted (for tests); defaults to `PENDING_UNTIL`. */
  pendingUntil?: string;
}

/** How an exemption's notes end (ADR 0020; `modules/earful/supply-chain/README.md`, "Exemptions"). */
const end = String.raw`(ends \d{4}-\d{2}-\d{2}|until [^\s.].*)\.$`;
const approval = new RegExp(String.raw`Approved by @[A-Za-z0-9-]+ on \d{4}-\d{2}-\d{2}; ` + end);
const pendingApproval = new RegExp(String.raw`Approval pending \(@[A-Za-z0-9-]+\); ` + end);

/** The `who` of an AI agent's audit until a person approves it (`modules/earful/supply-chain/README.md`, "Tier 3"). */
export const AGENT_AUDITORS = ["agentbox agent <agent@agentbox>"];
/** How an AI agent's audit's notes start until a person approves it. */
export const PENDING_AUDIT = "AI-agent audit (not a human attestation; human review pending).";

/**
 * The notes and `who` of the entry whose header is at `lines[start]`: whether it has notes, and their text on one
 * line. The scan ends at the next line that starts with `[`, so a multi-line string with such a line is cut short
 * there; the checks read only the start and the end of the notes, which a TOML table header cannot sit between in
 * cargo-vet's own output.
 */
function entryNotes(lines: string[], start: number): { hasNotes: boolean; flat: string; who: string } {
  let hasNotes = false;
  let flat = "";
  let who = "";
  for (let j = start + 1; j < lines.length && !lines[j].startsWith("["); j++) {
    const w = lines[j].match(/^who\s*=\s*(.*)$/);
    if (w) who = w[1];
    const notes = lines[j].match(/^notes\s*=\s*(.*)$/);
    if (!notes) continue;
    // The value, with the following lines of a multi-line string; it must hold more than quotes and spaces.
    let value = notes[1];
    const triple = /^("""|''')/.exec(value)?.[1];
    for (let k = j + 1; triple && !value.slice(3).includes(triple) && k < lines.length; k++) value += lines[k];
    if (/[^"'\s]/.test(value)) hasNotes = true;
    const quote = triple ?? value.trim()[0];
    const body = value.trim().slice(quote.length, value.trim().endsWith(quote) ? -quote.length : undefined);
    flat = body.replace(/\s+/g, " ").trim();
  }
  return { hasNotes, flat, who };
}

/**
 * `[[exemptions.<crate>]]` entries in a cargo-vet config without a `notes` line, or whose notes do not end with
 * who approved the exemption and when it ends.
 */
export function exemptionsWithoutNotes(file: string, text: string, opts: VetOptions = {}): Problem[] {
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const pendingUntil = opts.pendingUntil ?? PENDING_UNTIL;
  const problems: Problem[] = [];
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    const m = line.match(/^\[\[exemptions\.("?)([^\]"]+)\1\]\]/);
    if (!m) return;
    const { hasNotes, flat } = entryNotes(lines, i);
    const approved = approval.test(flat);
    const pending = !approved && pendingApproval.test(flat);
    if (!hasNotes) {
      problems.push({
        file,
        line: i + 1,
        rule: "vet.exemption-reason",
        message: `the exemption for ${m[2]} needs notes = "…" saying why it is exempt and when it gets an audit`,
      });
    } else if (pending) {
      if (today > pendingUntil) {
        problems.push({
          file,
          line: i + 1,
          rule: "vet.exemption-pending",
          message:
            `the approval of the exemption for ${m[2]} is still pending after ${pendingUntil}, the last day ` +
            `vet-check accepts that; get it approved or remove the exemption (ADR 0020)`,
        });
      }
    } else if (!approved) {
      problems.push({
        file,
        line: i + 1,
        rule: "vet.exemption-approval",
        message:
          `the notes of the exemption for ${m[2]} must end with "Approved by @<handle> on <date>; ends <date>." ` +
          `(a crate a release target builds) or "Approved by @<handle> on <date>; until <event>."; until ` +
          `${pendingUntil}, "Approval pending (@<handle>); …" in their place (ADR 0020)`,
      });
    }
  });
  return problems;
}

/** The handles that may approve an audit: every `@handle` in `.github/CODEOWNERS`. */
export function approvers(root: string): string[] {
  const file = join(root, ".github", "CODEOWNERS");
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8").replace(/#.*$/gm, "");
  return [...new Set([...text.matchAll(/@([A-Za-z0-9-]+)(?![\w/-])/g)].map((m) => m[1]))];
}

/**
 * `[[audits.<crate>]]` entries whose approval marker does not match `who`. An audit counts as approved only when
 * `who` is `@<handle> <email>` with a handle from `approvers`; any other `who` (an AI agent in `AGENT_AUDITORS`, or
 * anyone else) must carry the pending marker. Also counts the audits still pending.
 */
export function auditApprovals(file: string, text: string, approverHandles: string[]): { problems: Problem[]; pending: number } {
  const problems: Problem[] = [];
  let pending = 0;
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    const m = line.match(/^\[\[audits\.("?)([^\]"]+)\1\]\]/);
    if (!m) return;
    const { flat, who } = entryNotes(lines, i);
    const person = /^"@([A-Za-z0-9-]+) <[^<>@\s]+@[^<>\s]+>"$/.exec(who.trim());
    const approved = person !== null && approverHandles.includes(person[1]);
    const marked = flat.startsWith(PENDING_AUDIT);
    if (marked) pending++;
    if (!approved && !marked) {
      const whom = AGENT_AUDITORS.some((a) => who.includes(a)) ? "an AI agent" : "no listed approver";
      problems.push({
        file,
        line: i + 1,
        rule: "vet.audit-approval",
        message:
          `the audit of ${m[2]} names ${whom} in who: start its notes with "${PENDING_AUDIT}" until a code owner ` +
          `approves it, then set who to "@<handle> <email>" of that code owner (ADR 0020)`,
      });
    } else if (approved && marked) {
      problems.push({
        file,
        line: i + 1,
        rule: "vet.audit-approval",
        message:
          `the audit of ${m[2]} names an approver in who but is still marked pending: on approval its notes start ` +
          `"AI-agent audit." instead (ADR 0020)`,
      });
    }
  });
  return { problems, pending };
}

/** The `[[trusted.<crate>]]`, `[[audits.<crate>]]` and `[[wildcard-audits.<crate>]]` entries of an audits file. */
export function vetRecords(text: string): { key: string; body: string; line: number }[] {
  const lines = text.split("\n");
  const out: { key: string; body: string; line: number }[] = [];
  lines.forEach((line, i) => {
    const m = /^\[\[(trusted|audits|wildcard-audits)\.("?)([^\]"]+)\2\]\]\s*$/.exec(line);
    if (!m) return;
    let j = i + 1;
    while (j < lines.length && !lines[j].startsWith("[")) j++;
    // cargo-vet writes `user-id = 539 # Name` or drops the name comment as it likes; the comment is not the record.
    const body = lines
      .slice(i + 1, j)
      .map((l) => l.replace(/^(user-id\s*=\s*\d+)\s*#.*$/, "$1").trimEnd())
      .join("\n")
      .trim();
    out.push({ key: `${m[1]}.${m[3]}`, body, line: i + 1 });
  });
  return out;
}

/**
 * A fuzz workspace (`modules/<m>/fuzz`) keeps its own store, as cargo-vet has one per workspace, but its records for
 * crates the module's store also covers are copies of the module's: each such entry must equal one of the module's
 * entries for that crate, so an approval or a change there (an audit approved, a trust ended) cannot drift. Entries
 * for crates only the fuzz workspace has are its own.
 */
export function copiesThatDiffer(file: string, text: string, moduleFile: string, moduleText: string): Problem[] {
  const ours = new Map<string, string[]>();
  for (const r of vetRecords(moduleText)) ours.set(r.key, [...(ours.get(r.key) ?? []), r.body]);
  return vetRecords(text)
    .filter((r) => ours.has(r.key) && !ours.get(r.key)!.includes(r.body))
    .map((r) => ({
      file,
      line: r.line,
      rule: "vet.copy-differs",
      message: `[[${r.key}]] differs from every [[${r.key}]] in ${moduleFile}; copy the module's entry as it is now`,
    }));
}

/** Every vetting problem under `root`; `notes` gets how many audits await a person's review. */
export function checkVet(root: string, opts: VetOptions = {}, notes: string[] = []): ToolProblem[] {
  return cargoWorkspaces(root).flatMap((manifest): ToolProblem[] => {
    const config = join(dirname(manifest), "supply-chain", "config.toml");
    if (!existsSync(join(root, config))) {
      return [{ file: config, rule: "vet.missing", message: "run `cargo vet init` in the module and import the audits (CONTRIBUTING.md)" }];
    }
    // --locked: use the committed imports.lock, never fetch newer imported audits during a check.
    const r = run("cargo", ["vet", "--locked", ...(opts.offline ? ["--frozen"] : []), "--manifest-path", join(root, manifest)], {
      cwd: join(root, dirname(manifest)),
    });
    const problems: ToolProblem[] = exemptionsWithoutNotes(config, readFileSync(join(root, config), "utf8"), opts);
    const audits = join(dirname(config), "audits.toml");
    if (existsSync(join(root, audits))) {
      const { problems: marks, pending } = auditApprovals(audits, readFileSync(join(root, audits), "utf8"), approvers(root));
      problems.push(...marks);
      if (pending > 0) {
        notes.push(
          `${audits}: ${pending} AI-agent audit${pending === 1 ? " awaits" : "s await"} a person's review; until then ` +
            `they count as not audited (rg -n 'human review pending' ${audits})`,
        );
      }
    }
    const fuzz = /^(modules\/[^/]+)\/fuzz\/Cargo\.toml$/.exec(manifest);
    const moduleAudits = fuzz && join(fuzz[1], "supply-chain", "audits.toml");
    if (moduleAudits && existsSync(join(root, moduleAudits)) && existsSync(join(root, audits))) {
      problems.push(...copiesThatDiffer(audits, readFileSync(join(root, audits), "utf8"), moduleAudits, readFileSync(join(root, moduleAudits), "utf8")));
    }
    if (r.status !== 0) {
      problems.unshift({
        file: manifest,
        rule: "vet.unvetted",
        message: "a crate has no audit or exemption (above); audit it with `cargo vet certify` or exempt it with notes",
        output: r.output,
      });
    }
    return problems;
  });
}

if (import.meta.main) {
  const notes: string[] = [];
  const problems = checkVet(repoRoot, {}, notes);
  reportTool("vet-check", problems, notes);
}
