import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  archVariants, binaryBytes, buildArgs, dryRun, earfulBuild, ReleaseFailure, whisperGateArgs, whisperGateProblems, buildEnv, buildOutputProblems, buildProcessEnv, buildScriptsProblems, bundledAwsLcLib, foreignCargoConfigs, lockedVersion, registryCratePath, bindgenProblems, engineLibraries, instructionProblems, scanDisassembly, scanLibrary, transcribeCmakeArgs, cpuHasV3, elfProblems, cardProblems, expectedAssets, installerProblems, featureProblems, hostArch, modZipMissing, journeyHookProblems, parseReadelf, tarballFiles, undraftArgs, variantFeatures, variantBinaries, treeArgs, workerPath, workerHashesPath, workerHashList, parseWorkerHashes, workerHashProblems, reportProblems, vulkanRefusalProblems, versionWorkerProblems, serviceProtectionProblems, workerReportArgs,
} from "./release.ts";
import { cleanGitEnv, makeTree } from "./lib/fixture.ts";
import { changelogSection, earfulVersion, formatSums, installerTemplateProblems, modVersion, parseSums, renderInstaller } from "./lib/release.ts";

const script = new URL("./release.ts", import.meta.url).pathname;

test("builds three variants on x86_64 and two on aarch64", () => {
  assert.deepEqual(archVariants("x86_64"), ["baseline", "v3", "vulkan"]);
  assert.deepEqual(archVariants("aarch64"), ["baseline", "vulkan"]);
  assert.equal(workerPath("baseline"), "libexec/earful-transcribe");
  assert.equal(workerPath("v3"), "libexec/earful-transcribe-v3");
  assert.equal(workerPath("vulkan"), "libexec/earful-transcribe-vulkan");
  assert.equal(hostArch("x64"), "x86_64");
  assert.equal(hostArch("arm64"), "aarch64");
  assert.throws(() => hostArch("riscv64"));
});

test("every tarball holds the licence, the third-party notices and the README next to one earful and its worker builds", () => {
  // isolate-speech-engine design 9: no service builds in libexec/ any more, only the worker's.
  assert.deepEqual(tarballFiles("x86_64"), [
    "LICENSE", "README.md", "THIRD-PARTY-NOTICES", "earful",
    "libexec/earful-transcribe", "libexec/earful-transcribe-v3", "libexec/earful-transcribe-vulkan", "libexec/earful-transcribe.sha256",
  ]);
  assert.deepEqual(tarballFiles("aarch64"), [
    "LICENSE", "README.md", "THIRD-PARTY-NOTICES", "earful",
    "libexec/earful-transcribe", "libexec/earful-transcribe-vulkan", "libexec/earful-transcribe.sha256",
  ]);
  assert.equal(workerHashesPath, "libexec/earful-transcribe.sha256");
});

test("the worker builds' hashes are listed in sha256sum's form, by file name, and read back", () => {
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  const text = workerHashList([{ name: "earful-transcribe-vulkan", sha256: b }, { name: "earful-transcribe", sha256: a }]);
  assert.equal(text, `${a}  earful-transcribe\n${b}  earful-transcribe-vulkan\n`);
  assert.deepEqual(parseWorkerHashes(text), new Map([["earful-transcribe", a], ["earful-transcribe-vulkan", b]]));
  assert.throws(() => parseWorkerHashes(`${a}  ../earful\n`), /not a worker build/);
  assert.throws(() => parseWorkerHashes(`${a.slice(1)}  earful-transcribe\n`), /line 1/);
  assert.throws(() => parseWorkerHashes(`${a}  earful-transcribe\n${b}  earful-transcribe\n`), /twice/);
});

test("the unpacked worker builds must be exactly the ones listed, each with its hash", () => {
  const a = "a".repeat(64);
  const listed = new Map([["earful-transcribe", a], ["earful-transcribe-vulkan", a]]);
  assert.deepEqual(workerHashProblems(listed, new Map([["earful-transcribe", a], ["earful-transcribe-vulkan", a]])), []);
  assert.match(workerHashProblems(listed, new Map([["earful-transcribe", a]])).join(), /earful-transcribe-vulkan is listed but missing/);
  assert.match(workerHashProblems(listed, new Map([["earful-transcribe", a], ["earful-transcribe-vulkan", "c".repeat(64)]])).join(), /earful-transcribe-vulkan does not match/);
  assert.match(workerHashProblems(new Map([["earful-transcribe", a]]), new Map([["earful-transcribe", a], ["earful-transcribe-v3", a]])).join(), /earful-transcribe-v3 is not listed/);
});

