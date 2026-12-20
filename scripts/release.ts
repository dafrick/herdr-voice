// Release builds, packs and publishing for Earful and the mod (add-repo-foundation design 5, tasks 4.1-4.4; ADR
// 0003, 0004, 0005, 0016, 0017). The just recipes in the root justfile run it; the release workflows run those.
//
//   node scripts/release.ts earful-build <baseline|v3|vulkan>   build one Earful variant for this machine's arch
//   node scripts/release.ts earful-pack                         pack this arch's variants into one tarball, test it
//   node scripts/release.ts mod-pack                            zip the mod with RECIPE.md, preview.png and LICENSE
//   node scripts/release.ts publish <earful|herdr-voice> [--publish] [--host-only]
//   node scripts/release.ts dry-run                             all of the above for this arch, without publishing
//
// `publish` without `--publish` is a dry run: it writes SHA256SUMS and prints what it would publish (ADR 0004).
// It works on the current folder, the repo root. Everything goes to dist/<module>/ (git-ignored); builds use
// target/earful-release/.
//
// Earful's release binaries must run on glibc 2.35 and need no system library but libasound.so.2 (ADR 0017). The
// dev shell's own compiler links against Nix's newer glibc, so release builds link with zig through
// cargo-zigbuild, which targets glibc 2.35 (`<triple>.2.35`) and links its own C++ runtime statically. `elfCheck`
// verifies the result.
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
  changelogSection, earfulArches, earfulTarball, earfulTarballDir, earfulVersion, formatSums, modVersion, releaseNotesProblems, releaseTag, schemaAsset, schemaPath, sumsAsset,
} from "./lib/release.ts";
import type { Arch } from "./lib/release.ts";

/** The release notes written next to SHA256SUMS: the change log section, passed to `gh` as a file. */
const notesAsset = "NOTES.md";

/** The glibc release binaries are built against (ADR 0017). */
export const glibc = "2.35";

/** The variants of Earful in a release tarball (add-voice-dictation design 5 and 18). */
export const variants = ["baseline", "v3", "vulkan"] as const;
export type Variant = (typeof variants)[number];

/** The variants built for an architecture: x86-64-v3 exists only on x86_64. */
export function archVariants(arch: Arch): Variant[] {
  return arch === "x86_64" ? ["baseline", "v3", "vulkan"] : ["baseline", "vulkan"];
}

/** Where a variant sits in the tarball; the baseline is the entry point (crates/earful/src/variant.rs). */
export function variantPath(variant: Variant): string {
  return variant === "baseline" ? "earful" : `libexec/earful-${variant}`;
}

/** The documents next to the binaries in every tarball: Earful's licence, the third-party notices (task 4.5), the README. */
export const tarballDocs = ["LICENSE", "THIRD-PARTY-NOTICES", "README.md"];

