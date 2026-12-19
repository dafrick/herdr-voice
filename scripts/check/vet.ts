// `just vet-check`: every third-party crate has a recorded cargo-vet audit, imported or our own, or an exemption
// with notes saying why, who approved it and when it ends (ADR 0005, ADR 0020, design 2b). Each module's workspace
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
    let j = i + 1;
    let hasNotes = false;
    let approved = false;
    let pending = false;
    while (j < lines.length && !lines[j].startsWith("[")) {
      const notes = lines[j].match(/^notes\s*=\s*(.*)$/);
      if (notes) {
        // The value, with the following lines of a multi-line string; it must hold more than quotes and spaces.
        let value = notes[1];
        const triple = /^("""|''')/.exec(value)?.[1];
        for (let k = j + 1; triple && !value.slice(3).includes(triple) && k < lines.length; k++) value += lines[k];
        if (/[^"'\s]/.test(value)) hasNotes = true;
        const quote = triple ?? value.trim()[0];
        const body = value.trim().slice(quote.length, value.trim().endsWith(quote) ? -quote.length : undefined);
        const flat = body.replace(/\s+/g, " ").trim();
        if (approval.test(flat)) approved = true;
        else if (pendingApproval.test(flat)) pending = true;
      }
      j++;
    }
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

/** Every vetting problem under `root`. */
export function checkVet(root: string, opts: VetOptions = {}): ToolProblem[] {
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

if (import.meta.main) reportTool("vet-check", checkVet(repoRoot));