test("earful version --json must report its worker pinned; through the loader it finds none, as expected", () => {
  const ok = (pinned: boolean, v = "0.2.0") => JSON.stringify({ version: "0.2.0", worker: { pinned, builds: { cpu: { version: v } } } });
  assert.deepEqual(versionWorkerProblems(0, ok(true), "0.2.0", true), []);
  assert.match(versionWorkerProblems(0, ok(false), "0.2.0", true).join(), /not pinned/);
  assert.match(versionWorkerProblems(0, ok(true, "0.1.9"), "0.2.0", true).join(), /reports version 0\.1\.9, not 0\.2\.0/);
  const broken = (message: string) => JSON.stringify({ version: "0.2.0", error: { code: "broken_install", message } });
  assert.match(versionWorkerProblems(1, broken("Earful's install is broken: x is not the build"), "0.2.0", true).join(), /exits 1: Earful's install is broken/);
  // Run through the loader, /proc/self/exe is the loader, beside which there is no worker.
  const missing = broken("Earful's install is broken: earful-transcribe is missing (looked for /nix/store/x/libexec/earful-transcribe)");
  assert.deepEqual(versionWorkerProblems(1, missing, "0.2.0", false), []);
  assert.match(versionWorkerProblems(0, ok(true), "0.2.0", false).join(), /through the loader/);
  assert.match(versionWorkerProblems(1, broken("Earful's install is broken: x is not the build"), "0.2.0", false).join(), /not the build/);
  // The service links no engine (isolate-speech-engine task 4.4): CPU features are each worker build's, never its own.
  const own = JSON.stringify({ ...JSON.parse(ok(true)), cpu_features: ["AVX2"] });
  assert.match(versionWorkerProblems(0, own, "0.2.0", true).join(), /cpu_features of its own/);
  assert.match(versionWorkerProblems(1, JSON.stringify({ ...JSON.parse(missing), cpu_features: [] }), "0.2.0", false).join(), /cpu_features of its own/);
});

test("without a GPU the Vulkan worker must refuse as the Vulkan build does, so a CPU build under its name is caught", () => {
  const refusal = "earful-transcribe: refusing to run: it finds no GPU render node in /dev/dri\n";
  assert.deepEqual(vulkanRefusalProblems(1, refusal), []);
  // A CPU build shipped as earful-transcribe-vulkan: it does not take --shader-cache, a usage error (exit 2).
  const cpu = "earful-transcribe: unknown argument --shader-cache\nusage: earful-transcribe --service-pid <pid> --models <folder> [--report]\n";
  assert.match(vulkanRefusalProblems(2, cpu).join(), /exits 2, not 1/);
  // Started at all, or refused for anything else: not the check.
  assert.match(vulkanRefusalProblems(0, "").join(), /exits 0, not 1/);
  assert.match(vulkanRefusalProblems(1, "earful-transcribe: refusing to run: no seccomp\n").join(), /not the Vulkan build's refusal without a GPU/);
  assert.match(vulkanRefusalProblems(null, "").join(), /exits by a signal/);
});

test("each worker build reports, confined, the release's version", () => {
  const ready = (version: string) => JSON.stringify({ type: "ready", version, ipc: 1, devices: [], sandbox: {} });
  assert.deepEqual(reportProblems(`${ready("0.2.0")}\n`, "0.2.0"), []);
  assert.match(reportProblems(`${ready("0.1.9")}\n`, "0.2.0").join(), /version 0.1.9, not 0.2.0/);
  assert.match(reportProblems("", "0.2.0").join(), /not one line/);
  assert.match(reportProblems(`${ready("0.2.0")}\n${ready("0.2.0")}\n`, "0.2.0").join(), /not one line/);
  assert.match(reportProblems(`{"type":"loaded"}\n`, "0.2.0").join(), /not a ready/);
  assert.match(reportProblems("{\n", "0.2.0").join(), /not a ready/);
  // Each worker names the CPU features its ggml was built for, which must be its variant's (design 13).
  const built = (features: unknown) => `${JSON.stringify({ type: "ready", version: "0.2.0", ipc: 2, devices: [], cpu_features: features, sandbox: {} })}\n`;
  const v3 = ["SSE3", "SSSE3", "SSE42", "AVX", "AVX2", "FMA", "F16C", "BMI2"];
  assert.deepEqual(reportProblems(built(v3), "0.2.0", { cpu: { arch: "x86_64", variant: "v3" } }), []);
  assert.deepEqual(reportProblems(built([]), "0.2.0", { cpu: { arch: "x86_64", variant: "baseline" } }), []);
  assert.match(reportProblems(built([]), "0.2.0", { cpu: { arch: "x86_64", variant: "v3" } }).join(), /lacks AVX2/);
  assert.match(reportProblems(built(v3), "0.2.0", { cpu: { arch: "x86_64", variant: "vulkan" } }).join(), /has AVX2/);
  assert.match(reportProblems(built(undefined), "0.2.0", { cpu: { arch: "x86_64", variant: "baseline" } }).join(), /names no cpu_features/);
  // The Vulkan worker's report must list a Vulkan device where the probe found one.
  const devices = (kinds: string[]) => `${JSON.stringify({ type: "ready", version: "0.2.0", ipc: 1, devices: kinds.map((kind) => ({ kind, name: kind, description: kind })), sandbox: {} })}\n`;
  assert.deepEqual(reportProblems(devices(["vulkan", "cpu"]), "0.2.0", { vulkan: true }), []);
  assert.match(reportProblems(devices(["cpu"]), "0.2.0", { vulkan: true }).join(), /lists no Vulkan device/);
  // The service's pid is this process's, its parent; the Vulkan build also takes a shader cache folder.
  assert.deepEqual(workerReportArgs("baseline", 42, "/m", "/c"), ["--service-pid", "42", "--models", "/m", "--report"]);
  assert.deepEqual(workerReportArgs("vulkan", 42, "/m", "/c"), ["--service-pid", "42", "--models", "/m", "--shader-cache", "/c", "--report"]);
});

test("every build passes its CPU level to transcribe.cpp's CMake, never -march=native, with OpenMP and the compiler cache off", () => {
  // transcribe-cpp-sys reads no GGML_* variable: without TRANSCRIBE_CMAKE_ARGS ggml would build for the build machine.
  const cpuSwitches = /^-DGGML_(SSE42|AVX|AVX2|FMA|F16C|BMI2)=/;
  const builds = [["x86_64", "baseline"], ["x86_64", "v3"], ["x86_64", "vulkan"], ["aarch64", "baseline"], ["aarch64", "vulkan"]] as const;
  for (const [arch, variant] of builds) {
    const env = buildEnv(arch, variant, "/t/x");
    const args = env.TRANSCRIBE_CMAKE_ARGS.split(" ");
    assert.deepEqual(args, transcribeCmakeArgs(arch, variant), `${arch} ${variant}`);
    for (const off of ["-DGGML_NATIVE=OFF", "-DGGML_OPENMP=OFF", "-DGGML_CCACHE=OFF"]) assert.ok(args.includes(off), `${arch} ${variant}: ${off}`);
    assert.ok(!args.some((a) => /native/.test(a) && !/NATIVE=OFF/.test(a)), `${arch} ${variant}`);
    assert.deepEqual(Object.keys(env).filter((k) => k.startsWith("GGML_") || k.startsWith("WHISPER_")), [], `${arch} ${variant}`);
  }
  assert.deepEqual(transcribeCmakeArgs("x86_64", "v3").filter((a) => cpuSwitches.test(a)), ["-DGGML_SSE42=ON", "-DGGML_AVX=ON", "-DGGML_AVX2=ON", "-DGGML_FMA=ON", "-DGGML_F16C=ON", "-DGGML_BMI2=ON"]);
  for (const variant of ["baseline", "vulkan"] as const) {
    const args = transcribeCmakeArgs("x86_64", variant);
    assert.ok(args.includes("-DTRANSCRIBE_X86_CONSERVATIVE=ON"), variant);
    assert.deepEqual(args.filter((a) => cpuSwitches.test(a)), ["-DGGML_SSE42=OFF", "-DGGML_AVX=OFF", "-DGGML_AVX2=OFF", "-DGGML_FMA=OFF", "-DGGML_F16C=OFF", "-DGGML_BMI2=OFF"], variant);
  }
  assert.deepEqual(transcribeCmakeArgs("aarch64", "baseline"), ["-DGGML_NATIVE=OFF", "-DGGML_OPENMP=OFF", "-DGGML_CCACHE=OFF"]);
  const base = buildEnv("x86_64", "baseline", "/t/x");
  assert.equal(base.CARGO_TARGET_DIR, "/t/x");
  assert.equal(base.CARGO_ENCODED_RUSTFLAGS, "");
  assert.equal(buildEnv("x86_64", "vulkan", "/t/x", "/nix/vk/lib").CARGO_ENCODED_RUSTFLAGS, "-L\x1fnative=/nix/vk/lib");
});

test("a release build sees only allowlisted variables and the ones the build sets", () => {
  // transcribe-cpp-sys links a prebuilt library from TRANSCRIBE_DIR and hands TRANSCRIBE_CMAKE_ARGS and CMAKE_ARGS
  // to CMake, the cmake crate reads CMAKE_* too, the cc and cmake crates read the compiler and flags in many forms, aws-lc-sys looks for a system AWS-LC through OPENSSL_* and its own
  // AWS_LC_SYS_*, and cargo runs RUSTC_WRAPPER: any of them would change the release binary.
  const stray = {
    PATH: "/bin", HOME: "/home/x", LANG: "C.UTF-8", TMPDIR: "/tmp", GIT_DIR: "/elsewhere/.git",
    GGML_CUDA: "ON", GGML_AVX512: "ON", GGML_NATIVE: "ON", WHISPER_DEBUG: "1",
    TRANSCRIBE_DIR: "/opt/libtranscribe", TRANSCRIBE_CMAKE_ARGS: "-DGGML_NATIVE=ON", CMAKE_ARGS: "-DGGML_AVX512=ON",
    CMAKE: "/tmp/cmake", CMAKE_TOOLCHAIN_FILE: "/tmp/t.cmake", CMAKE_C_FLAGS: "-O0", TARGET_CMAKE_GENERATOR: "Ninja",
    HOST_CMAKE_TOOLCHAIN_FILE: "/tmp/h.cmake", CMAKEFILES: "not a CMake variable, and still not needed",
    CFLAGS: "-march=native", CXXFLAGS: "-march=native", CPPFLAGS: "-DX", LDFLAGS: "-lfoo",
    TARGET_CFLAGS: "-O0", HOST_CXXFLAGS: "-O0", "CFLAGS_x86_64-unknown-linux-gnu": "-mavx512f",
    RUSTC_WRAPPER: "/tmp/sccache", RUSTFLAGS: "-Ctarget-cpu=native", CARGO_ENCODED_RUSTFLAGS: "-Cx", CARGO_BUILD_RUSTFLAGS: "-Cx",
    CC: "/tmp/cc", CXX: "/tmp/c++", AR: "/tmp/ar", RUSTFMT: "/tmp/rustfmt",
    AWS_LC_SYS_USE_SYSTEM: "1", AWS_LC_SYS_SYSTEM_DIR: "/opt/aws-lc", AWS_LC_SYS_NO_ASM: "1", AWS_LC_FIPS_SYS_CC: "/tmp/cc",
    OPENSSL_DIR: "/opt/ssl", OPENSSL_LIB_DIR: "/opt/ssl/lib", OPENSSL_INCLUDE_DIR: "/opt/ssl/include",
    LIBCLANG_PATH: "/nix/clang/lib", BINDGEN_EXTRA_CLANG_ARGS: "-I/nix/x", PKG_CONFIG_PATH: "/nix/alsa/lib/pkgconfig",
    PKG_CONFIG_SYSROOT_DIR: "/elsewhere", PKG_CONFIG_ALLOW_SYSTEM_LIBS: "1",
    NIX_CFLAGS_COMPILE: "-isystem /nix/x", NIX_LDFLAGS: "-L/nix/x", NIX_CFLAGS_LINK: "-lx", NIX_CFLAGS_COMPILE_FOR_BUILD: "-O0",
    NIX_CC_WRAPPER_TARGET_HOST_x86_64_unknown_linux_gnu: "1", NIX_STORE: "/nix/store",
    NIXPKGS_CMAKE_PREFIX_PATH: "/nix/vk", SSL_CERT_FILE: "/etc/ssl/cert.pem",
    AWS_LC_SYS_STATIC: "0", AWS_LC_SYS_USE_SYSTEM_x86_64_unknown_linux_gnu: "1", PKG_CONFIG: "/tmp/evil-pkg-config",
    RUSTC_WORKSPACE_WRAPPER: "/tmp/w", RUSTUP_TOOLCHAIN: "nightly", HTTPS_PROXY: "http://proxy:3128", RUSTUP_HOME: "/r",
  };
  const kept = {
    HTTPS_PROXY: "http://proxy:3128", RUSTUP_HOME: "/r",
    PATH: "/bin", HOME: "/home/x", LANG: "C.UTF-8", TMPDIR: "/tmp", PKG_CONFIG_PATH: "/nix/alsa/lib/pkgconfig",
    NIX_CC_WRAPPER_TARGET_HOST_x86_64_unknown_linux_gnu: "1", NIX_STORE: "/nix/store",
    NIXPKGS_CMAKE_PREFIX_PATH: "/nix/vk", SSL_CERT_FILE: "/etc/ssl/cert.pem",
  };
  assert.deepEqual(buildProcessEnv("x86_64", "baseline", "/t/x", "", stray), { ...kept, ...buildEnv("x86_64", "baseline", "/t/x") });
  // No build runs bindgen, so none gets libclang's settings.
  assert.deepEqual(buildProcessEnv("aarch64", "vulkan", "/t/y", "/vk", stray), { ...kept, ...buildEnv("aarch64", "vulkan", "/t/y", "/vk") });
  assert.equal(buildProcessEnv("x86_64", "v3", "/t/x", "", stray).TRANSCRIBE_CMAKE_ARGS, transcribeCmakeArgs("x86_64", "v3").join(" "));
});

test("every build uses the bundled AWS-LC, no compiler cache and no git above its folder", () => {
  for (const variant of ["baseline", "v3", "vulkan"] as const) {
    const env = buildEnv("x86_64", variant, "/t/x");
    assert.equal(env.AWS_LC_SYS_USE_SYSTEM, "0", variant);
    assert.ok(env.TRANSCRIBE_CMAKE_ARGS.split(" ").includes("-DGGML_CCACHE=OFF"), variant);
    assert.equal(env.GIT_CEILING_DIRECTORIES, "/t/x", variant);
    // aws-lc-sys reads the target-specific form before the plain one.
    assert.equal(env.AWS_LC_SYS_USE_SYSTEM_x86_64_unknown_linux_gnu, "0", variant);
    // A cargo config file cannot add a rustc wrapper or rustflags: the empty wrappers turn a configured one off,
    // and CARGO_ENCODED_RUSTFLAGS outranks build.rustflags and target.<triple>.rustflags.
    assert.equal(env.RUSTC_WRAPPER, "", variant);
    assert.equal(env.RUSTC_WORKSPACE_WRAPPER, "", variant);
    assert.equal(env.RUSTFLAGS, undefined, variant);
  }
  assert.equal(buildEnv("x86_64", "baseline", "/t/x").CARGO_ENCODED_RUSTFLAGS, "");
  assert.equal(buildEnv("aarch64", "vulkan", "/t/x", "/vk/lib").CARGO_ENCODED_RUSTFLAGS, "-L\x1fnative=/vk/lib");
  assert.equal(buildEnv("aarch64", "baseline", "/t/x").AWS_LC_SYS_USE_SYSTEM_aarch64_unknown_linux_gnu, "0");
  // A stray 1 cannot turn detection on.
  const env = buildProcessEnv("x86_64", "vulkan", "/t/x", "", { AWS_LC_SYS_USE_SYSTEM: "1" });
  assert.equal(env.AWS_LC_SYS_USE_SYSTEM, "0");
});

test("a build fails when aws-lc-sys found a system AWS-LC or transcribe-cpp-sys linked a prebuilt library", () => {
  assert.deepEqual(buildOutputProblems([
    { crate: "aws-lc-sys", text: "cargo:rustc-link-lib=static=aws_lc_0_48_0_crypto\n" },
    { crate: "transcribe-cpp-sys", text: "cargo:rustc-link-lib=static=transcribe\n" },
  ]), []);
  assert.match(buildOutputProblems([{ crate: "aws-lc-sys", text: "cargo:warning=Auto-detected system-installed AWS-LC at: /usr/include\n" }]).join(), /aws-lc-sys linked a system AWS-LC/);
  assert.match(buildOutputProblems([{ crate: "transcribe-cpp-sys", text: "cargo:rerun-if-changed=/opt/libtranscribe/lib/transcribe-link.json\n" }]).join(), /prebuilt/);
});

/** A target `build` folder holding aws-lc-sys's and transcribe-cpp-sys's build script runs, in one of cargo's layouts. */
function buildFolder(layout: "flat" | "nested", aws: string | null, engine: string | null): string {
  const build = makeTree({});
  const unit = (crate: string, hash: string, output: string, extra?: (out: string) => void) => {
    const dir = layout === "flat" ? join(build, `${crate}-${hash}`) : join(build, crate, hash);
    const out = join(dir, "out");
    mkdirSync(out, { recursive: true });
    if (layout === "nested") mkdirSync(join(dir, "run"));
    writeFileSync(layout === "flat" ? join(dir, "output") : join(dir, "run", "stdout"), output);
    extra?.(out);
  };
  // The build script's own compile unit: no output, as cargo leaves it.
  mkdirSync(layout === "flat" ? join(build, "aws-lc-sys-ffffffffffffffff") : join(build, "aws-lc-sys", "ffffffffffffffff"), { recursive: true });
  if (aws !== null) unit("aws-lc-sys", "0123456789abcdef", aws);
  if (engine !== null) unit("transcribe-cpp-sys", "fedcba9876543210", engine);
  writeFileSync(join(build, "build-lock"), "");
  return build;
}

test("the build scripts are checked in both of cargo's build folder layouts, and missing output fails", () => {
  const bundled = "cargo:rustc-link-lib=static=aws_lc_0_48_0_crypto\n";
  const expect = { awsLcSysVersion: "0.48.0", service: true };
  const check = (layout: "flat" | "nested", aws: string | null, engine: string | null) => {
    const build = buildFolder(layout, aws, engine);
    try {
      return buildScriptsProblems(build, expect).join("\n");
    } finally {
      rmSync(build, { recursive: true });
    }
  };
  for (const layout of ["flat", "nested"] as const) {
    assert.equal(check(layout, bundled, "cargo:rustc-link-lib=static=transcribe\n"), "", layout);
    assert.match(check(layout, "cargo:warning=Auto-detected system-installed AWS-LC at: /usr\ncargo:rustc-link-lib=crypto\n", ""), /system AWS-LC[\s\S]*did not link its bundled AWS-LC/, layout);
    assert.match(check(layout, "cargo:rustc-link-lib=static=aws_lc_0_47_0_crypto\n", ""), /no static aws_lc_0_48_0_crypto/, layout);
    assert.match(check(layout, null, ""), /found no aws-lc-sys build script output/, layout);
    assert.match(check(layout, bundled, null), /found no transcribe-cpp-sys build script output/, layout);
  }
  assert.match(buildScriptsProblems("/nonexistent/build", expect).join(), /found no aws-lc-sys/);
});

test("a build that makes only the worker is not asked for aws-lc-sys, which only the service links, but still for the engine", () => {
  // The v3 and Vulkan builds make only earful-transcribe (isolate-speech-engine task 4.3), which has no TLS.
  const worker = { awsLcSysVersion: "0.48.0", service: false };
  const build = buildFolder("nested", null, "cargo:rustc-link-lib=static=transcribe\n");
  try {
    assert.deepEqual(buildScriptsProblems(build, worker), []);
  } finally {
    rmSync(build, { recursive: true });
  }
  assert.match(buildScriptsProblems("/nonexistent/build", worker).join(), /found no transcribe-cpp-sys/);
  assert.doesNotMatch(buildScriptsProblems("/nonexistent/build", worker).join(), /aws-lc-sys/);
  // The build that makes `earful` is asked for it as before.
  assert.match(buildScriptsProblems("/nonexistent/build", { ...worker, service: true }).join(), /found no aws-lc-sys/);
  assert.deepEqual(variantBinaries("v3").includes("earful"), false);
  assert.deepEqual(variantBinaries("baseline").includes("earful"), true);
});

test("only the newest run of a build script counts, so a reused target folder still checks", () => {
  const build = buildFolder("nested", "cargo:rustc-link-lib=static=aws_lc_0_48_0_crypto\n", "");
  try {
    // An older aws-lc-sys run left behind, of another version.
    const old = join(build, "aws-lc-sys", "0000000000000000");
    mkdirSync(join(old, "run"), { recursive: true });
    mkdirSync(join(old, "out"));
    writeFileSync(join(old, "run", "stdout"), "cargo:rustc-link-lib=static=aws_lc_0_47_0_crypto\n");
    utimesSync(join(old, "run", "stdout"), new Date(2020, 0, 1), new Date(2020, 0, 1));
    assert.deepEqual(buildScriptsProblems(build, { awsLcSysVersion: "0.48.0", service: true }), []);
  } finally {
    rmSync(build, { recursive: true });
  }
});

test("the locked versions are read from Cargo.lock, and crates found in the registry, without resolving the workspace", () => {
  const lock = '[[package]]\nname = "transcribe-cpp"\nversion = "0.6.0"\n\n[[package]]\nname = "aws-lc-sys"\nversion = "0.48.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n';
  assert.equal(lockedVersion(lock, "aws-lc-sys"), "0.48.0");
  assert.equal(lockedVersion(lock, "ring"), undefined);
  assert.equal(lockedVersion(`${lock}\n[[package]]\nname = "aws-lc-sys"\nversion = "0.47.0"\n`, "aws-lc-sys"), undefined);
  assert.equal(bundledAwsLcLib("0.48.0"), "aws_lc_0_48_0_crypto");
  // A fresh CARGO_HOME holding only what the build fetched.
  const home = mkdtempSync(join(tmpdir(), "release-cargo-home-"));
  try {
    assert.equal(registryCratePath(home, "aws-lc-sys", "0.48.0"), undefined);
    const crate = join(home, "registry", "src", "index.crates.io-1949cf8c6b5b557f", "aws-lc-sys-0.48.0");
    mkdirSync(join(crate, "src"), { recursive: true });
    writeFileSync(join(crate, "Cargo.toml"), "");
    assert.equal(registryCratePath(home, "aws-lc-sys", "0.48.0"), crate);
    assert.equal(registryCratePath(home, "aws-lc-sys", "0.47.0"), undefined);
  } finally {
    rmSync(home, { recursive: true });
  }
});

test("a release refuses cargo config files outside the repo, which could add a wrapper, rustflags or [env]", () => {
  const top = mkdtempSync(join(tmpdir(), "release-configs-"));
  try {
    const root = join(top, "work", "repo");
    const home = join(top, "cargo-home");
    mkdirSync(join(root, ".cargo"), { recursive: true });
    mkdirSync(home);
    writeFileSync(join(root, ".cargo", "config.toml"), "");
    assert.deepEqual(foreignCargoConfigs(root, home), [], "the repo's own config is fine");
    writeFileSync(join(home, "config.toml"), "[build]\nrustc-wrapper = \"sccache\"\n");
    mkdirSync(join(top, "work", ".cargo"));
    writeFileSync(join(top, "work", ".cargo", "config"), "");
    assert.deepEqual(foreignCargoConfigs(root, home), [join(home, "config.toml"), join(top, "work", ".cargo", "config")]);
  } finally {
    rmSync(top, { recursive: true });
  }
});

test("no build script runs bindgen: transcribe-cpp-sys ships its bindings", () => {
  // `cargo tree -e normal,build --prefix none` lines.
  assert.deepEqual(bindgenProblems("earful v0.1.0 (/r)\ntranscribe-cpp v0.6.0\ntranscribe-cpp-sys v0.6.0\ncmake v0.1.57\n"), []);
  assert.match(bindgenProblems("earful v0.1.0 (/r)\nbindgen v0.72.1\nclang-sys v1.8.1\n").join(), /bindgen 0\.72\.1/);
});

/** objdump -d -w lines: SSE2 code, then VEX-encoded AVX and AVX2, EVEX, and BMI2 (VEX, no ymm). */
const sse2 = [
  "0000000000000000 <ggml_vec_dot_f32>:",
  "   0:\t0f 28 c1             \tmovaps %xmm1,%xmm0",
  "   3:\t66 0f fe c1          \tpaddd  %xmm1,%xmm0",
  "   7:\t64 48 8b 04 25 28 00 00 00 \tmov    %fs:0x28,%rax",
  "  10:\tc3                   \tret",
].join("\n");
const avx = "  20:\tc5 fc 58 c1          \tvaddps %ymm1,%ymm0,%ymm0";
const avx2 = "  24:\tc5 fd fe c1          \tvpaddd %ymm1,%ymm0,%ymm0";
const avx2Gather = "  28:\tc4 e2 75 90 04 88    \tvpgatherdd %ymm1,(%rax,%ymm1,4),%ymm0";
const avxPermil = "  2e:\tc4 e3 7d 04 c0 1b    \tvpermilps $0x1b,%ymm0,%ymm0";
const evex = "  34:\t62 f1 7c 48 58 c1    \tvaddps %zmm1,%zmm0,%zmm0";
const bmi2 = "  3a:\tc4 e2 f3 f7 c0       \tshlx  %rcx,%rax,%rax";

test("the instruction scan finds VEX and EVEX code, and AVX2 among it, from the encoding", () => {
  assert.deepEqual(scanDisassembly(sse2), { vex: 0, avx2: 0, sample: [] });
  assert.deepEqual(scanDisassembly([sse2, avx, avxPermil].join("\n")), { vex: 2, avx2: 0, sample: ["vaddps %ymm1,%ymm0,%ymm0", "vpermilps $0x1b,%ymm0,%ymm0"] });
  const all = scanDisassembly([sse2, avx, avx2, avx2Gather, evex, bmi2].join("\n"));
  assert.equal(all.vex, 5);
  assert.equal(all.avx2, 2);
});

test("the engine's libraries are found where CMake installed them, lib or lib64", () => {
  for (const dir of ["lib", "lib64"]) {
    const build = buildFolder("nested", null, "cargo:rustc-link-lib=static=transcribe\n");
    const out = join(build, "transcribe-cpp-sys", "fedcba9876543210", "out", dir);
    mkdirSync(out, { recursive: true });
    for (const f of ["libggml-cpu.a", "libggml.a", "transcribe-link.json"]) writeFileSync(join(out, f), "");
    assert.deepEqual(engineLibraries(build), [join(out, "libggml-cpu.a"), join(out, "libggml.a")], dir);
  }
});

test("AVX's vptest on ymm registers is not AVX2", () => {
  assert.deepEqual(scanDisassembly("  40:\tc4 e2 7d 17 c1       \tvptest %ymm1,%ymm0"), { vex: 1, avx2: 0, sample: ["vptest %ymm1,%ymm0"] });
});

/** An object file assembled from `asm` in a new directory; `undefined` without an x86_64 assembler. */
function assembled(asm: string): string | undefined {
  if (process.arch !== "x64") return undefined;
  const dir = makeTree({});
  writeFileSync(join(dir, "a.s"), `.text\n${asm}\n`);
  const r = spawnSync("as", ["-o", join(dir, "a.o"), join(dir, "a.s")], { encoding: "utf8" });
  return r.status === 0 ? join(dir, "a.o") : undefined;
}

test("the real scan (objdump) of an object file sees its VEX instructions, and fails without one it can read", (t) => {
  const plain = assembled("addl %eax, %ebx\npaddd %xmm1, %xmm0\nret");
  const withAvx2 = assembled("addl %eax, %ebx\nvpaddd %ymm1, %ymm0, %ymm0\nvaddps %ymm1, %ymm0, %ymm0\nret");
  if (!plain || !withAvx2) {
    if (process.env.CI && process.arch === "x64") assert.fail("no assembler on an x86_64 CI runner");
    t.skip("needs an x86_64 assembler");
    return;
  }
  const a = scanLibrary(plain);
  assert.equal(a.vex, 0);
  assert.ok(a.instructions >= 3, `${a.instructions} instructions`);
  const b = scanLibrary(withAvx2);
  assert.equal(b.vex, 2);
  assert.equal(b.avx2, 1);
  assert.deepEqual(instructionProblems("x86_64", "v3", [{ lib: withAvx2, ...b }]), []);
  assert.match(instructionProblems("x86_64", "baseline", [{ lib: withAvx2, ...b }]).join(), /holds 2 VEX/);
  // A file objdump cannot read, or one with no code, fails instead of passing as "no AVX".
  const junk = join(makeTree({}), "junk.a");
  writeFileSync(junk, "not an archive");
  assert.throws(() => scanLibrary(junk), ReleaseFailure);
  const empty = assembled("");
  if (empty) assert.throws(() => scanLibrary(empty), /no instruction/);
});

test("the baseline library holds no VEX or EVEX instruction and the v3 library holds AVX2; aarch64 is not scanned", () => {
  const scan = (text: string) => [{ lib: "libggml-cpu.a", ...scanDisassembly(text) }];
  // A baseline library with and without AVX.
  assert.deepEqual(instructionProblems("x86_64", "baseline", scan(sse2)), []);
  assert.match(instructionProblems("x86_64", "baseline", scan([sse2, avx].join("\n"))).join(), /libggml-cpu\.a holds 1 VEX or EVEX instruction[\s\S]*vaddps/);
  assert.match(instructionProblems("x86_64", "vulkan", scan([sse2, bmi2].join("\n"))).join(), /libggml-cpu\.a holds 1 VEX/);
  assert.deepEqual(instructionProblems("x86_64", "v3", scan([sse2, avx, avx2].join("\n"))), []);
  assert.match(instructionProblems("x86_64", "v3", scan([sse2, avx].join("\n"))).join(), /no AVX2 instruction/);
  assert.match(instructionProblems("x86_64", "baseline", []).join(), /found no static library/);
  assert.deepEqual(instructionProblems("aarch64", "baseline", []), []);
});

test("links against glibc 2.35 through zig, with the vulkan feature only for the Vulkan build", () => {
  const args = buildArgs("aarch64", "vulkan");
  assert.equal(args[0], "zigbuild");
  assert.ok(args.includes("--locked"));
  assert.equal(args[args.indexOf("--target") + 1], "aarch64-unknown-linux-gnu.2.35");
  assert.equal(args[args.indexOf("--features") + 1], "earful-transcribe/vulkan");
  assert.ok(!buildArgs("x86_64", "v3").includes("--features"));
});

test("the baseline build makes the service and its worker in one cargo run; the others only their worker", () => {
  // isolate-speech-engine design 9: the release has one service, which runs every worker build.
  assert.deepEqual(variantBinaries("baseline"), ["earful", "earful-transcribe"]);
  assert.deepEqual(variantBinaries("v3"), ["earful-transcribe"]);
  assert.deepEqual(variantBinaries("vulkan"), ["earful-transcribe"]);
  for (const make of [buildArgs, treeArgs]) {
    for (const variant of ["baseline", "v3", "vulkan"] as const) {
      const args = make("x86_64", variant);
      const packages = args.flatMap((a, i) => (a === "-p" ? [args[i + 1]] : []));
      assert.deepEqual(packages, variantBinaries(variant), `${make.name} ${variant}`);
    }
  }
  const bins = buildArgs("x86_64", "baseline").flatMap((a, i, all) => (a === "--bin" ? [all[i + 1]] : []));
  assert.deepEqual(bins, ["earful", "earful-transcribe"]);
});

test("each variant's build and its test-mode check use the same features", () => {
  for (const variant of ["baseline", "v3", "vulkan"] as const) {
    const args = buildArgs("x86_64", variant);
    const built = args.includes("--features") ? args[args.indexOf("--features") + 1].split(",") : [];
    assert.deepEqual(built, variantBinaries(variant).flatMap((pkg) => variantFeatures(variant).map((f) => `${pkg}/${f}`)), variant);
  }
  assert.deepEqual(variantFeatures("vulkan"), ["vulkan"]);
});

const readelf = (opts: { needed?: string[]; interp?: string; runpath?: string; glibc?: string[]; machine?: string; stack?: string } = {}) => `
ELF Header:
  Class:                             ELF64
  Machine:                           ${opts.machine ?? "Advanced Micro Devices X86-64"}
Dynamic section at offset 0x2d8 contains 30 entries:
  Tag        Type                         Name/Value
${(opts.needed ?? ["libm.so.6", "libc.so.6", "ld-linux-x86-64.so.2"]).map((l) => ` 0x0000000000000001 (NEEDED)             Shared library: [${l}]`).join("\n")}
${opts.runpath ? ` 0x000000000000001d (RUNPATH)            Library runpath: [${opts.runpath}]` : ""}
Program Headers:
  INTERP         0x0002a8 0x00000000000002a8 0x00000000000002a8 0x00001c 0x00001c R   0x1
      [Requesting program interpreter: ${opts.interp ?? "/lib64/ld-linux-x86-64.so.2"}]
  GNU_STACK      0x000000 0x0000000000000000 0x0000000000000000 0x000000 0x000000 ${opts.stack ?? "RW "} 0x10
Version needs section '.gnu.version_r' contains 2 entries:
 Addr: 0x0000000000000a10  Offset: 0x000a10  Link: 6 (.dynstr)
  000000: Version: 1  File: libc.so.6  Cnt: 3
${(opts.glibc ?? ["2.2.5", "2.34", "2.17"]).map((v) => `  0x0010:   Name: GLIBC_${v}  Flags: none  Version: 3`).join("\n")}
`;

test("passes a binary that needs only glibc and runs on glibc 2.35", () => {
  const info = parseReadelf(readelf());
  assert.deepEqual(info.needed, ["libm.so.6", "libc.so.6", "ld-linux-x86-64.so.2"]);
  assert.deepEqual(elfProblems(info, "x86_64", "baseline"), []);
  assert.deepEqual(elfProblems(parseReadelf(readelf({ needed: ["libc.so.6", "libasound.so.2"], glibc: ["2.35"] })), "x86_64", "v3"), []);
});

test("fails a binary built against a newer glibc, with Nix's loader, a RUNPATH or a C++ runtime", () => {
  const problems = (o: Parameters<typeof readelf>[0]) => elfProblems(parseReadelf(readelf(o)), "x86_64", "baseline");
  assert.match(problems({ glibc: ["2.38"] }).join(), /GLIBC_2.38 symbols, newer than glibc 2.35/);
  assert.match(problems({ interp: "/nix/store/x-glibc-2.42/lib/ld-linux-x86-64.so.2" }).join(), /interpreter/);
  assert.match(problems({ runpath: "/nix/store/x-alsa-lib/lib" }).join(), /RUNPATH/);
  assert.match(problems({ needed: ["libc.so.6", "libstdc++.so.6", "libgomp.so.1"] }).join(), /libstdc\+\+.so.6.*libgomp.so.1/);
  assert.match(problems({ needed: ["libc.so.6", "libgcc_s.so.1"] }).join(), /libgcc_s.so.1/);
  assert.match(problems({ needed: ["libc.so.6", "libpthread.so.0"] }).join(), /libpthread/);
  assert.match(problems({ machine: "AArch64" }).join(), /built for AArch64/);
  assert.match(problems({ stack: "RWE" }).join(), /stack is executable/);
  // A system AWS-LC or OpenSSL linked dynamically (harden-dependency-use, release-build-environment).
  for (const variant of ["baseline", "vulkan"] as const) {
    assert.match(elfProblems(parseReadelf(readelf({ needed: ["libc.so.6", "libcrypto.so.3", "libssl.so.3"] })), "x86_64", variant).join(), /libcrypto.so.3[\s\S]*libssl.so.3/, variant);
  }
});

test("only the Vulkan build may need libvulkan.so.1", () => {
  const info = parseReadelf(readelf({ needed: ["libc.so.6", "libvulkan.so.1"], interp: "/lib/ld-linux-aarch64.so.1", machine: "AArch64" }));
  assert.deepEqual(elfProblems(info, "aarch64", "vulkan"), []);
  assert.match(elfProblems(info, "aarch64", "baseline").join(), /libvulkan.so.1/);
  assert.deepEqual(elfProblems(info, "aarch64", "vulkan", "worker"), []);
});

test("a worker build may not need libasound.so.2: it never opens the microphone", () => {
  const info = parseReadelf(readelf({ needed: ["libc.so.6", "libasound.so.2"] }));
  assert.deepEqual(elfProblems(info, "x86_64", "baseline"), []);
  assert.match(elfProblems(info, "x86_64", "baseline", "worker").join(), /libasound.so.2/);
});

test("finds x86-64-v3 in /proc/cpuinfo flags", () => {
  assert.ok(cpuHasV3("processor\t: 0\nflags\t\t: fpu sse2 avx avx2 fma f16c bmi1 bmi2\n"));
  assert.ok(!cpuHasV3("processor\t: 0\nflags\t\t: fpu sse2 avx\n"));
});

test("an Earful release attaches a tarball per architecture and the schema; the mod a zip", () => {
  assert.deepEqual(expectedAssets("earful", "0.1.0"), ["earful-0.1.0-linux-x86_64.tar.gz", "earful-0.1.0-linux-aarch64.tar.gz", "earful.openrpc.json"]);
  assert.deepEqual(expectedAssets("herdr-voice", "0.2.0"), ["herdr-voice-0.2.0.zip", "install.sh"]);
});

test("the installer is its template with the mod's and Earful's versions written in", () => {
  const template = "version='@VERSION@'\nearful_version='@EARFUL_VERSION@'\ncase $v in *@*) ;; esac\n";
  assert.equal(renderInstaller(template, "0.2.0", "0.1.1"), "version='0.2.0'\nearful_version='0.1.1'\ncase $v in *@*) ;; esac\n");
  assert.throws(() => renderInstaller("version='@VERSION@'\n", "0.2.0", "0.1.1"), /@EARFUL_VERSION@ must be on exactly one line, not 0/);
  assert.throws(() => renderInstaller(`${template}# @VERSION@\n`, "0.2.0", "0.1.1"), /@VERSION@ must be on exactly one line, not 2/);
  assert.throws(() => renderInstaller(template, "0.2.0'; rm -rf ~; '", "0.1.1"), /is not a version/);
  assert.deepEqual(installerTemplateProblems(readFileSync(new URL("../modules/herdr-voice/install.sh", import.meta.url).pathname, "utf8")), []);
});

// The mod's release inputs: the version, the Earful it pins, the installer's template, and dist/herdr-voice/.
const installerText = "#!/bin/sh\nversion='@VERSION@'\nearful_version='@EARFUL_VERSION@'\n";
function modReleaseTree(dist: Record<string, string>): string {
  return makeTree({
    "modules/herdr-voice/mod/mod.json": `{ "version": "0.2.0" }`,
    "modules/herdr-voice/mod/earful.lock.json": `{ "version": "0.1.1" }`,
    "modules/herdr-voice/install.sh": installerText,
    ...Object.fromEntries(Object.entries(dist).map(([k, v]) => [`dist/herdr-voice/${k}`, v])),
  });
}

test("a mod release without install.sh, or with one that is not its template, is refused", () => {
  const check = (root: string) => installerProblems(root, join(root, "dist/herdr-voice"), "0.2.0");
  assert.match(check(modReleaseTree({})).join(), /dist\/herdr-voice\/install.sh is missing/);
  assert.match(check(modReleaseTree({ "install.sh": "#!/bin/sh\necho changed\n" })).join(),
    /dist\/herdr-voice\/install.sh is not modules\/herdr-voice\/install.sh with version 0.2.0 and Earful 0.1.1; run `just herdr-voice-release-pack`/);
  assert.deepEqual(check(modReleaseTree({ "install.sh": renderInstaller(installerText, "0.2.0", "0.1.1") })), []);
  // A release publishes SHA256SUMS of its assets, so install.sh is listed in it.
  assert.ok(expectedAssets("herdr-voice", "0.2.0").includes("install.sh"));
});

test("publishing marks a stable herdr-voice release Latest, and never an Earful release or a pre-release", () => {
  assert.deepEqual(undraftArgs("herdr-voice", "0.1.0"), ["release", "edit", "herdr-voice-v0.1.0", "--draft=false", "--latest"]);
  assert.deepEqual(undraftArgs("herdr-voice", "0.2.0-rc.1"), ["release", "edit", "herdr-voice-v0.2.0-rc.1", "--draft=false", "--latest=false"]);
  assert.deepEqual(undraftArgs("earful", "0.1.0"), ["release", "edit", "earful-v0.1.0", "--draft=false", "--latest=false"]);
});

test("a mod zip needs RECIPE.md, preview.png, the licence, the lock file and keys.json beside RECIPE.md", () => {
  const all = ["RECIPE.md", "preview.png", "LICENSE", "earful.lock.json", "keys.json", "mod.json"];
  assert.deepEqual(modZipMissing(all), []);
  assert.deepEqual(modZipMissing(all.filter((f) => f !== "LICENSE")), ["LICENSE"]);
  // The gallery and herdr-app's installers read the keys next to RECIPE.md (gallery.ts).
  assert.deepEqual(modZipMissing(all.filter((f) => f !== "keys.json")), ["keys.json"]);
});

/** A PNG of `width` x `height` with the given chunks after IHDR (each an empty chunk of that type), then IEND. */
function png(width: number, height: number, chunks: string[] = ["IDAT"], pad = 0): Buffer {
  const chunk = (type: string, data = Buffer.alloc(0)) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  const body = chunks.map((t) => chunk(t, t === "IDAT" ? Buffer.alloc(pad) : undefined));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), ...body, chunk("IEND")]);
}