/** Every file of this arch's tarball, below its top folder, sorted. */
export function tarballFiles(arch: Arch): string[] {
  return [...tarballDocs, ...archVariants(arch).map(variantPath)].sort();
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
 * What `earful version --json` must report as `cpu_features` (ggml's compile-time CPU features) for each variant,
 * so the smoke test proves the GGML_* settings reached CMake and ggml's CPU backend is linked.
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
 * The environment of a variant's build. [env] in .cargo/config.toml sets the v3 flags only where they are unset, so
 * every flag is set here. OpenMP is off: zig has no libgomp, and ggml's own thread pool needs no extra library.
 */
export function buildEnv(arch: Arch, variant: Variant, targetDir: string, vulkanLibDir = ""): Record<string, string> {
  const env: Record<string, string> = {
    CARGO_TARGET_DIR: targetDir,
    GGML_NATIVE: "OFF",
    GGML_OPENMP: "OFF",
    // ggml compiles through a ccache or sccache it finds on PATH unless told not to.
    GGML_CCACHE: "OFF",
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
  // whisper-rs-sys's shipped bindings cover the CPU builds, so bindgen, libclang and clang need not run there. They
  // lack the Vulkan functions, so the Vulkan build still generates its own. They were generated for x86_64 Linux;
  // their layout asserts hold on aarch64 too (the aarch64 build compiles them), and the one type that differs there,
  // `wchar_t` (signed in them, unsigned on aarch64), Earful does not use.
  if (variant !== "vulkan") env.WHISPER_DONT_GENERATE_BINDINGS = "1";
  // whisper-rs-sys asks for -lvulkan without a search path; in the dev shell Nix's compiler wrapper supplies it,
  // zig does not. Linking only records libvulkan.so.1; at run time the system's loader is used.
  if (variant === "vulkan") env.CARGO_ENCODED_RUSTFLAGS = ["-L", `native=${vulkanLibDir}`].join("\x1f");
  // cargo-zigbuild and zig keep their caches in XDG_CACHE_HOME; keep them beside the build.
  env.XDG_CACHE_HOME = join(targetDir, "..", "cache");
  if (arch === "x86_64") for (const k of ggmlV3) env[k] = variant === "v3" ? "ON" : "OFF";
  return env;
}

/**
 * What a release build may take from this process's environment; everything else is dropped. A denylist would let
 * through whatever it forgot: `RUSTC_WRAPPER`, `RUSTFLAGS`, `CC`, `CFLAGS` and the cc crate's `TARGET_`/`HOST_`/
 * `_<target>` forms, `CMAKE_*`, `GGML_*` and `WHISPER_*` (whisper-rs-sys hands every one to CMake), `AWS_LC_SYS_*`,
 * `OPENSSL_*` (aws-lc-sys's system detection), `BINDGEN_EXTRA_CLANG_ARGS`. The build sets its own (`buildEnv`), zig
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
/** What only the Vulkan build may take as well: it is the one that runs bindgen, which needs libclang. */
const bindgenAllowed = /^(LIBCLANG_PATH|BINDGEN_EXTRA_CLANG_ARGS(_.+)?)$/;

/**
 * The whole environment of a variant's build: the variables of `base` (this process's) that `buildAllowed` keeps,
 * then the variant's own (`buildEnv`). Run it with `exactEnv`, so the build sees nothing else. Variables from [env]
 * in .cargo/config.toml still apply where unset, as they are the repo's.
 */
export function buildProcessEnv(arch: Arch, variant: Variant, targetDir: string, vulkanLibDir = "", base: NodeJS.ProcessEnv = cleanGitEnv()): Record<string, string> {
  const env: Record<string, string> = {};
  const allowed = (k: string) => buildAllowed.some((re) => re.test(k)) || (variant === "vulkan" && bindgenAllowed.test(k));
  for (const [k, v] of Object.entries(base)) if (v !== undefined && allowed(k)) env[k] = v;
  return { ...env, ...buildEnv(arch, variant, targetDir, vulkanLibDir) };
}

/** A build script's captured output, by its crate's name. */
export type BuildOutput = { crate: string; text: string };

/**
 * What the build scripts' output says went wrong for a release: aws-lc-sys linked a system AWS-LC instead of its
 * bundled source, or whisper-rs-sys's bindgen failed and it fell back to its shipped bindings. Cargo shows a
 * registry crate's warnings only with `-vv`, so these are read from the files cargo keeps them in.
 */
export function buildOutputProblems(outputs: BuildOutput[]): string[] {
  const out: string[] = [];
  for (const { crate, text } of outputs) {
    if (crate === "aws-lc-sys" && /Auto-detected system-installed AWS-LC/.test(text)) out.push("aws-lc-sys linked a system AWS-LC, not its bundled source");
    if (crate === "whisper-rs-sys" && /Unable to generate bindings/.test(text)) out.push("whisper-rs-sys could not generate its bindings and used the shipped ones");
  }
  return out;
}

/**
 * Whether whisper-rs-sys's bindings in `outDir` are its shipped ones: the CPU builds must use those
 * (`WHISPER_DONT_GENERATE_BINDINGS`), so a different file means bindgen ran.
 */
export function shippedBindingsProblems(variant: Variant, generated: string[], shipped: string): string[] {
  if (variant === "vulkan") return [];
  if (!generated.length) return ["whisper-rs-sys wrote no bindings.rs"];
  return generated.some((g) => g !== shipped) ? ["whisper-rs-sys generated its bindings instead of using the shipped ones"] : [];
}

/** The library the bundled AWS-LC of aws-lc-sys `version` links as: its `links` name, `aws_lc_<version>`, plus `_crypto`. */
export function bundledAwsLcLib(version: string): string {
  return `aws_lc_${version.replaceAll(".", "_")}_crypto`;
}

/** What the build scripts need to be checked against: the locked aws-lc-sys version and whisper-rs-sys's shipped bindings. */
export interface BuildScriptsExpect {
  awsLcSysVersion: string;
  shippedBindings: string;
}

/**
 * Checks the build scripts' output in `buildDir` (a target's `build` folder). Each check needs its output to be
 * there, so a missing or moved output fails rather than passes:
 * - aws-lc-sys's newest run must link its bundled AWS-LC (`static=aws_lc_<version>_crypto`) and must not report a
 *   system one;
 * - whisper-rs-sys's newest run must be there for every variant and must not have fallen back to its shipped
 *   bindings; for the CPU builds, its `bindings.rs` must be the shipped one.
 * Only the newest run of each counts, so a reused target folder with runs of an older crate version still checks.
 */
export function buildScriptsProblems(buildDir: string, variant: Variant, expect: BuildScriptsExpect): string[] {
  const units = existsSync(buildDir) ? buildScriptUnits(buildDir) : [];
  const problems: string[] = [];
  const aws = newestRun(units, "aws-lc-sys");
  if (!aws) problems.push(`found no aws-lc-sys build script output in ${buildDir}`);
  else {
    const text = readFileSync(aws.output, "utf8");
    problems.push(...buildOutputProblems([{ crate: "aws-lc-sys", text }]));
    const lib = bundledAwsLcLib(expect.awsLcSysVersion);
    if (!text.split("\n").includes(`cargo:rustc-link-lib=static=${lib}`)) problems.push(`aws-lc-sys did not link its bundled AWS-LC (no static ${lib})`);
  }
  const whisper = newestRun(units, "whisper-rs-sys");
  if (!whisper) problems.push(`found no whisper-rs-sys build script output in ${buildDir}`);
  else {
    problems.push(...buildOutputProblems([{ crate: "whisper-rs-sys", text: readFileSync(whisper.output, "utf8") }]));
    const bindings = join(whisper.out, "bindings.rs");
    problems.push(...shippedBindingsProblems(variant, existsSync(bindings) ? [readFileSync(bindings, "utf8")] : [], expect.shippedBindings));
  }
  return problems;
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
function buildScriptsCheck(root: string, buildDir: string, variant: Variant, cargoHome: string): void {
  const lock = readFileSync(join(root, "modules", "earful", "Cargo.lock"), "utf8");
  const version = (name: string) => lockedVersion(lock, name) ?? fail(`${name} is not in Earful's Cargo.lock once`);
  const whisperDir = registryCratePath(cargoHome, "whisper-rs-sys", version("whisper-rs-sys")) ?? fail(`whisper-rs-sys ${version("whisper-rs-sys")} is not in ${cargoHome}/registry/src`);
  const problems = buildScriptsProblems(buildDir, variant, {
    awsLcSysVersion: version("aws-lc-sys"),
    shippedBindings: readFileSync(join(whisperDir, "src", "bindings.rs"), "utf8"),
  });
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

/** The cargo-zigbuild arguments of a variant's build. */
export function buildArgs(arch: Arch, variant: Variant): string[] {
  const args = ["zigbuild", "--locked", "--release", "--manifest-path", "modules/earful/Cargo.toml", "-p", "earful", "--bin", "earful"];
  args.push("--target", `${arch}-unknown-linux-gnu.${glibc}`);
  const features = variantFeatures(variant);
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

/**
 * What a release binary may need from the system (ADR 0017): glibc (libc, libm and the loader; since glibc 2.34 the
 * rest is in libc), libasound, and libvulkan for the Vulkan variant. Not libgcc_s or a C++ runtime: zig links
 * those statically.
 */
export function allowedLibraries(arch: Arch, variant: Variant): Set<string> {
  const loader = arch === "x86_64" ? "ld-linux-x86-64.so.2" : "ld-linux-aarch64.so.1";
  const libs = ["libc.so.6", "libm.so.6", loader, "libasound.so.2"];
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
export function elfProblems(info: ElfInfo, arch: Arch, variant: Variant): string[] {
  const out: string[] = [];
  const machine = arch === "x86_64" ? "Advanced Micro Devices X86-64" : "AArch64";
  if (info.machine !== machine) out.push(`is built for ${info.machine ?? "an unknown machine"}, not ${machine}`);
  if (info.stack === undefined || info.stack.includes("E")) out.push(`its stack is ${info.stack === undefined ? "not marked" : "executable"} (GNU_STACK ${info.stack ?? "missing"})`);
  const allowed = allowedLibraries(arch, variant);
  for (const lib of info.needed) if (!allowed.has(lib)) out.push(`needs ${lib}, which is not allowed (ADR 0017: only glibc and libasound.so.2${variant === "vulkan" ? ", and libvulkan.so.1 here" : ""})`);
  const loader = arch === "x86_64" ? "/lib64/ld-linux-x86-64.so.2" : "/lib/ld-linux-aarch64.so.1";
  if (info.interpreter !== loader) out.push(`its interpreter is ${info.interpreter ?? "missing"}, not ${loader}`);
  for (const p of info.runpath) out.push(`has a RUNPATH or RPATH (${p}); release binaries use the system's library paths`);
  for (const v of info.glibcVersions) if (newer(v, glibc)) out.push(`uses GLIBC_${v} symbols, newer than glibc ${glibc}`);
  return out;
}

/** Fails unless `file` is a valid release binary for `arch` and `variant`. */
export function elfCheck(file: string, arch: Arch, variant: Variant): void {
  const r = must(run("readelf", ["-W", "-h", "-d", "-l", "-V", file], { cwd: "/" }), `readelf ${file}`);
  const info = parseReadelf(r.stdout);
  const problems = elfProblems(info, arch, variant);
  if (problems.length) fail(`${file}:\n  ${problems.join("\n  ")}`);
  const newest = info.glibcVersions.reduce((a, b) => (newer(b, a) ? b : a), "0");
  console.log(`release: ${file}: ok (needs ${info.needed.join(", ")}; newest glibc symbol ${newest})`);
}

// ---- Earful -----------------------------------------------------------------------------------------------------

const dist = (root: string, module: string) => join(root, "dist", module);
const builtBinary = (root: string, arch: Arch, variant: Variant) => join(dist(root, "earful"), "build", arch, variant, "earful");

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

/** Builds one variant for this machine and copies it to dist/earful/build/<arch>/<variant>/earful. */
export function earfulBuild(root: string, variant: Variant, runner: CommandRunner = run): void {
  const arch = hostArch();
  if (!archVariants(arch).includes(variant)) fail(`there is no ${variant} variant on ${arch}`);
  whisperGate(root, runner);
  const targetDir = join(root, "target", "earful-release", `${arch}-${variant}`);
  console.log(`release: building Earful ${earfulVersion(root)} ${variant} for ${arch} (glibc ${glibc})`);
  // Test mode must not be in it (ADR 0021): the same check as `release-features-check`, for this variant's features.
  const testMode = checkRelease(root, { featureSets: [variantFeatures(variant)] });
  if (testMode.length) fail(testMode.map(formatProblem).join("\n"));
  const cargoHome = process.env.CARGO_HOME || join(process.env.HOME ?? "/", ".cargo");
  const configs = foreignCargoConfigs(root, cargoHome);
  if (configs.length) fail(`cargo would read ${configs.join(", ")}, which can set a rustc wrapper, rustflags or [env] for the release build; move it away to build a release`);
  const vulkanLibDir = variant === "vulkan" ? must(run("pkg-config", ["--variable=libdir", "vulkan"], { cwd: root }), "pkg-config vulkan").stdout.trim() : "";
  const r = run("cargo", buildArgs(arch, variant), { cwd: root, env: buildProcessEnv(arch, variant, targetDir, vulkanLibDir), exactEnv: true });
  process.stdout.write(r.output);
  if (r.status !== 0) fail(`the ${variant} build failed`);
  const out = builtBinary(root, arch, variant);
  mkdirSync(join(out, ".."), { recursive: true });
  buildScriptsCheck(root, join(targetDir, `${arch}-unknown-linux-gnu`, "release", "build"), variant, cargoHome);
  copyFileSync(join(targetDir, `${arch}-unknown-linux-gnu`, "release", "earful"), out);
  elfCheck(out, arch, variant);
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
  for (const variant of archVariants(arch)) {
    const src = builtBinary(root, arch, variant);
    if (!existsSync(src)) fail(`${src} is missing; run \`just earful-release-build ${variant}\` first`);
    // Artifacts lose the executable bit between workflow jobs; checking again catches a binary from elsewhere.
    elfCheck(src, arch, variant);
    const dest = join(stage, top, variantPath(variant));
    copyFileSync(src, dest);
    chmodSync(dest, 0o755);
  }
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

type Runner = (exe: string, args: string[], env?: Record<string, string>) => RunResult;

/**
 * How to start the release binaries here. On a regular distribution (CI's Ubuntu 22.04) they run as they are.
 * A host whose loader finds no `libasound.so.2` for them (NixOS) can only run them through the dev shell's
 * alsa-lib with the glibc it was built against, by starting that glibc's loader explicitly; that is fine for a
 * local dry run, but in CI a missing libasound is a failure, since every target system has one (ADR 0017). Run
 * that way, /proc/self/exe is the loader, so `serve` does not hand over to another build.
 */
function hostRunner(probe: string, arch: Arch, cwd: string): { run: Runner; direct: boolean } {
  const direct: Runner = (exe, args, env) => run(exe, args, { cwd, env });
  const r = direct(probe, ["version", "--json"]);
  if (!(r.status === 127 && /libasound/.test(r.output))) return { run: direct, direct: true };
  if (process.env.CI) fail(`this runner has no libasound.so.2, which every target system has:\n${r.output}`);
  const libdir = (pkg: string) => must(run("pkg-config", ["--variable=libdir", pkg], { cwd }), `pkg-config ${pkg}`).stdout.trim();
  const alsa = libdir("alsa");
  const dyn = must(run("readelf", ["-d", join(alsa, "libasound.so.2")], { cwd }), "readelf libasound").stdout;
  const glibcDir = dyn.match(/Library runpath: \[([^\]:]+)/)?.[1];
  if (!glibcDir) fail("cannot find the glibc of the dev shell's alsa-lib");
  const loader = join(glibcDir, arch === "x86_64" ? "ld-linux-x86-64.so.2" : "ld-linux-aarch64.so.1");
  const path = [glibcDir, alsa, libdir("vulkan")].join(":");
  console.log(`release: smoke: note: this host has no usable libasound.so.2 (NixOS?); running the binaries with the dev shell's alsa-lib through ${loader}`);
  return { run: (exe, args, env) => run(loader, ["--library-path", path, exe, ...args], { cwd, env }), direct: false };
}

/** Unpacks a tarball and runs its entry point and the variants this machine can run (task 4.3, 4.4). */
export function smokeTest(tarball: string, arch: Arch, version: string): void {
  const dir = mkdtempSync(join(tmpdir(), "rel-smoke-"));
  try {
    must(run("tar", ["-xzf", tarball, "-C", dir], { cwd: dir }), "unpacking the tarball");
    const top = join(dir, earfulTarballDir(version, arch));
    const files = [...listTree(top)].sort();
    const want = tarballFiles(arch);
    if (files.join() !== want.join()) fail(`the tarball holds ${files.join(", ")}, not ${want.join(", ")}`);
    const host = hostRunner(join(top, "earful"), arch, dir);
    const versionOf = (variant: Variant) => {
      const exe = variantPath(variant);
      const r = must(host.run(join(top, exe), ["version", "--json"]), `${exe} version --json`);
      const out = JSON.parse(r.stdout) as { version: string; cpu_features?: string[] | null };
      if (out.version !== version) fail(`${exe} prints version ${out.version}, not ${version}`);
      const problems = featureProblems(arch, variant, out.cpu_features);
      if (problems.length) fail(`${exe} (${variant}): ${problems.join("; ")}`);
      console.log(`release: smoke: ${exe} version --json: ${r.stdout.trim()} (CPU features as expected for ${variant})`);
    };
    versionOf("baseline");
    if (arch === "x86_64") {
      if (cpuHasV3(readFileSync("/proc/cpuinfo", "utf8"))) versionOf("v3");
      else console.log("release: smoke: this CPU has no AVX2, so earful-v3 was not run");
    }
    const vk = host.run(join(top, variantPath("vulkan")), [], { EARFUL_PROBE_VULKAN: "1" });
    const noLoader = vk.status === 127 || /libvulkan/.test(vk.output);
    if (noLoader) console.log("release: smoke: no Vulkan loader here, so earful-vulkan's CPU features were not checked");
    else versionOf("vulkan");
    const why = vk.status === 0 ? "found a Vulkan device" : noLoader ? "no Vulkan loader here" : `no Vulkan device (exit ${vk.status})`;
    console.log(`release: smoke: Vulkan probe: ${why}; \`earful serve\` ${vk.status === 0 ? "would run earful-vulkan" : "stays on the CPU"}`);
    must(host.run(join(top, "earful"), ["serve", "--help"]), "earful serve --help (through the variant choice)");
    console.log(`release: smoke: earful serve --help: ok${host.direct ? "" : " (without the hand-over, run through the loader)"}`);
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

/** What a mod zip lacks (by its `unzip -Z1` listing). */
export function modZipMissing(listing: string[]): string[] {
  return [...modExtras, modLicense, "earful.lock.json"].filter((f) => !listing.includes(f));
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
  for (const f of modExtras) {
    const src = join(root, "modules/herdr-voice", f);
    if (existsSync(src)) {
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
}

// ---- Publishing -------------------------------------------------------------------------------------------------

export type ReleaseModule = "earful" | "herdr-voice";

/** The files a module's release attaches, besides SHA256SUMS. */
export function expectedAssets(module: ReleaseModule, version: string, arches: readonly Arch[] = earfulArches): string[] {
  if (module === "earful") return [...arches.map((a) => earfulTarball(version, a)), schemaAsset];
  return [`herdr-voice-${version}.zip`];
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
  const undraft = ["release", "edit", tag, "--draft=false"];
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

// ---- CLI --------------------------------------------------------------------------------------------------------

const usage = "usage: node scripts/release.ts earful-build <baseline|v3|vulkan> | earful-pack | mod-pack | dry-run | publish <earful|herdr-voice> [--publish] [--host-only]";

if (import.meta.main) {
  try {
    // Recipes run from the repo root; tests run it in a fixture tree.
    const root = process.cwd();
    const [cmd, ...args] = process.argv.slice(2);
    if (cmd === "earful-build" && args.length === 1 && (variants as readonly string[]).includes(args[0])) earfulBuild(root, args[0] as Variant);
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
