// Release builds, packs and publishing for Earful and the mod (add-repo-foundation design 5, tasks 4.1-4.4; ADR
// 0003, 0004, 0005, 0016, 0017). The just recipes in the root justfile run it; the release workflows run those.
//
//   node scripts/release.ts earful-build <baseline|v3|vulkan>   build one Earful variant for this machine's arch
//   node scripts/release.ts earful-size                         print the x86_64 release builds' size as the binary_bytes metric
//   node scripts/release.ts earful-pack                         pack this arch's variants into one tarball, test it
//   node scripts/release.ts mod-pack                            zip the mod with RECIPE.md, preview.png and LICENSE; write install.sh
//   node scripts/release.ts publish <earful|herdr-voice> [--publish] [--host-only]
//   node scripts/release.ts dry-run                             all of the above for this arch, without publishing
//
// `publish` without `--publish` is a dry run: it writes SHA256SUMS and prints what it would publish (ADR 0004).
// It works on the current folder, the repo root. Everything goes to dist/<module>/ (git-ignored); builds use
// target/earful-release/.
//
// Earful's release binaries must run on glibc 2.35 and need no system library but libasound.so.2 (ADR 0023). The
// dev shell's own compiler links against Nix's newer glibc, so release builds link with zig through
// cargo-zigbuild, which targets glibc 2.35 (`<triple>.2.35`) and links its own C++ runtime statically. `elfCheck`
// verifies the result.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { cleanGitEnv, run } from "./lib/tools.ts";
import type { RunResult } from "./lib/tools.ts";
import { checkEarfulLock } from "./check/earful-lock.ts";
import { checkRelease } from "./check/release.ts";
import { checkNotices, noticesPath } from "./notices.ts";
import { formatProblem } from "./lib/repo.ts";
import {
  changelogSection, earfulArches, installerAsset, installerTemplate, lockedEarfulVersion, renderInstaller, earfulTarball, earfulTarballDir, earfulVersion, formatSums, modVersion, releaseNotesProblems, releaseTag, schemaAsset, schemaPath, sumsAsset,
} from "./lib/release.ts";
import type { Arch } from "./lib/release.ts";

/** The release notes written next to SHA256SUMS: the change log section, passed to `gh` as a file. */
const notesAsset = "NOTES.md";

/** The glibc release binaries are built against (ADR 0023). */
export const glibc = "2.35";

/** The variants of Earful in a release tarball (add-voice-dictation design 5 and 18). */
export const variants = ["baseline", "v3", "vulkan"] as const;
export type Variant = (typeof variants)[number];

/** The variants built for an architecture: x86-64-v3 exists only on x86_64. */
export function archVariants(arch: Arch): Variant[] {
  return arch === "x86_64" ? ["baseline", "v3", "vulkan"] : ["baseline", "vulkan"];
}


/**
 * Where a variant's speech engine worker sits in the tarball (isolate-speech-engine design 9): the baseline is
 * `libexec/earful-transcribe`, the others carry the variant's name.
 */
export function workerPath(variant: Variant): string {
  return variant === "baseline" ? "libexec/earful-transcribe" : `libexec/earful-transcribe-${variant}`;
}

/**
 * The SHA-256 of each worker build in the tarball, written at pack time next to them in sha256sum's form, so the
 * service can refuse a worker that is not the one it was released with (isolate-speech-engine task 5.1).
 */
export const workerHashesPath = "libexec/earful-transcribe.sha256";

/** The worker builds' hash list, in sha256sum's form, sorted by file name. */
export function workerHashList(entries: { name: string; sha256: string }[]): string {
  return [...entries].sort((a, b) => a.name.localeCompare(b.name)).map((e) => `${e.sha256}  ${e.name}\n`).join("");
}

/** Reads a worker hash list: file name to SHA-256. Throws on a line that is not `<64 hex>  earful-transcribe[-x]`. */
export function parseWorkerHashes(text: string): Map<string, string> {
  const out = new Map<string, string>();
  text.split("\n").forEach((line, i) => {
    if (line === "") return;
    const m = /^([0-9a-f]{64})  (\S+)$/.exec(line);
    if (!m) throw new Error(`${workerHashesPath}, line ${i + 1}: not "<sha256>  <file>"`);
    if (!/^earful-transcribe(-[a-z0-9]+)?$/.test(m[2])) throw new Error(`${workerHashesPath}, line ${i + 1}: ${m[2]} is not a worker build`);
    if (out.has(m[2])) throw new Error(`${workerHashesPath}: ${m[2]} is listed twice`);
    out.set(m[2], m[1]);
  });
  return out;
}

/** Why the worker builds found (file name to SHA-256) are not exactly the listed ones. */
export function workerHashProblems(listed: Map<string, string>, found: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [name, sha] of listed) {
    const got = found.get(name);
    if (got === undefined) out.push(`${name} is listed but missing`);
    else if (got !== sha) out.push(`${name} does not match its listed SHA-256`);
  }
  for (const name of found.keys()) if (!listed.has(name)) out.push(`${name} is not listed in ${workerHashesPath}`);
  return out;
}

/** The arguments of a worker build's report-only run (isolate-speech-engine task 3.4): confine, report, exit. */
export function workerReportArgs(variant: Variant, servicePid: number, models: string, shaderCache: string): string[] {
  const args = ["--service-pid", String(servicePid), "--models", models];
  if (variant === "vulkan") args.push("--shader-cache", shaderCache);
  return [...args, "--report"];
}

/**
 * Why a worker's report is not the one `ready` line of this release's version; with `vulkan`, the Vulkan worker's
 * where it found a device, which must list a Vulkan device; with `cpu`, the CPU features its ggml was built for must
 * be that variant's (`featureProblems`, design 13).
 */
export function reportProblems(stdout: string, version: string, opts: { vulkan?: boolean; cpu?: { arch: Arch; variant: Variant } } = {}): string[] {
  const lines = stdout.split("\n").filter((l) => l !== "");
  if (lines.length !== 1) return [`its report is not one line: ${JSON.stringify(stdout)}`];
  let ready: { type?: unknown; version?: unknown; devices?: unknown; cpu_features?: unknown };
  try {
    ready = JSON.parse(lines[0]) as typeof ready;
  } catch {
    return [`its report is not a ready: ${lines[0]}`];
  }
  if (ready?.type !== "ready") return [`its report is not a ready: ${lines[0]}`];
  if (ready.version !== version) return [`it reports version ${String(ready.version)}, not ${version}`];
  const devices = Array.isArray(ready.devices) ? (ready.devices as { kind?: unknown }[]) : [];
  if (opts.vulkan && !devices.some((d) => d?.kind === "vulkan")) return [`its report lists no Vulkan device, though it started: ${lines[0]}`];
  if (opts.cpu) {
    if (!Array.isArray(ready.cpu_features)) return [`its report names no cpu_features: ${lines[0]}`];
    return featureProblems(opts.cpu.arch, opts.cpu.variant, ready.cpu_features as string[]);
  }
  return [];
}

/**
 * Why `earful version --json` of a release binary does not report its worker as a release must (isolate-speech-
 * engine design 5, 13): pinned to the tarball's hash list, its CPU build of this version. Run `direct`ly, it must
 * exit 0 with that; run through the dev shell's loader (a NixOS dry run, {@link hostRunner}), /proc/self/exe is the
 * loader, beside which no worker is, so it must fail as a broken install that finds no `earful-transcribe`, and its
 * own fields are still checked by the caller.
 */
export function versionWorkerProblems(status: number | null, stdout: string, version: string, direct: boolean): string[] {
  let out: { cpu_features?: unknown; worker?: { pinned?: unknown; builds?: { cpu?: { version?: unknown } } }; error?: { code?: unknown; message?: unknown } };
  try {
    out = JSON.parse(stdout) as typeof out;
  } catch {
    return [`its output is not JSON: ${JSON.stringify(stdout)}`];
  }
  // The service links no engine (isolate-speech-engine task 4.4): what ggml was built for is each worker build's.
  if (out && "cpu_features" in out) return [`it reports cpu_features of its own, but the service links no engine: ${stdout.trim()}`];
  const error = out?.error ? `${String(out.error.message)}` : "";
  if (!direct) {
    if (status === 1 && out.error?.code === "broken_install" && /earful-transcribe is missing/.test(error)) return [];
    return [`run through the loader it must find no worker (broken_install, earful-transcribe is missing), but it exits ${status}${error ? `: ${error}` : ""}`];
  }
  if (status !== 0) return [`it exits ${status}${error ? `: ${error}` : ""}`];
  if (out.worker?.pinned !== true) return [`its worker is not pinned: ${JSON.stringify(out.worker)}`];
  const cpu = out.worker.builds?.cpu?.version;
  if (cpu !== version) return [`its worker reports version ${String(cpu)}, not ${version}`];
  return [];
}

/** What the Vulkan worker says when it refuses to run without a GPU render node (earful-transcribe's `gpu`). */
export const noRenderNode = "earful-transcribe: refusing to run: it finds no GPU render node in /dev/dri";

/**
 * Why the Vulkan worker's report run on a machine without a GPU is not the Vulkan build's own refusal, exit 1 with
 * {@link noRenderNode}. That line shows it is the Vulkan build: it loaded libvulkan, took `--shader-cache` (a CPU
 * build refuses that argument, exit 2) and got as far as looking for a GPU.
 */
export function vulkanRefusalProblems(status: number | null, output: string): string[] {
  if (status === null) return ["earful-transcribe-vulkan exits by a signal, not with the Vulkan build's refusal without a GPU"];
  if (status !== 1) return [`earful-transcribe-vulkan exits ${status}, not 1 with the Vulkan build's refusal without a GPU: ${output.trim()}`];
  if (!output.split("\n").includes(noRenderNode)) return [`earful-transcribe-vulkan's refusal is not the Vulkan build's refusal without a GPU (${noRenderNode}): ${output.trim()}`];
  return [];
}