test("the gallery card is a plain static PNG of 16:10, at least 960 wide and under 2 MB: the gallery shows no other", () => {
  assert.deepEqual(cardProblems(png(960, 600)), []);
  assert.deepEqual(cardProblems(png(1440, 900)), []);
  // herdr.dev/mods showed no picture for 0.1.2's animated PNG (it has an acTL chunk), nor for a JPEG or an 8.5 MB PNG.
  assert.deepEqual(cardProblems(png(960, 600, ["acTL", "IDAT"])), ["it is an animated PNG (it has an acTL chunk); the gallery shows only a static PNG"]);
  assert.deepEqual(cardProblems(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), ["it is not a PNG"]);
  const large = png(960, 600, ["IDAT"], 2 * 1024 * 1024);
  assert.deepEqual(cardProblems(large), [`it has ${large.length} bytes; the gallery wants under 2 MB`]);
  assert.deepEqual(cardProblems(png(720, 450)), ["it is 720 x 450; the gallery draws cards at 960 x 600, so it wants 16:10 and at least 960 wide"]);
  assert.deepEqual(cardProblems(png(1000, 1000)), ["it is 1000 x 1000; the gallery draws cards at 960 x 600, so it wants 16:10 and at least 960 wide"]);
});

test("the gallery card's title, RECIPE.md's heading, gives the tagline: security-minded, never secure", () => {
  const recipe = readFileSync(new URL("../modules/herdr-voice/RECIPE.md", import.meta.url).pathname, "utf8");
  const title = recipe.split("\n")[0];
  assert.equal(title, "# herdr-voice: security-minded local dictation for Herdr on Linux");
  assert.doesNotMatch(recipe, /\bsecurely?\b/i, "the card says security-minded, never secure");
});

