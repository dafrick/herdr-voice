// `just vet-check`: every third-party crate has a recorded cargo-vet audit, imported or our own, or an exemption
// with notes saying why (ADR 0005, design 2b). Each module's workspace keeps its records in `supply-chain/`; audits
// published by Mozilla, Google, the Bytecode Alliance, Embark Studios and ISRG are imported (Earful also imports Zcash
// and Ariel OS, both in cargo-vet's registry).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { repoRoot } from "../lib/repo.ts";
import type { Problem } from "../lib/repo.ts";
import { cargoWorkspaces, reportTool, run } from "../lib/tools.ts";
import type { ToolProblem } from "../lib/tools.ts";

export interface VetOptions {
  /** No network at all (for tests): `cargo vet --frozen`. */
  offline?: boolean;
}

/** `[[exemptions.<crate>]]` entries in a cargo-vet config without a `notes` line. */
export function exemptionsWithoutNotes(file: string, text: string): Problem[] {
  const problems: Problem[] = [];
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    const m = line.match(/^\[\[exemptions\.("?)([^\]"]+)\1\]\]/);
    if (!m) return;
    let j = i + 1;
    let hasNotes = false;
    while (j < lines.length && !lines[j].startsWith("[")) {
      const notes = lines[j].match(/^notes\s*=\s*(.*)$/);
      if (notes) {
        // The value, with the following lines of a multi-line string; it must hold more than quotes and spaces.
        let value = notes[1];
        const triple = /^("""|''')/.exec(value)?.[1];
        for (let k = j + 1; triple && !value.slice(3).includes(triple) && k < lines.length; k++) value += lines[k];
        if (/[^"'\s]/.test(value)) hasNotes = true;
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
    const problems: ToolProblem[] = exemptionsWithoutNotes(config, readFileSync(join(root, config), "utf8"));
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