/** The documents next to the binaries in every tarball: Earful's licence, the third-party notices (task 4.5), the README. */
export const tarballDocs = ["LICENSE", "THIRD-PARTY-NOTICES", "README.md"];

/** Every file of this arch's tarball, below its top folder, sorted. */
export function tarballFiles(arch: Arch): string[] {
  return [...tarballDocs, "earful", ...archVariants(arch).map(workerPath), workerHashesPath].sort();
}

/** This machine's architecture, as releases name it. */
export function hostArch(nodeArch = process.arch): Arch {
  if (nodeArch === "x64") return "x86_64";
  if (nodeArch === "arm64") return "aarch64";
  throw new Error(`Earful is released for x86_64 and aarch64 only, not ${nodeArch}`);
}

/** ggml's CPU level for x86_64 (add-voice-dictation design 18): v3 is AVX2, FMA, F16C; the others the baseline. */
// GGML_SSE42 too: with GGML_NATIVE off, ggml turns it on by default, and the x86-64 baseline has no SSE4.2.
const ggmlV3 = ["GGML_SSE42", "GGML_AVX", "GGML_AVX2", "GGML_FMA", "GGML_F16C", "GGML_BMI2"];

/**
 * The CMake switches of a variant's speech engine (switch-to-transcribe-cpp design 3). transcribe-cpp-sys passes
 * no GGML_* variable to CMake, only TRANSCRIBE_CMAKE_ARGS (and CMAKE_ARGS), so the CPU level goes here; without it
 * ggml builds for the build machine (GGML_NATIVE). Always: no -march=native, no OpenMP (zig has no libgomp, and
 * ggml's own thread pool needs no extra library) and no compiler cache (ggml compiles through a ccache or sccache it
 * finds on PATH unless told not to). x86_64 v3: x86-64-v3; the baseline and Vulkan builds: every SIMD switch above
 * SSE2 off. aarch64: no CPU switch. The `vulkan` feature turns on the Vulkan backend itself.
 */
export function transcribeCmakeArgs(arch: Arch, variant: Variant): string[] {
  const args = ["-DGGML_NATIVE=OFF", "-DGGML_OPENMP=OFF", "-DGGML_CCACHE=OFF"];
  if (arch === "x86_64") {
    if (variant === "v3") args.push(...ggmlV3.map((k) => `-D${k}=ON`));
    else args.push("-DTRANSCRIBE_X86_CONSERVATIVE=ON", ...ggmlV3.map((k) => `-D${k}=OFF`));
  }
  return args;
}

/**
 * What each worker build's report must name as `cpu_features` (the CPU switches the build passed, recorded when
 * it is compiled) for each variant, so the smoke test proves each build got its own settings. That they reached
 * ggml is what the instruction scan proves (`instructionProblems`).
 */
export function featureProblems(arch: Arch, variant: Variant, features: string[] | null | undefined): string[] {
  if (!Array.isArray(features)) return ["reports no cpu_features: ggml's CPU backend is not in the binary"];
  const has = new Set(features);
  const out: string[] = [];
  const require = (names: string[]) => { for (const f of names) if (!has.has(f)) out.push(`lacks ${f}`); };
  const forbid = (names: string[]) => { for (const f of names) if (has.has(f)) out.push(`has ${f}, beyond its CPU level`); };
  forbid(["OPENMP"]);
  if (arch === "aarch64") require(["NEON"]);
  else if (variant === "v3") require(["SSE3", "SSSE3", "AVX", "AVX2", "F16C", "FMA", "BMI2"]);
  else forbid(["SSE3", "SSSE3", "AVX", "AVX_VNNI", "AVX2", "F16C", "FMA", "BMI2", "AVX512"]);
  if (variant === "v3") forbid(["AVX512"]);
  return out;
}

/**
 * The environment of a variant's build. [env] in .cargo/config.toml sets the engine's v3 switches only where they
 * are unset, so the variant's own are set here (`transcribeCmakeArgs`).
 */
export function buildEnv(arch: Arch, variant: Variant, targetDir: string, vulkanLibDir = ""): Record<string, string> {
  const env: Record<string, string> = {
    CARGO_TARGET_DIR: targetDir,
    TRANSCRIBE_CMAKE_ARGS: transcribeCmakeArgs(arch, variant).join(" "),
    // ggml's CMake asks git for the commit; without a ceiling git walks up from the build folder into this repo and
    // records its commit (and `-dirty`) in the binary. With it, ggml records "unknown".
    GIT_CEILING_DIRECTORIES: targetDir,
    // aws-lc-sys links a system AWS-LC it finds (OPENSSL_DIR, pkg-config) unless this is 0; the release builds the
    // bundled, audited source (harden-dependency-use design 1). [env] in .cargo/config.toml says the same, but only
    // where the variable is unset.
    AWS_LC_SYS_USE_SYSTEM: "0",
    // aws-lc-sys reads the target-specific form first, so it is pinned too (the allowlist already drops any
    // inherited one).
    [`AWS_LC_SYS_USE_SYSTEM_${arch}_unknown_linux_gnu`]: "0",
    // Empty turns off a rustc wrapper a cargo config file might name; the allowlist drops inherited ones.
    RUSTC_WRAPPER: "",
    RUSTC_WORKSPACE_WRAPPER: "",
    // Outranks every source of rustflags, cargo config files included; the Vulkan build sets its own below.
    CARGO_ENCODED_RUSTFLAGS: "",
  };
  // The Vulkan loader's folder, for -lvulkan: in the dev shell Nix's compiler wrapper supplies it, zig does not.
  // Linking only records libvulkan.so.1; at run time the system's loader is used.
  if (variant === "vulkan") env.CARGO_ENCODED_RUSTFLAGS = ["-L", `native=${vulkanLibDir}`].join("\x1f");
  // cargo-zigbuild and zig keep their caches in XDG_CACHE_HOME; keep them beside the build.
  env.XDG_CACHE_HOME = join(targetDir, "..", "cache");
  return env;
}

/**
 * What a release build may take from this process's environment; everything else is dropped. A denylist would let
 * through whatever it forgot: `RUSTC_WRAPPER`, `RUSTFLAGS`, `CC`, `CFLAGS` and the cc crate's `TARGET_`/`HOST_`/
 * `_<target>` forms, `CMAKE_*` (the cmake crate's), `TRANSCRIBE_DIR` (transcribe-cpp-sys then links whatever library
 * is there instead of its bundled source), `TRANSCRIBE_CMAKE_ARGS` and `CMAKE_ARGS` (handed to CMake verbatim),
 * `AWS_LC_SYS_*`, `OPENSSL_*` (aws-lc-sys's system detection). The build sets its own (`buildEnv`), zig
 * needs no flags, and cargo-zigbuild sets the target compiler itself.
 *
 * Kept: the user's basics; where cargo keeps crates and how TLS finds its roots, to fetch them; the Nix compiler,
 * linker and pkg-config wrappers (`NIX_*`), which the build scripts' host compiler is; pkg-config's path for
 * alsa-sys and the Vulkan loader; Nix's CMake search path, through which CMake finds the Vulkan headers.
 */
const buildAllowed = [
  /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|LANG|LC_[A-Z_]+|TZ|TZDIR|LOCALE_ARCHIVE|TMPDIR|TMP|TEMP|TEMPDIR)$/,
  /^(CARGO_HOME|RUSTUP_HOME|SSL_CERT_FILE|SSL_CERT_DIR|SOURCE_DATE_EPOCH)$/,
  // To fetch crates behind a proxy. They change where bytes come from, not what is built: Cargo.lock pins the hashes.
  /^(HTTPS_PROXY|https_proxy|HTTP_PROXY|http_proxy|ALL_PROXY|all_proxy|NO_PROXY|no_proxy|CARGO_HTTP_PROXY|CARGO_HTTP_CAINFO|CARGO_HTTP_TIMEOUT|CARGO_NET_RETRY)$/,
  // The Nix wrappers' store, role and hardening settings, by name. Not NIX_CFLAGS_COMPILE, NIX_LDFLAGS and their
  // kin: the wrappers add those to every compile and link, as CFLAGS would.
  /^(NIX_STORE|NIX_CC|NIX_BINTOOLS|NIX_ENFORCE_NO_NATIVE|NIX_HARDENING_ENABLE)$/,
  /^NIX_(CC|BINTOOLS|PKG_CONFIG)_WRAPPER_TARGET_HOST_[a-z0-9_]+$/,
  // Not PKG_CONFIG: it names a program whose output becomes link flags, as CC does; the crate finds `pkg-config` on PATH.
  /^(PKG_CONFIG_PATH|NIXPKGS_CMAKE_PREFIX_PATH)$/,
];

/**
 * The whole environment of a variant's build: the variables of `base` (this process's) that `buildAllowed` keeps,
 * then the variant's own (`buildEnv`). Run it with `exactEnv`, so the build sees nothing else. Variables from [env]
 * in .cargo/config.toml still apply where unset, as they are the repo's.
 */
export function buildProcessEnv(arch: Arch, variant: Variant, targetDir: string, vulkanLibDir = "", base: NodeJS.ProcessEnv = cleanGitEnv()): Record<string, string> {
  const env: Record<string, string> = {};
  const allowed = (k: string) => buildAllowed.some((re) => re.test(k));
  for (const [k, v] of Object.entries(base)) if (v !== undefined && allowed(k)) env[k] = v;
  return { ...env, ...buildEnv(arch, variant, targetDir, vulkanLibDir) };
}