test("the committed gallery card, modules/herdr-voice/preview.png, is one the gallery shows", () => {
  const card = new URL("../modules/herdr-voice/preview.png", import.meta.url).pathname;
  assert.deepEqual(cardProblems(readFileSync(card)), []);
});

test("SHA256SUMS is written in the form sha256sum -c reads, and read back", () => {
  const sums = new Map([["b.tar.gz", "b".repeat(64)], ["a.json", "a".repeat(64)]]);
  const text = formatSums(sums);
  assert.equal(text, `${"a".repeat(64)}  a.json\n${"b".repeat(64)}  b.tar.gz\n`);
  assert.deepEqual(parseSums(text), sums);
});

test("reads the versions from Cargo.toml and mod.json", () => {
  const root = makeTree({
    "modules/earful/Cargo.toml": `[workspace]\nmembers = []\n\n[workspace.package]\nversion = "0.3.1-rc.1"\nedition = "2024"\n`,
    "modules/herdr-voice/mod/mod.json": `{ "version": "0.2.0" }`,
  });
  assert.equal(earfulVersion(root), "0.3.1-rc.1");
  assert.equal(modVersion(root), "0.2.0");
});

// A copy of the repo's release inputs in a git repo, with fake tarballs in dist/earful/.
const changelog = "# Change log\n\n## 0.1.0\n\nFirst release.\n\n### Platforms\n\nLinux.\n\n## 0.0.9\n\nOlder.\n";

