// Checks the GitHub repository advisories of aws/aws-lc-rs and aws/aws-lc against Earful's Cargo.lock
// (harden-dependency-use design 2). Some of them never reach RustSec, so `deps-check` (cargo-deny) cannot see them:
// GHSA-xv35-xp83-5wrf, for one. It needs the network and `gh`, so it is not in `just check`; `advisories.yml` runs
// it weekly and on pull requests that change the lock file. `just advisory-watch-verify` runs it here.
//
//   node scripts/advisory-watch.ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { repoRoot } from "./lib/repo.ts";

/**
 * The AWS-LC release each aws-lc-sys bundles (its `aws-lc` submodule), since aws/aws-lc's advisories name AWS-LC
 * releases, not crates. A bump of aws-lc-sys adds its line here: the watch fails for a version it cannot map.
 */
export const bundledAwsLc: Record<string, string> = {
  "0.48.0": "5.16.0",
};

/** The repositories watched, and which of their package names stand for which locked thing. */
export const watched = ["aws/aws-lc-rs", "aws/aws-lc"] as const;

export type Advisory = {
  ghsa_id: string;
  html_url?: string;
  summary?: string;
  vulnerabilities: { package: { name: string }; vulnerable_version_range: string | null }[] | null;
};

/** The versions of the watched things in a Cargo.lock: crates by name, and `aws-lc`, the bundled C library. */
export function lockedVersions(lock: string): { versions: Map<string, string>; problems: string[] } {
  const versions = new Map<string, string>();
  const problems: string[] = [];
  for (const m of lock.matchAll(/\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"/g)) {
    if (m[1] === "aws-lc-rs" || m[1] === "aws-lc-sys") versions.set(m[1], m[2]);
  }
  const sys = versions.get("aws-lc-sys");
  if (sys) {
    const c = bundledAwsLc[sys];
    if (c) versions.set("aws-lc", c);
    else problems.push(`aws-lc-sys ${sys} is not in bundledAwsLc (scripts/advisory-watch.ts): add the AWS-LC release it bundles`);
  }
  return { versions, problems };
}

/** Which locked thing an advisory's package name means, or null for one Earful does not use (FIPS builds). */
export function packageKey(name: string): string | null {
  const n = name.trim().toLowerCase();
  if (n.includes("fips")) return null;
  if (n === "aws-lc-rs" || n === "aws-lc-sys") return n;
  // aws/aws-lc names its library "AWS-LC", sometimes with the release line ("AWS-LC 4.x").
  if (n === "aws-lc" || n.startsWith("aws-lc ")) return "aws-lc";
  return null;
}

const parse = (v: string): number[] | null => {
  const m = v.trim().replace(/^v/, "").match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
  return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null;
};
const compare = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/**
 * Whether `version` is in a GitHub advisory range such as `>= 1.8.0, < 1.17.4`, `= 1.18.0` or ` < v1.71.0`.
 * `null` when the range cannot be read, which the caller treats as affected: a person must look.
 */
export function inRange(version: string, range: string): boolean | null {
  const v = parse(version);
  if (!v) return null;
  for (const part of range.split(",")) {
    const m = part.trim().match(/^(>=|<=|>|<|=)?\s*(\S+)$/);
    const bound = m && parse(m[2]);
    if (!m || !bound) return null;
    const c = compare(v, bound);
    const ok = { ">=": c >= 0, "<=": c <= 0, ">": c > 0, "<": c < 0, "=": c === 0 }[m[1] ?? "="];
    if (!ok) return false;
  }
  return true;
}

/** The problems: each advisory that affects a locked version, or whose range cannot be read for one. */
export function advisoryProblems(repo: string, advisories: Advisory[], versions: Map<string, string>): string[] {
  const out: string[] = [];
  for (const a of advisories) {
    for (const v of a.vulnerabilities ?? []) {
      const key = packageKey(v.package.name);
      const locked = key && versions.get(key);
      if (!key || !locked) continue;
      const range = v.vulnerable_version_range ?? "";
      if (/fips/i.test(range)) continue;
      const hit = inRange(locked, range);
      if (hit === false) continue;
      const why = hit === null ? `has a range this script cannot read ("${range}"); check it by hand` : `affects ${key} ${locked} ("${range}")`;
      out.push(`${repo}: ${a.ghsa_id} ${why}${a.summary ? `: ${a.summary}` : ""}${a.html_url ? ` ${a.html_url}` : ""}`);
    }
  }
  return out;
}

function fetchAdvisories(repo: string): Advisory[] {
  const r = spawnSync("gh", ["api", "--paginate", "--slurp", `repos/${repo}/security-advisories`], { encoding: "utf8" });
  if (r.status !== 0) {
    console.error(`${r.stdout ?? ""}${r.stderr ?? ""}`.trimEnd());
    console.error(`advisory-watch: gh api repos/${repo}/security-advisories failed`);
    process.exit(1);
  }
  return (JSON.parse(r.stdout) as Advisory[][]).flat();
}

if (import.meta.main) {
  const lock = readFileSync(join(repoRoot, "modules", "earful", "Cargo.lock"), "utf8");
  const { versions, problems } = lockedVersions(lock);
  for (const repo of watched) problems.push(...advisoryProblems(repo, fetchAdvisories(repo), versions));
  if (problems.length) {
    for (const p of problems) console.error(`modules/earful/Cargo.lock:1: advisory-watch: ${p}`);
    process.exit(1);
  }
  console.log(`advisory-watch: ok (${[...versions].map(([k, v]) => `${k} ${v}`).join(", ")})`);
}