/** A build script's captured output, by its crate's name. */
export type BuildOutput = { crate: string; text: string };

/**
 * What the build scripts' output says went wrong for a release: aws-lc-sys linked a system AWS-LC instead of its
 * bundled source, or transcribe-cpp-sys linked a prebuilt library (`TRANSCRIBE_DIR`, whose link manifest only that
 * path watches) instead of building its bundled source. Cargo shows a registry crate's output only with `-vv`, so
 * these are read from the files cargo keeps them in.
 */
export function buildOutputProblems(outputs: BuildOutput[]): string[] {
  const out: string[] = [];
  for (const { crate, text } of outputs) {
    if (crate === "aws-lc-sys" && /Auto-detected system-installed AWS-LC/.test(text)) out.push("aws-lc-sys linked a system AWS-LC, not its bundled source");
    if (crate === "transcribe-cpp-sys" && /^cargo:rerun-if-changed=.*transcribe-link\.json$/m.test(text)) out.push("transcribe-cpp-sys linked a prebuilt library (TRANSCRIBE_DIR), not its bundled source");
  }
  return out;
}

/** The library the bundled AWS-LC of aws-lc-sys `version` links as: its `links` name, `aws_lc_<version>`, plus `_crypto`. */
export function bundledAwsLcLib(version: string): string {
  return `aws_lc_${version.replaceAll(".", "_")}_crypto`;
}

/**
 * What the build scripts need to be checked against: the locked aws-lc-sys version, and whether the build makes the
 * service, the only package that links aws-lc-sys (the v3 and Vulkan builds make only the worker).
 */
export interface BuildScriptsExpect {
  awsLcSysVersion: string;
  service: boolean;
}

/**
 * Checks the build scripts' output in `buildDir` (a target's `build` folder). Each check needs its output to be
 * there, so a missing or moved output fails rather than passes:
 * - in the build that makes the service, aws-lc-sys's newest run must link its bundled AWS-LC
 *   (`static=aws_lc_<version>_crypto`) and must not report a system one;
 * - transcribe-cpp-sys's newest run must be there and must have built its bundled source.
 * Only the newest run of each counts, so a reused target folder with runs of an older crate version still checks.
 */
export function buildScriptsProblems(buildDir: string, expect: BuildScriptsExpect): string[] {
  const units = existsSync(buildDir) ? buildScriptUnits(buildDir) : [];
  const problems: string[] = [];
  // Only the service links aws-lc-sys; a worker-only build's folder may still hold an older run, not its own.
  if (expect.service) {
    const aws = newestRun(units, "aws-lc-sys");
    if (!aws) problems.push(`found no aws-lc-sys build script output in ${buildDir}`);
    else {
      const text = readFileSync(aws.output, "utf8");
      problems.push(...buildOutputProblems([{ crate: "aws-lc-sys", text }]));
      const lib = bundledAwsLcLib(expect.awsLcSysVersion);
      if (!text.split("\n").includes(`cargo:rustc-link-lib=static=${lib}`)) problems.push(`aws-lc-sys did not link its bundled AWS-LC (no static ${lib})`);
    }
  }
  const engine = newestRun(units, "transcribe-cpp-sys");
  if (!engine) problems.push(`found no transcribe-cpp-sys build script output in ${buildDir}`);
  else problems.push(...buildOutputProblems([{ crate: "transcribe-cpp-sys", text: readFileSync(engine.output, "utf8") }]));
  return problems;
}

/** The newest transcribe-cpp-sys build script run's static libraries (its `cmake --install` prefix's `lib/*.a`). */
export function engineLibraries(buildDir: string): string[] {
  const units = existsSync(buildDir) ? buildScriptUnits(buildDir) : [];
  const engine = newestRun(units, "transcribe-cpp-sys");
  // CMake installs to lib or, on some systems (GNUInstallDirs), lib64.
  const lib = engine ? ["lib", "lib64"].map((d) => join(engine.out, d)).find((d) => existsSync(d)) : undefined;
  if (!lib) return [];
  return readdirSync(lib).filter((f) => /^lib.+\.a$/.test(f)).sort().map((f) => join(lib, f));
}

/** What the instruction scan found in one library: VEX- or EVEX-encoded instructions, AVX2 ones among them, and a few of them. */
export interface LibraryScan {
  lib: string;
  vex: number;
  avx2: number;
  sample: string[];
}

/** The x86 prefixes that may come before a VEX or EVEX prefix: segment overrides and the address-size override. */
const vexLeading = new Set(["26", "2e", "36", "3e", "64", "65", "67"]);

/**
 * Counts the VEX- and EVEX-encoded instructions in `objdump -d -w` output (x86_64), by their encoding: after any
 * segment or address-size prefix, the first byte is c4 or c5 (VEX: AVX, AVX2, FMA, F16C, BMI2) or 62 (EVEX:
 * AVX-512), which in 64-bit mode is never a legacy instruction. Among them, AVX2 ones are integer and permute
 * instructions on ymm registers (`vp…`, gathers, `vinserti128`/`vextracti128`), not AVX's `vpermil…` and
 * `vperm2f128`.
 */
export function scanDisassembly(text: string): Omit<LibraryScan, "lib"> {
  let vex = 0;
  let avx2 = 0;
  const sample: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*[0-9a-f]+:\t((?:[0-9a-f]{2} )*[0-9a-f]{2})\s*\t(.*)$/.exec(line);
    if (!m) continue;
    const bytes = m[1].split(" ");
    let i = 0;
    while (i < bytes.length && vexLeading.has(bytes[i])) i++;
    if (!["c4", "c5", "62"].includes(bytes[i])) continue;
    vex++;
    const insn = m[2].trim().replace(/\s+/g, " ");
    if (sample.length < 5) sample.push(insn);
    const mnemonic = insn.split(" ")[0];
    const isAvx2 = /%ymm/.test(insn) && (/^vp/.test(mnemonic) || /^v(p?gather|inserti128|extracti128)/.test(mnemonic)) && !/^(vperm(il|2f128)|vptest)/.test(mnemonic);
    if (isAvx2) avx2++;
  }
  return { vex, avx2, sample };
}

/**
 * Whether the engine's static libraries hold the CPU level the variant asked for (switch-to-transcribe-cpp design
 * 3): on x86_64 the baseline's and the Vulkan build's (baseline CPU code) must hold no VEX or EVEX instruction, and
 * the v3 build's must hold AVX2 ones. The Rust part of the binary holds AVX code that picks its path at run time
 * (AWS-LC, the standard library), so only the engine's libraries are scanned. aarch64 builds have no such levels.
 */
export function instructionProblems(arch: Arch, variant: Variant, scans: LibraryScan[]): string[] {
  if (arch !== "x86_64") return [];
  if (!scans.length) return ["found no static library of the engine to scan"];
  const out: string[] = [];
  if (variant === "v3") {
    if (!scans.some((s) => s.avx2 > 0)) out.push(`the v3 build's libraries (${scans.map((s) => basename(s.lib)).join(", ")}) hold no AVX2 instruction: its CPU switches did not reach ggml`);
    return out;
  }
  for (const s of scans) {
    if (s.vex > 0) out.push(`${basename(s.lib)} holds ${s.vex} VEX or EVEX instruction${s.vex === 1 ? "" : "s"}, beyond the x86-64 baseline (${s.sample.join("; ")})`);
  }
  return out;
}

/**
 * Disassembles `lib` (an object file or static library) with objdump and scans it. awk keeps only the lines that
 * start with a VEX or EVEX prefix, since the whole disassembly is too large to hold, and counts every instruction
 * line. The scan fails closed: objdump failing (pipefail), or a library with no instruction at all, fails the
 * release instead of passing as "no AVX".
 */
export function scanLibrary(lib: string): Omit<LibraryScan, "lib"> & { instructions: number } {
  const insn = String.raw`^[[:space:]]*[0-9a-f]+:` + "\t";
  const vexLine = String.raw`^[[:space:]]*[0-9a-f]+:[[:space:]]+((26|2e|36|3e|64|65|67) )*(c4|c5|62) `;
  const script = `set -o pipefail; objdump -d -w "$1" | awk '/${insn}/ { n++ } /${vexLine}/ { print } END { print "instructions " n + 0 }'`;
  const r = spawnSync("bash", ["-c", script, "bash", lib], { encoding: "utf8", maxBuffer: 1 << 30 });
  if (r.status !== 0 || r.error) fail(`objdump ${lib} failed: ${r.error?.message ?? r.stderr.trim()}`);
  const instructions = Number(/^instructions (\d+)$/m.exec(r.stdout)?.[1] ?? 0);
  if (instructions === 0) fail(`objdump found no instruction in ${lib}`);
  return { ...scanDisassembly(r.stdout), instructions };
}

/** Disassembles each library with objdump and checks the variant's CPU level, failing the release on any problem. */
function instructionScan(buildDir: string, arch: Arch, variant: Variant): void {
  if (arch !== "x86_64") return;
  const scans: LibraryScan[] = [];
  for (const lib of engineLibraries(buildDir)) {
    const { instructions, ...scan } = scanLibrary(lib);
    scans.push({ lib, ...scan });
    console.log(`release: ${basename(lib)}: ${instructions} instructions`);
  }
  const problems = instructionProblems(arch, variant, scans);
  if (problems.length) fail(problems.join("\n"));
  console.log(`release: instruction scan: ${scans.map((s) => `${basename(s.lib)} ${s.vex} VEX/EVEX, ${s.avx2} AVX2`).join("; ")}: as expected for ${variant}`);
}