function releaseTree(tag?: string, log: string | null = changelog): string {
  const root = makeTree({
    "modules/earful/Cargo.toml": `[workspace.package]\nversion = "0.1.0"\n`,
    "modules/earful/schema/earful.openrpc.json": `{"info":{"version":"1.0.0"}}`,
    ...(log === null ? {} : { "modules/earful/CHANGELOG.md": log }),
    "dist/earful/earful-0.1.0-linux-x86_64.tar.gz": "x86",
    "dist/earful/earful-0.1.0-linux-aarch64.tar.gz": "arm",
  });
  // The fixture ignores the machine's git config: a system config with `tag.gpgsign = true` turns `git tag <name>`
  // into an annotated, signed tag that needs a message, and the tag is never made.
  const env = { ...cleanGitEnv(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...a: string[]) => spawnSync("git", a, { cwd: root, encoding: "utf8", env });
  git("init", "-q");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x");
  if (tag) git("tag", tag);
  return root;
}

const publish = (root: string, ...args: string[]) =>
  spawnSync("node", [script, "publish", "earful", ...args], { cwd: root, encoding: "utf8", env: cleanGitEnv() });

test("a dry run writes SHA256SUMS, lists the files and publishes nothing", () => {
  const root = releaseTree();
  const r = publish(root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /HEAD has no tag earful-v0.1.0/);
  assert.match(r.stdout, /would run\n  gh release create earful-v0.1.0 --draft/);
  assert.match(r.stdout, /nothing was published/);
  const sums = parseSums(readFileSync(join(root, "dist/earful/SHA256SUMS"), "utf8"));
  assert.deepEqual([...sums.keys()].sort(), ["earful-0.1.0-linux-aarch64.tar.gz", "earful-0.1.0-linux-x86_64.tar.gz", "earful.openrpc.json"]);
});

test("refuses a release with a missing architecture, and a real one without its tag", () => {
  const root = releaseTree();
  spawnSync("rm", [join(root, "dist/earful/earful-0.1.0-linux-aarch64.tar.gz")]);
  const r = publish(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /earful-0.1.0-linux-aarch64.tar.gz is missing/);
  const untagged = publish(releaseTree(), "--publish");
  assert.equal(untagged.status, 1);
  assert.match(untagged.stderr, /HEAD has no tag earful-v0.1.0/);
  const wrongTag = publish(releaseTree("earful-v0.0.9"), "--publish");
  assert.match(wrongTag.stderr, /tagged earful-v0.0.9, but the version is 0.1.0/);
  assert.ok(!existsSync(join(root, "dist/earful/SHA256SUMS")));
});

test("never publishes a partial release", () => {
  const r = publish(releaseTree("earful-v0.1.0"), "--publish", "--host-only");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--host-only is for local dry runs/);
});

