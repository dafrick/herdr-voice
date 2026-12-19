// `just aws-lc-check`: every Earful build links the AWS-LC bundled in aws-lc-sys, not a system one
// (harden-dependency-use, release-build-environment). `.cargo/config.toml` forces `AWS_LC_SYS_USE_SYSTEM` (and its
// target-specific forms) to 0; this checks that it held, from the build scripts' output of the builds `just check`
// has just made under modules/earful/target. The release build makes the same check of its own (scripts/release.ts).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../lib/repo.ts";
import { reportTool } from "../lib/tools.ts";
import type { ToolProblem } from "../lib/tools.ts";
import { buildOutputProblems, buildScriptUnits, bundledAwsLcLib, lockedVersion, registryCratePath } from "../release.ts";
import { bundledAwsLc } from "../advisory-watch.ts";

/** The `build` folders under a cargo target folder: `<profile>/build` and `<triple>/<profile>/build`. */
export function buildFolders(target: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || !existsSync(dir)) return;
    for (const e of readdirSync(dir)) {
      const p = join(dir, e);
      if (!statSync(p).isDirectory()) continue;
      if (e === "build" && depth > 0) found.push(p);
      else if (e !== "build" && e !== "deps" && e !== ".fingerprint" && e !== "incremental") walk(p, depth + 1);
    }
  };
  walk(target, 0);
  return found.sort();
}

/** The problems of each aws-lc-sys build script run under `target`; one when there is none at all. */
export function checkAwsLc(target: string, awsLcSysVersion: string): ToolProblem[] {
  const lib = `cargo:rustc-link-lib=static=${bundledAwsLcLib(awsLcSysVersion)}`;
  const problems: ToolProblem[] = [];
  let runs = 0;
  for (const build of buildFolders(target)) {
    for (const unit of buildScriptUnits(build)) {
      if (unit.crate !== "aws-lc-sys" || !existsSync(unit.output)) continue;
      const text = readFileSync(unit.output, "utf8");
      // A run of an older aws-lc-sys left in the folder links its own version; only the locked one counts.
      const linked = /^cargo:rustc-link-lib=static=(aws_lc_\d+_\d+_\d+_crypto)$/m.exec(text);
      if (linked && linked[1] !== bundledAwsLcLib(awsLcSysVersion)) continue;
      runs++;
      for (const message of buildOutputProblems([{ crate: "aws-lc-sys", text }])) problems.push({ file: unit.output, rule: "aws-lc.system", message });
      if (!text.split("\n").includes(lib)) problems.push({ file: unit.output, rule: "aws-lc.bundled", message: `aws-lc-sys did not link its bundled AWS-LC (no static ${bundledAwsLcLib(awsLcSysVersion)})` });
    }
  }
  if (runs === 0) problems.push({ file: target, rule: "aws-lc.none", message: "no aws-lc-sys build script output; run it after a build (`just test`)" });
  return problems;
}

/**
 * Whether advisory-watch's table names the AWS-LC release aws-lc-sys `version` really bundles: its
 * `AWSLC_VERSION_NUMBER_STRING`, from the crate in cargo's registry. A wrong entry would hide aws/aws-lc's advisories.
 */
export function checkBundledTable(header: string | undefined, version: string, table: Record<string, string>): ToolProblem[] {
  const file = "scripts/advisory-watch.ts";
  if (header === undefined) return [];
  const bundled = /#define AWSLC_VERSION_NUMBER_STRING "([^"]+)"/.exec(header)?.[1];
  if (!bundled) return [{ file, rule: "aws-lc.table", message: `aws-lc-sys ${version}'s base.h names no AWSLC_VERSION_NUMBER_STRING` }];
  if (table[version] !== bundled) return [{ file, rule: "aws-lc.table", message: `bundledAwsLc maps aws-lc-sys ${version} to ${table[version] ?? "nothing"}, but it bundles AWS-LC ${bundled}` }];
  return [];
}

if (import.meta.main) {
  const version = lockedVersion(readFileSync(join(repoRoot, "modules/earful/Cargo.lock"), "utf8"), "aws-lc-sys");
  if (!version) reportTool("aws-lc-check", [{ file: "modules/earful/Cargo.lock", rule: "aws-lc.lock", message: "aws-lc-sys is not in Cargo.lock once" }]);
  else {
    const crate = registryCratePath(process.env.CARGO_HOME || join(process.env.HOME ?? "/", ".cargo"), "aws-lc-sys", version);
    const base = crate && join(crate, "aws-lc", "include", "openssl", "base.h");
    const header = base && existsSync(base) ? readFileSync(base, "utf8") : undefined;
    reportTool("aws-lc-check", [...checkAwsLc(join(repoRoot, "modules/earful/target"), version), ...checkBundledTable(header, version, bundledAwsLc)]);
  }
}