/**
 * No build script may run bindgen (switch-to-transcribe-cpp design 3): transcribe-cpp-sys ships its bindings for
 * every variant. `tree` is `cargo tree -e normal,build --prefix none` output for the variant's build.
 */
export function bindgenProblems(tree: string): string[] {
  const found = [...new Set(tree.split("\n").map((l) => /^bindgen v(\S+)/.exec(l.trim())?.[1]).filter((v) => v !== undefined))];
  return found.map((v) => `the build runs bindgen ${v}; transcribe-cpp-sys ships its bindings, so no build script may generate any`);
}

/** The newest run of `crate`'s build script among `units`: the one whose output was written last. */
function newestRun(units: BuildScriptUnit[], crate: string): BuildScriptUnit | undefined {
  return units
    .filter((u) => u.crate === crate && existsSync(u.output))
    .sort((a, b) => statSync(b.output).mtimeMs - statSync(a.output).mtimeMs)[0];
}

/** A build script run's saved output and its `OUT_DIR`, by crate name. */
export interface BuildScriptUnit {
  crate: string;
  output: string;
  out: string;
}

/**
 * The build script runs under a target's `build` folder, in either of cargo's layouts: `<crate>-<hash>/output`
 * and `<crate>-<hash>/out`, or (the newer build-dir layout) `<crate>/<hash>/run/stdout` and `<crate>/<hash>/out`.
 */
export function buildScriptUnits(buildDir: string): BuildScriptUnit[] {
  const units: BuildScriptUnit[] = [];
  for (const entry of readdirSync(buildDir)) {
    const dir = join(buildDir, entry);
    const flat = /^(.+)-[0-9a-f]{16}$/.exec(entry);
    if (flat) {
      units.push({ crate: flat[1], output: join(dir, "output"), out: join(dir, "out") });
      continue;
    }
    if (!statSync(dir).isDirectory()) continue;
    for (const hash of readdirSync(dir)) {
      units.push({ crate: entry, output: join(dir, hash, "run", "stdout"), out: join(dir, hash, "out") });
    }
  }
  return units;
}

/** The version of `name` in a Cargo.lock's text; undefined when it is not there, or there more than once. */
export function lockedVersion(lock: string, name: string): string | undefined {
  const versions = [...lock.matchAll(/^\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"/gm)].filter((m) => m[1] === name).map((m) => m[2]);
  return versions.length === 1 ? versions[0] : undefined;
}

/**
 * The source folder of crate `name` at `version` in cargo's registry under `cargoHome`, which the build has just
 * fetched it into. Read from the folder, not from `cargo metadata`, which resolves the whole workspace and fails
 * offline for crates the release does not build (test-mode's, other platforms').
 */
export function registryCratePath(cargoHome: string, name: string, version: string): string | undefined {
  const src = join(cargoHome, "registry", "src");
  if (!existsSync(src)) return undefined;
  for (const index of readdirSync(src).sort()) {
    const dir = join(src, index, `${name}-${version}`);
    if (existsSync(join(dir, "Cargo.toml"))) return dir;
  }
  return undefined;
}

/** The build-script check for the release build in `buildDir`, failing the release on any problem. */
function buildScriptsCheck(root: string, buildDir: string, variant: Variant): void {
  const lock = readFileSync(join(root, "modules", "earful", "Cargo.lock"), "utf8");
  const version = (name: string) => lockedVersion(lock, name) ?? fail(`${name} is not in Earful's Cargo.lock once`);
  const service = variantBinaries(variant).includes("earful");
  const problems = buildScriptsProblems(buildDir, { awsLcSysVersion: version("aws-lc-sys"), service });
  if (problems.length) fail(`${problems.join("\n")}\n(after a crate bump, a reused target folder may need \`cargo clean\`)`);
}

/**
 * Cargo config files the release build would read besides the repo's: `$CARGO_HOME/config[.toml]` and any
 * `.cargo/config[.toml]` in a folder above the repo. They can set a rustc wrapper, rustflags, a linker or [env]
 * (CFLAGS, GGML_*), the very inputs the allowlist keeps out, so the release refuses to build while one exists.
 */
export function foreignCargoConfigs(root: string, cargoHome: string): string[] {
  const found: string[] = [];
  const names = ["config", "config.toml"];
  for (const n of names) if (existsSync(join(cargoHome, n))) found.push(join(cargoHome, n));
  let dir = join(root, "..");
  for (;;) {
    for (const n of names) {
      const f = join(dir, ".cargo", n);
      if (existsSync(f) && !found.includes(f)) found.push(f);
    }
    const up = join(dir, "..");
    if (up === dir) break;
    dir = up;
  }
  return found;
}

/** The cargo features a variant's build turns on besides the defaults: the build and its test-mode check use these. */
export function variantFeatures(variant: Variant): string[] {
  return variant === "vulkan" ? ["vulkan"] : [];
}

/** The packages the release builds, each its binary of the same name: the service and its engine worker. */
export const releaseBinaries = ["earful", "earful-transcribe"] as const;

/**
 * The packages a variant's build makes: the baseline the service and its worker, the others only their worker, since
 * the release has one service, which runs every worker build (isolate-speech-engine design 9).
 */
export function variantBinaries(variant: Variant): (typeof releaseBinaries)[number][] {
  return variant === "baseline" ? [...releaseBinaries] : ["earful-transcribe"];
}

/** A variant's features for each package it builds, as cargo takes them for several packages: `<package>/<feature>`. */
function packageFeatures(variant: Variant): string[] {
  return variantBinaries(variant).flatMap((pkg) => variantFeatures(variant).map((f) => `${pkg}/${f}`));
}

/** The cargo-zigbuild arguments of a variant's build: its binaries (`variantBinaries`), in one run. */
export function buildArgs(arch: Arch, variant: Variant): string[] {
  const args = ["zigbuild", "--locked", "--release", "--manifest-path", "modules/earful/Cargo.toml"];
  for (const pkg of variantBinaries(variant)) args.push("-p", pkg, "--bin", pkg);
  args.push("--target", `${arch}-unknown-linux-gnu.${glibc}`);
  const features = packageFeatures(variant);
  if (features.length) args.push("--features", features.join(","));
  return args;
}

/** The `cargo tree` arguments that list what a variant's build compiles and runs, build scripts' dependencies included. */
export function treeArgs(arch: Arch, variant: Variant): string[] {
  const args = ["tree", "--locked", "--manifest-path", "modules/earful/Cargo.toml"];
  for (const pkg of variantBinaries(variant)) args.push("-p", pkg);
  args.push("-e", "normal,build", "--prefix", "none", "--target", `${arch}-unknown-linux-gnu`);
  const features = packageFeatures(variant);
  if (features.length) args.push("--features", features.join(","));
  return args;
}

/** Why a release step stopped. The CLI prints it and exits 1; tests catch it to see where a step stopped. */
export class ReleaseFailure extends Error {}

function fail(message: string): never {
  throw new ReleaseFailure(message);
}

function must(r: RunResult, what: string): RunResult {
  if (r.status !== 0) {
    console.error(r.output.trimEnd());
    fail(`${what} failed`);
  }
  return r;
}

// ---- ELF checks -------------------------------------------------------------------------------------------------

/** Which of a variant's binaries: the service, `earful`, or its speech engine worker, `earful-transcribe`. */
export type Binary = "service" | "worker";

/**
 * What a release binary may need from the system (ADR 0023): glibc (libc, libm and the loader; since glibc 2.34 the
 * rest is in libc), libasound for the service, and libvulkan for the Vulkan variant. Not libgcc_s or a C++ runtime:
 * zig links those statically. The worker never opens the microphone, so it may not need libasound
 * (isolate-speech-engine design 9).
 */
export function allowedLibraries(arch: Arch, variant: Variant, binary: Binary = "service"): Set<string> {
  const loader = arch === "x86_64" ? "ld-linux-x86-64.so.2" : "ld-linux-aarch64.so.1";
  const libs = ["libc.so.6", "libm.so.6", loader];
  if (binary === "service") libs.push("libasound.so.2");
  if (variant === "vulkan") libs.push("libvulkan.so.1");
  return new Set(libs);
}

export interface ElfInfo {
  machine: string | undefined;
  /** The GNU_STACK program header's flags, e.g. `RW`; undefined when there is none. */
  stack: string | undefined;
  needed: string[];
  interpreter: string | undefined;
  runpath: string[];
  glibcVersions: string[];
}

/** Reads `readelf -W -h -d -l -V` output. */
export function parseReadelf(text: string): ElfInfo {
  const machine = text.match(/^\s*Machine:\s+(.+?)\s*$/m)?.[1];
  const stack = text.match(/^\s*GNU_STACK(?:\s+0x[0-9a-f]+){5}\s+([RWE ]+?)\s+(?:0x[0-9a-f]+|\d+)\s*$/m)?.[1].replace(/\s+/g, "");
  const needed = [...text.matchAll(/\(NEEDED\)\s+Shared library: \[([^\]]+)\]/g)].map((m) => m[1]);
  const interpreter = text.match(/\[Requesting program interpreter: ([^\]]+)\]/)?.[1];
  const runpath = [...text.matchAll(/\((?:RUNPATH|RPATH)\)\s+Library r(?:un)?path: \[([^\]]*)\]/g)].map((m) => m[1]);
  const glibcVersions = [...new Set([...text.matchAll(/Name: GLIBC_(\d+(?:\.\d+)+)/g)].map((m) => m[1]))];
  return { machine, stack, needed, interpreter, runpath, glibcVersions };
}