test("each variant must report the CPU features of its level, from ggml's CPU backend", () => {
  const v3 = ["SSE3", "SSSE3", "AVX", "AVX2", "F16C", "FMA", "BMI2", "REPACK"];
  assert.deepEqual(featureProblems("x86_64", "v3", v3), []);
  assert.deepEqual(featureProblems("x86_64", "baseline", ["REPACK"]), []);
  assert.deepEqual(featureProblems("x86_64", "vulkan", []), []);
  assert.deepEqual(featureProblems("aarch64", "baseline", ["NEON", "ARM_FMA"]), []);
  assert.match(featureProblems("x86_64", "baseline", v3).join(), /has SSE3.*has AVX2/);
  assert.match(featureProblems("x86_64", "v3", ["SSE3", "REPACK"]).join(), /lacks AVX2/);
  assert.match(featureProblems("x86_64", "baseline", ["OPENMP"]).join(), /OPENMP/);
  assert.match(featureProblems("x86_64", "baseline", null).join(), /no cpu_features/);
  assert.match(featureProblems("aarch64", "vulkan", []).join(), /lacks NEON/);
});

test("a real release must be on origin/main", () => {
  const root = releaseTree("earful-v0.1.0");
  const r = publish(root, "--publish");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /origin\/main/);
});

