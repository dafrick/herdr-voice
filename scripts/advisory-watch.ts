// Checks the GitHub repository advisories of aws/aws-lc-rs, aws/aws-lc and handy-computer/transcribe.cpp against
// Earful's Cargo.lock (harden-dependency-use design 2, switch-to-transcribe-cpp design 2). Some of them never reach RustSec, so `deps-check` (cargo-deny) cannot see them:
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
export const watched = ["aws/aws-lc-rs", "aws/aws-lc", "handy-computer/transcribe.cpp"] as const;

/** The crates of transcribe.cpp's repository, which publishes them at the library's own version. */
const engineCrates = ["transcribe-cpp", "transcribe-cpp-sys", "transcribe-cpp-types"];

export type Advisory = {
  ghsa_id: string;
  html_url?: string;
  summary?: string;
  vulnerabilities: { package: { name: string }; vulnerable_version_range: string | null }[] | null;
};

/**
 * The versions of the watched things in a Cargo.lock: crates by name, `aws-lc`, the bundled C library, and
 * `transcribe.cpp`, the library transcribe-cpp-sys bundles at its own version.
 */
export function lockedVersions(lock: string): { versions: Map<string, string>; problems: string[] } {
  const versions = new Map<string, string>();
  const problems: string[] = [];
  for (const m of lock.matchAll(/\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"/g)) {
    if (m[1] === "aws-lc-rs" || m[1] === "aws-lc-sys" || engineCrates.includes(m[1])) versions.set(m[1], m[2]);
  }
  const engine = versions.get("transcribe-cpp-sys");
  if (engine) versions.set("transcribe.cpp", engine);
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
  if (n === "aws-lc-rs" || n === "aws-lc-sys" || engineCrates.includes(n)) return n;
  if (n === "transcribe.cpp") return "transcribe.cpp";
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

/**
 * The problems: each advisory that affects a locked version, whose range cannot be read for one, or that this
 * script cannot read at all (no affected packages, or none it recognises, FIPS builds aside). The last two count as
 * affecting, as the spec says: a person must look.
 */
export function advisoryProblems(repo: string, advisories: Advisory[], versions: Map<string, string>): string[] {
  const out: string[] = [];
  const report = (a: Advisory, why: string) => out.push(`${repo}: ${a.ghsa_id} ${why}${a.summary ? `: ${a.summary}` : ""}${a.html_url ? ` ${a.html_url}` : ""}`);
  for (const a of advisories) {
    let read = false;
    for (const v of a.vulnerabilities ?? []) {
      const range = v.vulnerable_version_range ?? "";
      if (/fips/i.test(v.package.name) || /fips/i.test(range)) {
        read = true;
        continue;
      }
      const key = packageKey(v.package.name);
      if (!key) continue;
      read = true;
      const locked = versions.get(key);
      if (!locked) continue;
      const hit = inRange(locked, range);
      if (hit === false) continue;
      report(a, hit === null ? `has a range this script cannot read ("${range}"); check it by hand` : `affects ${key} ${locked} ("${range}")`);
    }
    if (!read) {
      const names = (a.vulnerabilities ?? []).map((v) => v.package.name.trim()).join(", ");
      report(a, `cannot be read (${names ? `packages: ${names}` : "no affected packages listed"}); check it by hand`);
    }
  }
  return out;
}

/** The advisories of one repository, or why they could not be listed. */
export type Fetched = { advisories: Advisory[] } | { error: string };

/** Lists a repository's advisories through `gh api`. */
export function ghAdvisories(repo: string): Fetched {
  const r = spawnSync("gh", ["api", "--paginate", "--slurp", `repos/${repo}/security-advisories`], { encoding: "utf8" });
  if (r.status !== 0) return { error: `gh api repos/${repo}/security-advisories failed: ${`${r.stdout ?? ""}${r.stderr ?? r.error?.message ?? ""}`.trim()}` };
  try {
    return { advisories: (JSON.parse(r.stdout) as Advisory[][]).flat() };
  } catch (e) {
    return { error: `gh api repos/${repo}/security-advisories returned no JSON: ${(e as Error).message}` };
  }
}

/**
 * The whole watch over `lock`, with `fetch` listing each repository's advisories. A repository that cannot be listed
 * fails the watch with the reason, so an outage never reads as a clean result.
 */
export function watch(lock: string, fetch: (repo: string) => Fetched): { versions: Map<string, string>; problems: string[] } {
  const { versions, problems } = lockedVersions(lock);
  for (const repo of watched) {
    const r = fetch(repo);
    if ("error" in r) problems.push(r.error);
    else problems.push(...advisoryProblems(repo, r.advisories, versions));
  }
  return { versions, problems };
}

if (import.meta.main) {
  const { versions, problems } = watch(readFileSync(join(repoRoot, "modules", "earful", "Cargo.lock"), "utf8"), ghAdvisories);
  if (problems.length) {
    for (const p of problems) console.error(`modules/earful/Cargo.lock:1: advisory-watch: ${p}`);
    process.exit(1);
  }
  console.log(`advisory-watch: ok (${[...versions].map(([k, v]) => `${k} ${v}`).join(", ")})`);
}