const versionKey = (v: string) => v.split(".").map(Number);
function newer(a: string, b: string): boolean {
  const [x, y] = [versionKey(a), versionKey(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}

/** What is wrong with a release binary for `arch` and `variant`: libraries, loader, RUNPATH, glibc symbols. */
export function elfProblems(info: ElfInfo, arch: Arch, variant: Variant, binary: Binary = "service"): string[] {
  const out: string[] = [];
  const machine = arch === "x86_64" ? "Advanced Micro Devices X86-64" : "AArch64";
  if (info.machine !== machine) out.push(`is built for ${info.machine ?? "an unknown machine"}, not ${machine}`);
  if (info.stack === undefined || info.stack.includes("E")) out.push(`its stack is ${info.stack === undefined ? "not marked" : "executable"} (GNU_STACK ${info.stack ?? "missing"})`);
  const allowed = allowedLibraries(arch, variant, binary);
  const may = binary === "service" ? "glibc and libasound.so.2" : "glibc";
  for (const lib of info.needed) if (!allowed.has(lib)) out.push(`needs ${lib}, which is not allowed (ADR 0023: only ${may}${variant === "vulkan" ? ", and libvulkan.so.1 here" : ""})`);
  const loader = arch === "x86_64" ? "/lib64/ld-linux-x86-64.so.2" : "/lib/ld-linux-aarch64.so.1";
  if (info.interpreter !== loader) out.push(`its interpreter is ${info.interpreter ?? "missing"}, not ${loader}`);
  for (const p of info.runpath) out.push(`has a RUNPATH or RPATH (${p}); release binaries use the system's library paths`);
  for (const v of info.glibcVersions) if (newer(v, glibc)) out.push(`uses GLIBC_${v} symbols, newer than glibc ${glibc}`);
  return out;
}

/** Fails unless `file` is a valid release binary for `arch` and `variant`. */
export function elfCheck(file: string, arch: Arch, variant: Variant, binary: Binary = "service"): void {
  const r = must(run("readelf", ["-W", "-h", "-d", "-l", "-V", file], { cwd: "/" }), `readelf ${file}`);
  const info = parseReadelf(r.stdout);
  const problems = elfProblems(info, arch, variant, binary);
  if (problems.length) fail(`${file}:\n  ${problems.join("\n  ")}`);
  const newest = info.glibcVersions.reduce((a, b) => (newer(b, a) ? b : a), "0");
  console.log(`release: ${file}: ok (needs ${info.needed.join(", ")}; newest glibc symbol ${newest})`);
}

// ---- Earful -----------------------------------------------------------------------------------------------------

const dist = (root: string, module: string) => join(root, "dist", module);
const builtBinary = (root: string, arch: Arch, variant: Variant) => join(dist(root, "earful"), "build", arch, variant, "earful");
const builtWorker = (root: string, arch: Arch, variant: Variant) => join(dist(root, "earful"), "build", arch, variant, "earful-transcribe");

/** No release may ship these crates (switch-to-transcribe-cpp design 15, ADR 0022): any package named
 * `whisper-rs` or `whisper-rs-<something>` (`whisper-rs-sys`, a renamed fork), or one whose `links` key is
 * `whisper`, as whisper-rs-sys's is, so a vendored or renamed copy of the bindings is caught too. */
function bannedEngineCrate(p: { name: string; links?: string | null }): boolean {
  return p.name === "whisper-rs" || p.name.startsWith("whisper-rs-") || p.links === "whisper";
}

type CargoMetadata = {
  packages: Array<{ id: string; name: string; version: string; links?: string | null }>;
  workspace_members: string[];
  resolve: { nodes: Array<{ id: string; deps: Array<{ pkg: string; dep_kinds: Array<{ kind: string | null }> }> }> } | null;
};

/** The command the gate runs, from the repo root: Earful's workspace, as the release build resolves it. */
export const whisperGateArgs = ["metadata", "--format-version", "1", "--locked", "--manifest-path", "modules/earful/Cargo.toml"];

/** No release ships whisper-rs: what `cargo metadata` resolves for the workspace, without dev dependencies,
 * must hold no banned engine crate. Until `switch-to-transcribe-cpp` lands it does, so the gate fails every
 * release build, and with it the release dry run on pull requests that change release files. */
export function whisperGateProblems(meta: CargoMetadata): string[] {
  const nodes = new Map((meta.resolve?.nodes ?? []).map((n) => [n.id, n]));
  const packages = new Map(meta.packages.map((p) => [p.id, p]));
  const seen = new Set<string>();
  const todo = [...meta.workspace_members];
  while (todo.length) {
    const id = todo.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const d of nodes.get(id)?.deps ?? []) if (d.dep_kinds.some((k) => k.kind !== "dev")) todo.push(d.pkg);
  }
  const found = [...seen].map((id) => packages.get(id)).filter((p) => p !== undefined && bannedEngineCrate(p)).map((p) => `${p!.name} ${p!.version}`).sort();
  if (!found.length) return [];
  return [
    `the build would ship ${found.join(", ")}, and no release ships whisper-rs (ADR 0022): releases wait for ` +
      "switch-to-transcribe-cpp, so the release build and the release dry run, which pull requests that change " +
      "release files run, fail until switch-to-transcribe-cpp lands",
  ];
}

/** Runs a command; the release steps take one so tests can stand in for cargo. */
export type CommandRunner = typeof run;

/** Refuses the release before anything is built when the resolved graph holds whisper-rs. */
function whisperGate(root: string, runner: CommandRunner): void {
  const r = must(runner("cargo", whisperGateArgs, { cwd: root }), "cargo metadata");
  const problems = whisperGateProblems(JSON.parse(r.stdout) as CargoMetadata);
  if (problems.length) fail(problems.join("\n"));
}

/**
 * Builds one variant for this machine and copies its binaries to dist/earful/build/<arch>/<variant>/: `earful` (the
 * baseline only) and `earful-transcribe`.
 */
export function earfulBuild(root: string, variant: Variant, runner: CommandRunner = run): void {
  const arch = hostArch();
  if (!archVariants(arch).includes(variant)) fail(`there is no ${variant} variant on ${arch}`);
  whisperGate(root, runner);
  const targetDir = join(root, "target", "earful-release", `${arch}-${variant}`);
  console.log(`release: building Earful ${earfulVersion(root)} ${variant} for ${arch} (glibc ${glibc})`);
  // Test mode must not be in it (ADR 0021): the same check as `release-features-check`, for this variant's features.
  const testMode = variantBinaries(variant).flatMap((pkg) => checkRelease(root, { pkg, featureSets: [variantFeatures(variant)] }));
  if (testMode.length) fail(testMode.map(formatProblem).join("\n"));
  const cargoHome = process.env.CARGO_HOME || join(process.env.HOME ?? "/", ".cargo");
  const configs = foreignCargoConfigs(root, cargoHome);
  if (configs.length) fail(`cargo would read ${configs.join(", ")}, which can set a rustc wrapper, rustflags or [env] for the release build; move it away to build a release`);
  const vulkanLibDir = variant === "vulkan" ? must(run("pkg-config", ["--variable=libdir", "vulkan"], { cwd: root }), "pkg-config vulkan").stdout.trim() : "";
  const env = buildProcessEnv(arch, variant, targetDir, vulkanLibDir);
  const tree = must(run("cargo", treeArgs(arch, variant), { cwd: root, env, exactEnv: true }), "cargo tree");
  const bindgen = bindgenProblems(tree.stdout);
  if (bindgen.length) fail(bindgen.join("\n"));
  const r = run("cargo", buildArgs(arch, variant), { cwd: root, env, exactEnv: true });
  process.stdout.write(r.output);
  if (r.status !== 0) fail(`the ${variant} build failed`);
  const out = builtBinary(root, arch, variant);
  mkdirSync(join(out, ".."), { recursive: true });
  const buildDir = join(targetDir, `${arch}-unknown-linux-gnu`, "release", "build");
  buildScriptsCheck(root, buildDir, variant);
  instructionScan(buildDir, arch, variant);
  if (variant === "baseline") {
    copyFileSync(join(targetDir, `${arch}-unknown-linux-gnu`, "release", "earful"), out);
    elfCheck(out, arch, variant);
  }
  const worker = builtWorker(root, arch, variant);
  copyFileSync(join(targetDir, `${arch}-unknown-linux-gnu`, "release", "earful-transcribe"), worker);
  elfCheck(worker, arch, variant, "worker");
}

/** The commit time, so archives are the same for the same commit. */
function sourceDate(root: string): number {
  const r = run("git", ["log", "-1", "--format=%ct"], { cwd: root });
  return r.status === 0 ? Number(r.stdout.trim()) : 0;
}

/** Whether this CPU has what the v3 build needs (as `earful::variant::cpu_has_v3` checks). */
export function cpuHasV3(cpuinfo: string): boolean {
  const flags = new Set(cpuinfo.match(/^flags\s*:(.*)$/m)?.[1].trim().split(/\s+/) ?? []);
  return ["avx", "avx2", "fma", "f16c", "bmi2"].every((f) => flags.has(f));
}

/** Packs this arch's variants into dist/earful/<tarball>, then unpacks and runs it. */
export function earfulPack(root: string): void {
  const arch = hostArch();
  const version = earfulVersion(root);
  const top = earfulTarballDir(version, arch);
  // The notices must match what is packed: the same crates and build tools (scripts/notices.ts).
  const notices = checkNotices(root);
  if (notices.length) fail(`${noticesPath} is not current:\n  ${notices.map(formatProblem).join("\n  ")}`);
  const stage = join(dist(root, "earful"), "stage");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, top, "libexec"), { recursive: true });
  // The one service: the baseline build's (isolate-speech-engine design 9).
  const service = builtBinary(root, arch, "baseline");
  if (!existsSync(service)) fail(`${service} is missing; run \`just earful-release-build baseline\` first`);
  // Artifacts lose the executable bit between workflow jobs; checking again catches a binary from elsewhere.
  elfCheck(service, arch, "baseline");
  copyFileSync(service, join(stage, top, "earful"));
  chmodSync(join(stage, top, "earful"), 0o755);
  for (const variant of archVariants(arch)) {
    const worker = builtWorker(root, arch, variant);
    if (!existsSync(worker)) fail(`${worker} is missing; run \`just earful-release-build ${variant}\` first`);
    elfCheck(worker, arch, variant, "worker");
    const workerDest = join(stage, top, workerPath(variant));
    copyFileSync(worker, workerDest);
    chmodSync(workerDest, 0o755);
  }
  const hashes = archVariants(arch).map((v) => ({ name: basename(workerPath(v)), sha256: sha256(join(stage, top, workerPath(v))) }));
  writeFileSync(join(stage, top, workerHashesPath), workerHashList(hashes));
  chmodSync(join(stage, top, workerHashesPath), 0o644);
  copyFileSync(join(root, "LICENSE"), join(stage, top, "LICENSE"));
  copyFileSync(join(root, noticesPath), join(stage, top, "THIRD-PARTY-NOTICES"));
  copyFileSync(join(root, "modules/earful/README.md"), join(stage, top, "README.md"));
  const tarball = join(dist(root, "earful"), earfulTarball(version, arch));
  const tar = tarball.replace(/\.gz$/, "");
  rmSync(tarball, { force: true });
  must(run("tar", ["--sort=name", "--format=gnu", "--owner=0", "--group=0", "--numeric-owner", `--mtime=@${sourceDate(root)}`, "-C", stage, "-cf", tar, top], { cwd: root }), "tar");
  must(run("gzip", ["-n", "-9", tar], { cwd: root }), "gzip");
  rmSync(stage, { recursive: true, force: true });
  console.log(`release: wrote ${tarball}`);
  smokeTest(tarball, arch, version);
}