test("takes a release's notes from the ## <version> section of the change log, up to the next ## heading", () => {
  assert.equal(changelogSection(changelog, "0.1.0"), "First release.\n\n### Platforms\n\nLinux.");
  assert.equal(changelogSection(changelog, "0.0.9"), "Older.");
  assert.equal(changelogSection(changelog, "0.1.0-rc.1"), null);
  assert.equal(changelogSection("## 0.1.0\n\n\n", "0.1.0"), null, "an empty section is no notes");
  assert.equal(changelogSection("## 0.1.0-rc.1\n\nrc.\n", "0.1.0"), null, "a version is not a prefix match");
  assert.equal(changelogSection("## 0.1.0 (2026-12-16)\n\nx\n", "0.1.0"), null);
});

test("the release notes go to gh as a file next to SHA256SUMS, holding the change log section", () => {
  const root = releaseTree();
  const r = publish(root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--notes-file \S*dist\/earful\/NOTES\.md/);
  assert.doesNotMatch(r.stdout, /--notes /);
  assert.equal(readFileSync(join(root, "dist/earful/NOTES.md"), "utf8"), "First release.\n\n### Platforms\n\nLinux.\n");
  // A second run finds the notes of the first and does not take them for a stray file.
  assert.equal(publish(root).status, 0);
});

test("a real release is refused while the change log keeps an Unreleased section or a placeholder", () => {
  const cases: [string, RegExp][] = [
    ["# Change log\n\n## Unreleased\n\nMore.\n\n## 0.1.0\n\nFirst release.\n", /still has a "## Unreleased" section/],
    ["# Change log\n\n## 0.1.0\n\nTested with herdr-app <tested version>.\n", /"## 0\.1\.0" still has the placeholder <tested version>/],
  ];
  for (const [log, message] of cases) {
    const refused = publish(releaseTree("earful-v0.1.0", log), "--publish");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, message);
    const dry = publish(releaseTree("earful-v0.1.0", log));
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, message);
  }
});

test("a real release is refused without a change log section for its version; a dry run only says so", () => {
  for (const log of [null, "# Change log\n\n## 0.0.9\n\nOlder.\n"]) {
    const refused = publish(releaseTree("earful-v0.1.0", log), "--publish");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /modules\/earful\/CHANGELOG.md has no "## 0.1.0" section/);
    const dry = publish(releaseTree("earful-v0.1.0", log));
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /dry run: modules\/earful\/CHANGELOG.md has no "## 0.1.0" section/);
  }
});

/** A `cargo metadata` resolve: `earful` depends on each of `deps` (name, version, kind), and `deep` on nothing. */
function metadata(deps: Array<[string, string, "normal" | "build" | "dev"]>, transitive: Array<[string, string, string]> = [], links: Record<string, string> = {}) {
  const id = (name: string, version: string) => `registry+https://github.com/rust-lang/crates.io-index#${name}@${version}`;
  const earful = "path+file:///repo/modules/earful/crates/earful#0.1.0";
  const packages: Array<{ id: string; name: string; version: string; links: string | null }> = [{ id: earful, name: "earful", version: "0.1.0", links: null }];
  const nodes: Array<{ id: string; deps: Array<{ pkg: string; dep_kinds: Array<{ kind: string | null }> }> }> = [];
  const edges = (list: Array<[string, string, string]>) =>
    list.map(([n, v, k]) => ({ pkg: id(n, v), dep_kinds: [{ kind: k === "normal" ? null : k }] }));
  nodes.push({ id: earful, deps: edges(deps) });
  for (const [n, v] of [...deps, ...transitive]) {
    packages.push({ id: id(n, v), name: n, version: v, links: links[n] ?? null });
    const below = transitive.filter(([, , parent]) => parent === n).map(([tn, tv]) => [tn, tv, "normal"] as [string, string, string]);
    nodes.push({ id: id(n, v), deps: edges(below) });
  }
  return { packages, workspace_members: [earful], resolve: { nodes, root: null } };
}

test("no release ships whisper-rs: a graph that holds it is refused, naming the switch", () => {
  const problems = whisperGateProblems(metadata([["whisper-rs", "0.16.0", "normal"]], [["whisper-rs-sys", "0.15.0", "whisper-rs"]]));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /whisper-rs 0\.16\.0, whisper-rs-sys 0\.15\.0/);
  assert.match(problems[0], /no release ships whisper-rs/);
  assert.match(problems[0], /switch-to-transcribe-cpp/);
  // The message says what it means for pull requests: the release dry run stays red until the switch lands.
  assert.match(problems[0], /release dry run/);
  assert.match(problems[0], /until switch-to-transcribe-cpp lands/);
});