/** Runs a release binary; with `exact`, in `env` alone (the worker refuses any variable it was not given). */
type Runner = (exe: string, args: string[], env?: Record<string, string>, exact?: boolean) => RunResult;

/**
 * How to start the release binaries here. On a regular distribution (CI's Ubuntu 22.04) they run as they are.
 * A host whose loader finds no `libasound.so.2` for them (NixOS) can only run them through the dev shell's
 * alsa-lib with the glibc it was built against, by starting that glibc's loader explicitly; that is fine for a
 * local dry run, but in CI a missing libasound is a failure, since every target system has one (ADR 0023). Run
 * that way, /proc/self/exe is the loader, beside which no worker is (`versionWorkerProblems`).
 */
function hostRunner(probe: string, arch: Arch, cwd: string): { run: Runner; direct: boolean; prefix: string[] } {
  const direct: Runner = (exe, args, env, exact) => run(exe, args, { cwd, env, exactEnv: exact });
  const r = direct(probe, ["version", "--json"]);
  if (!(r.status === 127 && /libasound/.test(r.output))) return { run: direct, direct: true, prefix: [] };
  if (process.env.CI) fail(`this runner has no libasound.so.2, which every target system has:\n${r.output}`);
  const libdir = (pkg: string) => must(run("pkg-config", ["--variable=libdir", pkg], { cwd }), `pkg-config ${pkg}`).stdout.trim();
  const alsa = libdir("alsa");
  const dyn = must(run("readelf", ["-d", join(alsa, "libasound.so.2")], { cwd }), "readelf libasound").stdout;
  const glibcDir = dyn.match(/Library runpath: \[([^\]:]+)/)?.[1];
  if (!glibcDir) fail("cannot find the glibc of the dev shell's alsa-lib");
  const loader = join(glibcDir, arch === "x86_64" ? "ld-linux-x86-64.so.2" : "ld-linux-aarch64.so.1");
  const path = [glibcDir, alsa, libdir("vulkan")].join(":");
  console.log(`release: smoke: note: this host has no usable libasound.so.2 (NixOS?); running the binaries with the dev shell's alsa-lib through ${loader}`);
  const prefix = [loader, "--library-path", path];
  return { run: (exe, args, env, exact) => run(prefix[0], [...prefix.slice(1), exe, ...args], { cwd, env, exactEnv: exact }), direct: false, prefix };
}

/**
 * Starts `earful serve` (the command after `$1`, the runtime folder) in the background, waits for its connection file,
 * then, as another process of the same user (this shell, its parent, which Yama's `ptrace_scope` 1 still lets attach),
 * tries `/proc/<pid>/environ` and `/proc/<pid>/mem`, and stops the service. Its lines are for
 * {@link serviceProtectionProblems}.
 */
const serviceProtectionScript = `run=$1; shift
"$@" serve >/dev/null 2>"$run/serve.log" &
pid=$!
i=0
while [ ! -s "$run/earful/connection.json" ] && [ "$i" -lt 300 ] && kill -0 "$pid" 2>/dev/null; do
  i=$((i + 1))
  sleep 0.1 # // timing: a poll for the connection file, bounded by the count; not a limit
done
if [ -s "$run/earful/connection.json" ]; then
  echo listening
  if cat "/proc/$pid/environ" >/dev/null 2>&1; then echo "environ: readable"; else echo "environ: refused"; fi
  # Opened in this shell itself, not a subshell: only the service's parent passes Yama's ancestor rule.
  if { true; } 2>/dev/null 3<"/proc/$pid/mem"; then echo "mem: opened"; else echo "mem: refused"; fi
else
  echo "no connection file"
  cat "$run/serve.log"
fi
kill "$pid" 2>/dev/null
wait "$pid" 2>/dev/null
exit 0
`;

/**
 * Why the release service's `/proc` is not closed to other processes of its user (isolate-speech-engine design 2b,
 * task 4.6): it must not be dumpable, so its environment cannot be read and its memory cannot be opened. From the
 * lines of {@link serviceProtectionScript}.
 */
export function serviceProtectionProblems(output: string): string[] {
  const lines = output.split("\n");
  if (!lines.includes("listening")) return [`earful serve did not listen, so its /proc was not checked: ${output.trim().replaceAll("\n", " | ")}`];
  const out: string[] = [];
  if (lines.includes("environ: readable")) out.push("its /proc/<pid>/environ is readable by another process of its user: the service is dumpable");
  else if (!lines.includes("environ: refused")) out.push("its /proc/<pid>/environ was not checked");
  if (lines.includes("mem: opened")) out.push("its /proc/<pid>/mem could be opened by another process of its user: the service is dumpable");
  else if (!lines.includes("mem: refused")) out.push("its /proc/<pid>/mem was not checked");
  return out;
}

/** Unpacks a tarball and runs its `earful` and the worker builds this machine can run (task 4.3, 4.4). */
export function smokeTest(tarball: string, arch: Arch, version: string): void {
  const dir = mkdtempSync(join(tmpdir(), "rel-smoke-"));
  try {
    must(run("tar", ["-xzf", tarball, "-C", dir], { cwd: dir }), "unpacking the tarball");
    const top = join(dir, earfulTarballDir(version, arch));
    const files = [...listTree(top)].sort();
    const want = tarballFiles(arch);
    if (files.join() !== want.join()) fail(`the tarball holds ${files.join(", ")}, not ${want.join(", ")}`);
    const host = hostRunner(join(top, "earful"), arch, dir);
    // The one service: its version and its pinned worker builds (the CPU features are each build's report, below).
    {
      // The worker's report needs a models folder: the smoke test's own.
      const r = host.run(join(top, "earful"), ["version", "--json"], { XDG_DATA_HOME: join(dir, "data") });
      const workerProblems = versionWorkerProblems(r.status, r.stdout, version, host.direct);
      if (workerProblems.length) fail(`earful version --json: ${workerProblems.join("; ")}\n${r.output}`);
      const out = JSON.parse(r.stdout) as { version: string };
      if (out.version !== version) fail(`earful prints version ${out.version}, not ${version}`);
      console.log(`release: smoke: earful version --json: ${r.stdout.trim()}`);
    }
    // The worker builds: exactly the listed ones, each its listed hash, and each reports, confined, this version.
    const found = new Map(readdirSync(join(top, "libexec")).filter((f) => /^earful-transcribe(-[a-z0-9]+)?$/.test(f)).map((f) => [f, sha256(join(top, "libexec", f))]));
    const hashProblems = workerHashProblems(parseWorkerHashes(readFileSync(join(top, workerHashesPath), "utf8")), found);
    if (hashProblems.length) fail(`the tarball's worker builds: ${hashProblems.join("; ")}`);
    console.log(`release: smoke: ${workerHashesPath}: ${[...found.keys()].sort().join(", ")} match`);
    const models = join(dir, "models");
    const cache = join(dir, "shader-cache");
    mkdirSync(models, { mode: 0o700 });
    mkdirSync(cache, { mode: 0o700 });
    // As the service starts it: in an empty environment (design 3).
    const runReport = (variant: Variant) => host.run(join(top, workerPath(variant)), workerReportArgs(variant, process.pid, models, cache), {}, true);
    const report = (variant: Variant, r = runReport(variant)) => {
      const exe = workerPath(variant);
      must(r, `${exe} --report`);
      const problems = reportProblems(r.stdout, version, { vulkan: variant === "vulkan", cpu: { arch, variant } });
      if (problems.length) fail(`${exe}: ${problems.join("; ")}`);
      console.log(`release: smoke: ${exe} --report: ${r.stdout.trim()} (CPU features as expected for ${variant})`);
    };
    report("baseline");
    if (arch === "x86_64") {
      if (cpuHasV3(readFileSync("/proc/cpuinfo", "utf8"))) report("v3");
      else console.log("release: smoke: this CPU has no AVX2, so earful-transcribe-v3 was not run");
    }
    // The Vulkan worker's own start is the probe (design 9). Where it finds a device, its report lists one. Without
    // one (CI's runners have no render node) it must refuse as the Vulkan build does, which a CPU build under its
    // name would not. Without a Vulkan loader the system's loader stops it before `main`.
    const vk = runReport("vulkan");
    const noLoader = vk.status === 127 || /libvulkan/.test(vk.output);
    if (vk.status === 0) report("vulkan", vk);
    else if (noLoader) console.log("release: smoke: no Vulkan loader here, so earful-transcribe-vulkan was not run");
    else {
      const problems = vulkanRefusalProblems(vk.status, vk.output);
      if (problems.length) fail(problems.join("; "));
      console.log(`release: smoke: ${workerPath("vulkan")} --report without a GPU: ${noRenderNode} (the Vulkan build's refusal)`);
    }
    console.log(`release: smoke: \`earful serve\` ${vk.status === 0 ? "would run earful-transcribe-vulkan" : "stays on a CPU worker build"}`);
    must(host.run(join(top, "earful"), ["serve", "--help"]), "earful serve --help");
    console.log(`release: smoke: earful serve --help: ok${host.direct ? "" : " (run through the loader)"}`);
    // The service closes its /proc to other processes of its user (design 2b), in its own folders.
    {
      const runtime = join(dir, "run");
      mkdirSync(runtime, { mode: 0o700 });
      const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(dir, "home"), XDG_RUNTIME_DIR: runtime, XDG_CONFIG_HOME: join(dir, "config"), XDG_DATA_HOME: join(dir, "data"), XDG_CACHE_HOME: join(dir, "cache") };
      const r = must(run("sh", ["-c", serviceProtectionScript, "sh", runtime, ...host.prefix, join(top, "earful")], { cwd: dir, env, exactEnv: true }), "earful serve's /proc check");
      const problems = serviceProtectionProblems(r.stdout);
      if (problems.length) fail(`earful serve: ${problems.join("; ")}`);
      console.log(`release: smoke: earful serve: its /proc/<pid>/environ and mem are closed to other processes of its user${host.direct ? "" : " (run through the loader)"}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function* listTree(dir: string, prefix = ""): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) yield* listTree(join(dir, e.name), rel);
    else yield rel;
  }
}

// ---- The mod ----------------------------------------------------------------------------------------------------

/** Files of the mod folder that `herdr-app check` writes and that are not part of the mod (design 1). */
const generated = new Set(["gpui-kit.d.ts", "jsconfig.json"]);
/** herdr.dev/mods wants these next to the mod (design 5, add-voice-dictation task 8.2). */
export const modExtras = ["RECIPE.md", "preview.png"];

/** The licence goes in too, from the repository root, so whoever passes the zip on has it. */
export const modLicense = "LICENSE";

/** What a mod zip lacks (by its `unzip -Z1` listing): `keys.json` too, which the gallery keeps beside RECIPE.md. */
export function modZipMissing(listing: string[]): string[] {
  return [...modExtras, modLicense, "earful.lock.json", "keys.json"].filter((f) => !listing.includes(f));
}

/** The mod's journey hooks (`mod/lib/journey.js`), as a release must ship them: turned off. */
export const journeyHooksPath = "lib/journey.js";

/**
 * Why `text`, a mod's `lib/journey.js`, must not be released: the journeys' copy of it (journey mode on, a
 * loopback release server) or anything else that is not the shipped form. Nothing when it is that form.
 */
export function journeyHookProblems(text: string | null): string[] {
  if (text === null) return [`the mod has no ${journeyHooksPath}`];
  const code = text.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ").trim();
  const shipped = "export const JOURNEY = false; export function testRelease(_url) { return false; }";
  return code === shipped ? [] : [`${journeyHooksPath} is not the shipped form, with journey mode off and no test release server (${shipped})`];
}

/** The size the gallery draws its cards at (herdr.dev/mods); a card picture is 16:10 and at least this wide. */
const cardSize = { width: 960, height: 600 };
/** The largest card picture the gallery takes, in bytes. */
const cardMaxBytes = 2 * 1024 * 1024;

/**
 * Why herdr.dev/mods would show no picture for `bytes` as `preview.png`, or nothing. Its processor shows a plain
 * static PNG only: 0.1.2's animated PNG (an `acTL` chunk), a JPEG named `.png` and an 8.5 MB PNG all showed none.
 */
export function cardProblems(bytes: Buffer): string[] {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(signature) || bytes.toString("latin1", 12, 16) !== "IHDR") return ["it is not a PNG"];
  const problems: string[] = [];
  for (let at = 8; at + 8 <= bytes.length; at += 12 + bytes.readUInt32BE(at)) {
    if (bytes.toString("latin1", at + 4, at + 8) === "acTL") {
      problems.push("it is an animated PNG (it has an acTL chunk); the gallery shows only a static PNG");
      break;
    }
  }
  const [width, height] = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (width * cardSize.height !== height * cardSize.width || width < cardSize.width) {
    problems.push(`it is ${width} x ${height}; the gallery draws cards at ${cardSize.width} x ${cardSize.height}, so it wants 16:10 and at least ${cardSize.width} wide`);
  }
  if (bytes.length >= cardMaxBytes) problems.push(`it has ${bytes.length} bytes; the gallery wants under 2 MB`);
  return problems;
}

/** Zips the mod folder, RECIPE.md, preview.png and LICENSE into dist/herdr-voice/herdr-voice-<version>.zip. */
export function modPack(root: string): void {
  const version = modVersion(root);
  const out = dist(root, "herdr-voice");
  const stage = join(out, "stage");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const files: string[] = [];
  for (const f of listTree(join(root, "modules/herdr-voice/mod"))) {
    if (generated.has(f)) continue;
    mkdirSync(join(stage, f, ".."), { recursive: true });
    copyFileSync(join(root, "modules/herdr-voice/mod", f), join(stage, f));
    files.push(f);
  }
  const hooks = join(stage, journeyHooksPath);
  const hookProblems = journeyHookProblems(existsSync(hooks) ? readFileSync(hooks, "utf8") : null);
  if (hookProblems.length > 0) fail(`modules/herdr-voice/mod: ${hookProblems.join("; ")}`);
  for (const f of modExtras) {
    const src = join(root, "modules/herdr-voice", f);
    if (existsSync(src)) {
      const card = f === "preview.png" ? cardProblems(readFileSync(src)) : [];
      if (card.length > 0) fail(`modules/herdr-voice/preview.png is no card the gallery shows: ${card.join("; ")}`);
      copyFileSync(src, join(stage, f));
      files.push(f);
    } else {
      console.log(`release: note: modules/herdr-voice/${f} is missing; \`release-publish herdr-voice --publish\` refuses a zip without it`);
    }
  }
  copyFileSync(join(root, modLicense), join(stage, modLicense));
  files.push(modLicense);
  const date = new Date(sourceDate(root) * 1000);
  for (const f of files) utimesSync(join(stage, f), date, date);
  const zip = join(out, `herdr-voice-${version}.zip`);
  rmSync(zip, { force: true });
  must(run("zip", ["-X", "-D", "-q", zip, ...files.sort()], { cwd: stage }), "zip");
  rmSync(stage, { recursive: true, force: true });
  console.log(`release: wrote ${zip} (${files.join(", ")})`);
  const installer = join(out, installerAsset);
  writeFileSync(installer, installerFor(root, version));
  chmodSync(installer, 0o755);
  console.log(`release: wrote ${installer}`);
}

// ---- Publishing -------------------------------------------------------------------------------------------------

export type ReleaseModule = "earful" | "herdr-voice";

/** The files a module's release attaches, besides SHA256SUMS. */
export function expectedAssets(module: ReleaseModule, version: string, arches: readonly Arch[] = earfulArches): string[] {
  if (module === "earful") return [...arches.map((a) => earfulTarball(version, a)), schemaAsset];
  return [`herdr-voice-${version}.zip`, installerAsset];
}

/**
 * Why dist/herdr-voice/install.sh in `dir` is not the installer of `version`: missing, or not the template with the
 * versions written in. A missing one is also refused as a missing asset; this names the fix.
 */
export function installerProblems(root: string, dir: string, version: string): string[] {
  const installer = join(dir, installerAsset);
  if (!existsSync(installer)) return [`dist/herdr-voice/${installerAsset} is missing; run \`just herdr-voice-release-pack\``];
  let expected: string;
  try {
    expected = installerFor(root, version);
  } catch (e) {
    return [`cannot write the installer: ${(e as Error).message}`];
  }
  if (readFileSync(installer, "utf8") === expected) return [];
  return [`dist/herdr-voice/${installerAsset} is not ${installerTemplate} with version ${version} and Earful ${lockedEarfulVersion(root)}; run \`just herdr-voice-release-pack\``];
}

/** The installer a mod release publishes, from the template in `root` (add-curl-installer design 1). */
export function installerFor(root: string, version: string): string {
  return renderInstaller(readFileSync(join(root, installerTemplate), "utf8"), version, lockedEarfulVersion(root));
}

/**
 * The `gh` arguments that publish a release's draft. GitHub would mark whichever release came last Latest, and an
 * Earful release often comes last; the release people want is the mod's, so a stable herdr-voice release is marked
 * Latest and every other one is not (add-mod-gallery design 4).
 */
export function undraftArgs(module: ReleaseModule, version: string): string[] {
  const latest = module === "herdr-voice" && !version.includes("-");
  return ["release", "edit", releaseTag(module, version), "--draft=false", latest ? "--latest" : "--latest=false"];
}