test("the gate counts build dependencies but not dev dependencies, and passes without whisper-rs", () => {
  assert.equal(whisperGateProblems(metadata([["whisper-rs-sys", "0.15.0", "build"]])).length, 1);
  assert.deepEqual(whisperGateProblems(metadata([["whisper-rs", "0.16.0", "dev"]])), []);
  assert.deepEqual(whisperGateProblems(metadata([["transcribe-cpp", "0.6.0", "normal"]], [["transcribe-cpp-sys", "0.6.0", "transcribe-cpp"]])), []);
});

test("the gate also refuses renamed whisper-rs crates and any package that links whisper", () => {
  assert.equal(whisperGateProblems(metadata([["whisper-rs-2", "0.17.0", "normal"]])).length, 1);
  const vendored = whisperGateProblems(metadata([["speech-bindings", "1.0.0", "normal"]], [], { "speech-bindings": "whisper" }));
  assert.match(vendored[0], /speech-bindings 1\.0\.0/);
  assert.deepEqual(whisperGateProblems(metadata([["whisperer", "1.0.0", "normal"]])), []);
});

test("the gate resolves Earful's workspace, as the release build does", () => {
  assert.deepEqual(whisperGateArgs, ["metadata", "--format-version", "1", "--locked", "--manifest-path", "modules/earful/Cargo.toml"]);
  const build = buildArgs("x86_64", "baseline");
  assert.equal(whisperGateArgs[whisperGateArgs.indexOf("--manifest-path") + 1], build[build.indexOf("--manifest-path") + 1]);
});

/** A runner that answers only the gate's `cargo metadata`, with whisper-rs in the graph, and records each call. */
function gateRunner() {
  const calls: Array<{ cmd: string; args: string[]; cwd: string }> = [];
  const runner = (cmd: string, args: string[], opts: { cwd: string }) => {
    calls.push({ cmd, args, cwd: opts.cwd });
    if (cmd !== "cargo" || args[0] !== "metadata") throw new Error(`ran ${cmd} ${args.join(" ")} after the gate`);
    return { status: 0, output: "", stdout: JSON.stringify(metadata([["whisper-rs", "0.16.0", "normal"]])) };
  };
  return { calls, runner };
}

test("earfulBuild runs the gate before anything else and stops on it", () => {
  const { calls, runner } = gateRunner();
  const variant = archVariants(hostArch())[0];
  assert.throws(() => earfulBuild("/nonexistent-root", variant, runner), (e: unknown) => e instanceof ReleaseFailure && /until switch-to-transcribe-cpp lands/.test(e.message));
  assert.deepEqual(calls, [{ cmd: "cargo", args: whisperGateArgs, cwd: "/nonexistent-root" }]);
});

test("dryRun runs the gate before anything else and stops on it", async () => {
  const { calls, runner } = gateRunner();
  await assert.rejects(dryRun("/nonexistent-root", runner), (e: unknown) => e instanceof ReleaseFailure && /until switch-to-transcribe-cpp lands/.test(e.message));
  assert.deepEqual(calls, [{ cmd: "cargo", args: whisperGateArgs, cwd: "/nonexistent-root" }]);
});

/** The x86_64 release folder's built files, each of `size` bytes, under `root`. */
function releaseFiles(root: string, size: number, except?: string): void {
  for (const rel of ["baseline/earful", "baseline/earful-transcribe", "v3/earful-transcribe", "vulkan/earful-transcribe"]) {
    if (rel === except) continue;
    const file = join(root, "dist/earful/build/x86_64", rel);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, Buffer.alloc(size));
  }
}

test("binary_bytes is the size of the whole x86_64 release folder's builds, refused when one is missing or carries debug info", () => {
  // isolate-speech-engine design 13: the service and its three worker builds, not the service alone.
  const sections = (debug: boolean) => () => `Section Headers:\n  [ 1] .text PROGBITS\n  [ 2] .symtab SYMTAB\n${debug ? "  [ 3] .debug_info PROGBITS\n" : ""}`;
  const empty = makeTree({});
  assert.throws(() => binaryBytes(empty, sections(false)), (e: unknown) => e instanceof ReleaseFailure && /dist\/earful\/build\/x86_64\/baseline\/earful is missing; build it with `just earful-release-build baseline`/.test(e.message));
  const noVulkan = makeTree({});
  releaseFiles(noVulkan, 4096, "vulkan/earful-transcribe");
  assert.throws(() => binaryBytes(noVulkan, sections(false)), (e: unknown) => e instanceof ReleaseFailure && /x86_64\/vulkan\/earful-transcribe is missing; build it with `just earful-release-build vulkan`/.test(e.message));
  const root = makeTree({});
  releaseFiles(root, 4096);
  assert.throws(() => binaryBytes(root, sections(true)), (e: unknown) => e instanceof ReleaseFailure && /carries debug info \(\.debug_info\), so it is not a release build/.test(e.message));
  assert.deepEqual(JSON.parse(binaryBytes(root, sections(false))), { metric: "binary_bytes", value: 4 * 4096, unit: "bytes" });
  // A worker build with debug info is refused too, not only the service.
  const workerDebug = (file: string) => sections(file.endsWith("v3/earful-transcribe"))();
  assert.throws(() => binaryBytes(root, workerDebug), (e: unknown) => e instanceof ReleaseFailure && /v3\/earful-transcribe carries debug info/.test(e.message));
});

test("binary_bytes refuses readelf output with no section table, and compressed debug sections", () => {
  const root = makeTree({});
  releaseFiles(root, 512);
  assert.throws(() => binaryBytes(root, () => "\nThere are no sections in this file.\n"), (e: unknown) => e instanceof ReleaseFailure && /readelf found no section table/.test(e.message));
  assert.throws(() => binaryBytes(root, () => ""), (e: unknown) => e instanceof ReleaseFailure && /readelf found no section table/.test(e.message));
  const zdebug = "Section Headers:\n  [ 1] .text PROGBITS\n  [ 2] .zdebug_info PROGBITS\n";
  assert.throws(() => binaryBytes(root, () => zdebug), (e: unknown) => e instanceof ReleaseFailure && /carries debug info \(\.zdebug_info\)/.test(e.message));
});

test("binary_bytes accepts the section table of a real release-profile build", () => {
  // `readelf -W -S` of Earful built with `cargo build --release` (no debug info; the symbol table kept).
  const real = readFileSync(new URL("./fixtures/readelf-sections-release.txt", import.meta.url), "utf8");
  assert.match(real, /\.symtab/);
  const root = makeTree({});
  releaseFiles(root, 1024);
  assert.equal(JSON.parse(binaryBytes(root, () => real)).value, 4 * 1024);
  // The same table with a debug section added is refused.
  assert.throws(() => binaryBytes(root, () => real.replace("  [ 1] .interp ", "  [ 1] .debug_info ")), ReleaseFailure);
});

test("a mod is released only with its journey hooks turned off", () => {
  const shipped = readFileSync(join(import.meta.dirname, "../modules/herdr-voice/mod/lib/journey.js"), "utf8");
  assert.deepEqual(journeyHookProblems(shipped), []);
  const journeys = readFileSync(join(import.meta.dirname, "../modules/herdr-voice/tests/journeys/overlay/lib/journey.js"), "utf8");
  assert.equal(journeyHookProblems(journeys).length, 1);
  assert.equal(journeyHookProblems(shipped.replace("JOURNEY = false", "JOURNEY = true")).length, 1);
  assert.equal(journeyHookProblems(shipped.replace("return false;", "return url.startsWith(\"http://127.0.0.1:\");")).length, 1);
  assert.equal(journeyHookProblems(`${shipped}\nexport const more = 1;\n`).length, 1);
  assert.deepEqual(journeyHookProblems(null), ["the mod has no lib/journey.js"]);
});

test("the release service must close its /proc to other processes of its user (isolate-speech-engine design 2b)", () => {
  assert.deepEqual(serviceProtectionProblems("listening\nenviron: refused\nmem: refused\n"), []);
  assert.match(serviceProtectionProblems("listening\nenviron: readable\nmem: refused\n").join(), /environ is readable/);
  assert.match(serviceProtectionProblems("listening\nenviron: refused\nmem: opened\n").join(), /mem could be opened/);
  // A service that never listened proves nothing.
  assert.match(serviceProtectionProblems("no connection file\nearful: error: x\n").join(), /did not listen.*earful: error: x/);
  assert.match(serviceProtectionProblems("listening\n").join(), /environ.*not checked/);
});