/** The tags at HEAD that belong to `module`. */
function tagsAtHead(root: string, module: string): string[] {
  const r = run("git", ["tag", "--points-at", "HEAD", "--list", `${module}-v*`], { cwd: root });
  return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : [];
}

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/**
 * Checks a module's release in dist/<module>/, writes SHA256SUMS and, with `publish`, creates the GitHub release:
 * first as a draft with every file, then published, so a failure leaves at most a draft (all or nothing).
 */
export async function publish(root: string, module: ReleaseModule, opts: { publish: boolean; hostOnly: boolean }): Promise<void> {
  const version = module === "earful" ? earfulVersion(root) : modVersion(root);
  const tag = releaseTag(module, version);
  const dir = dist(root, module);
  mkdirSync(dir, { recursive: true });
  const dry = !opts.publish;
  const problems: string[] = [];
  if (opts.publish && opts.hostOnly) fail("--host-only is for local dry runs; a release has every architecture");

  // Only a commit on main is released (ADR 0005): a tag on an unreviewed branch must not publish.
  const onMain = run("git", ["merge-base", "--is-ancestor", "HEAD", "origin/main"], { cwd: root });
  if (onMain.status !== 0) {
    const msg = onMain.status === 1 ? "HEAD is not on origin/main; release only merged commits" : `cannot tell whether HEAD is on origin/main (${onMain.output.trim()}); fetch origin/main`;
    if (dry) console.log(`release: dry run: ${msg}`);
    else problems.push(msg);
  }
  const tags = tagsAtHead(root, module);
  if (!tags.includes(tag)) {
    const msg = tags.length ? `HEAD is tagged ${tags.join(", ")}, but the version is ${version}: tag ${tag}` : `HEAD has no tag ${tag}`;
    if (dry) console.log(`release: dry run: ${msg} (a release needs it)`);
    else problems.push(msg);
  }

  // The release notes are the change log's section for this version; a release without them is refused.
  const logPath = `modules/${module}/CHANGELOG.md`;
  const log = existsSync(join(root, logPath)) ? readFileSync(join(root, logPath), "utf8") : "";
  const notes = changelogSection(log, version);
  for (const problem of releaseNotesProblems(log, version, true)) {
    const msg = `${logPath} ${problem}`;
    if (dry) console.log(`release: dry run: ${msg}`);
    else problems.push(msg);
  }

  if (module === "earful") copyFileSync(join(root, schemaPath), join(dir, schemaAsset));
  const arches = opts.hostOnly ? [hostArch()] : earfulArches;
  const assets = expectedAssets(module, version, arches);
  for (const a of assets) if (!existsSync(join(dir, a))) problems.push(`dist/${module}/${a} is missing`);
  const unexpected = readdirSync(dir).filter((f) => statSync(join(dir, f)).isFile() && f !== sumsAsset && f !== notesAsset && !assets.includes(f));
  if (unexpected.length) problems.push(`dist/${module}/ also holds ${unexpected.join(", ")}; remove them`);

  if (module === "herdr-voice") {
    // A mod that pins no Earful yet, or lacks what herdr.dev/mods needs, is packed and listed in a dry run, but
    // not released.
    const soft = (m: string) => (dry ? console.log(`release: dry run: ${m}`) : problems.push(m));
    const lock = await checkEarfulLock(root);
    for (const n of lock.notes) soft(n);
    for (const p of lock.problems) problems.push(`${p.file}: ${p.rule}: ${p.message}`);
    if (existsSync(join(dir, installerAsset))) problems.push(...installerProblems(root, dir, version));
    const zip = join(dir, `herdr-voice-${version}.zip`);
    if (existsSync(zip)) {
      const listing = must(run("unzip", ["-Z1", zip], { cwd: dir }), "unzip -Z1").stdout.split("\n");
      for (const f of modZipMissing(listing)) soft(`the zip has no ${f}`);
    }
  }
  if (problems.length) fail(`cannot release ${tag}:\n  ${problems.join("\n  ")}`);

  const sums = new Map(assets.map((a) => [a, sha256(join(dir, a))]));
  writeFileSync(join(dir, sumsAsset), formatSums(sums));
  const files = [...assets, sumsAsset].map((a) => join(dir, a));
  console.log(`release: ${tag}${version.includes("-") ? " (pre-release)" : ""}:`);
  for (const f of files) console.log(`  ${basename(f)}  ${statSync(f).size} bytes  sha256 ${sha256(f)}`);

  const notesFile = join(dir, notesAsset);
  writeFileSync(notesFile, `${notes ?? ""}\n`);
  const create = ["release", "create", tag, "--draft", "--verify-tag", "--title", `${module} ${version}`, "--notes-file", notesFile];
  if (version.includes("-")) create.push("--prerelease");
  create.push(...files);
  const undraft = undraftArgs(module, version);
  if (dry) {
    console.log("release: dry run: would run");
    console.log(`  gh ${create.map((a) => (a.includes(" ") ? JSON.stringify(a) : a)).join(" ")}`);
    console.log(`  gh ${undraft.join(" ")}`);
    console.log("release: dry run: nothing was published");
    return;
  }
  const existing = run("gh", ["release", "view", tag, "--json", "isDraft", "--jq", ".isDraft"], { cwd: root });
  if (existing.status === 0) {
    if (existing.stdout.trim() !== "true") fail(`release ${tag} is already published`);
    console.log(`release: removing the draft of ${tag} left by an earlier attempt`);
    must(run("gh", ["release", "delete", tag, "--yes"], { cwd: root }), "gh release delete");
  }
  must(run("gh", create, { cwd: root }), "gh release create");
  must(run("gh", undraft, { cwd: root }), "gh release edit --draft=false");
  console.log(`release: published ${tag}`);
}

/** Everything a release does on this machine except publishing: every variant for this arch, both packs, both
 * publish checks as dry runs (ADR 0004). `mod-check` runs first, from the recipe. */
export async function dryRun(root: string, runner: CommandRunner = run): Promise<void> {
  const arch = hostArch();
  whisperGate(root, runner);
  for (const variant of archVariants(arch)) earfulBuild(root, variant);
  earfulPack(root);
  await publish(root, "earful", { publish: false, hostOnly: true });
  modPack(root);
  await publish(root, "herdr-voice", { publish: false, hostOnly: true });
  console.log(`release: dry run done for ${arch}; the other architecture is built by the release workflow`);
}

/**
 * The `binary_bytes` metric line of nightly-performance (design 5): the size of the x86_64 release folder's builds
 * (isolate-speech-engine design 13), the baseline `earful` and the three worker builds that `earful-build baseline`,
 * `v3` and `vulkan` wrote, as `{"metric", "value", "unit"}`. A missing build, one whose section table readelf cannot
 * show, or one that carries debug info (`.debug_*` or compressed `.zdebug_*`: a build that is not the release's)
 * fails. The symbol tables stay: the release ships them.
 */
export function binaryBytes(root: string, sections: (file: string) => string = readSections): string {
  const builds: [Variant, string][] = [
    ["baseline", "earful"],
    ["baseline", "earful-transcribe"],
    ["v3", "earful-transcribe"],
    ["vulkan", "earful-transcribe"],
  ];
  let total = 0;
  for (const [variant, name] of builds) {
    const rel = `dist/earful/build/x86_64/${variant}/${name}`;
    const file = join(root, rel);
    if (!existsSync(file)) fail(`${rel} is missing; build it with \`just earful-release-build ${variant}\` on x86_64 first`);
    const table = sections(file);
    if (!/^Section Headers:/m.test(table)) fail(`readelf found no section table in ${rel}, so it cannot tell whether it carries debug info`);
    const debug = [...new Set([...table.matchAll(/\s(\.z?debug_[a-z_]+)\s/g)].map((m) => m[1]))];
    if (debug.length) fail(`${rel} carries debug info (${debug.join(", ")}), so it is not a release build`);
    total += statSync(file).size;
  }
  return JSON.stringify({ metric: "binary_bytes", value: total, unit: "bytes" });
}

function readSections(file: string): string {
  return must(run("readelf", ["-W", "-S", file], { cwd: "/" }), `readelf ${file}`).stdout;
}

// ---- CLI --------------------------------------------------------------------------------------------------------

const usage = "usage: node scripts/release.ts earful-build <baseline|v3|vulkan> | earful-size | earful-pack | mod-pack | dry-run | publish <earful|herdr-voice> [--publish] [--host-only]";

if (import.meta.main) {
  try {
    // Recipes run from the repo root; tests run it in a fixture tree.
    const root = process.cwd();
    const [cmd, ...args] = process.argv.slice(2);
    if (cmd === "earful-build" && args.length === 1 && (variants as readonly string[]).includes(args[0])) earfulBuild(root, args[0] as Variant);
    else if (cmd === "earful-size" && args.length === 0) console.log(binaryBytes(root));
    else if (cmd === "earful-pack" && args.length === 0) earfulPack(root);
    else if (cmd === "mod-pack" && args.length === 0) modPack(root);
    else if (cmd === "dry-run" && args.length === 0) await dryRun(root);
    else if (cmd === "publish" && (args[0] === "earful" || args[0] === "herdr-voice") && args.slice(1).every((a) => a === "--publish" || a === "--host-only")) {
      await publish(root, args[0], { publish: args.includes("--publish"), hostOnly: args.includes("--host-only") });
    } else {
      console.error(usage);
      process.exit(2);
    }
  } catch (e) {
    if (!(e instanceof ReleaseFailure)) throw e;
    console.error(`release: ${e.message}`);
    process.exit(1);
  }
}
