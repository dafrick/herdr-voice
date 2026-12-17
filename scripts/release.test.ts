import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  archVariants, buildArgs, buildEnv, buildProcessEnv, cpuHasV3, elfProblems, expectedAssets, featureProblems, hostArch, modZipMissing, parseReadelf, tarballFiles, variantFeatures, variantPath,
} from "./release.ts";
import { cleanGitEnv, makeTree } from "./lib/fixture.ts";
import { changelogSection, earfulVersion, formatSums, modVersion, parseSums } from "./lib/release.ts";

const script = new URL("./release.ts", import.meta.url).pathname;

test("builds three variants on x86_64 and two on aarch64", () => {
  assert.deepEqual(archVariants("x86_64"), ["baseline", "v3", "vulkan"]);
  assert.deepEqual(archVariants("aarch64"), ["baseline", "vulkan"]);
  assert.equal(variantPath("baseline"), "earful");
  assert.equal(variantPath("vulkan"), "libexec/earful-vulkan");
  assert.equal(hostArch("x64"), "x86_64");
  assert.equal(hostArch("arm64"), "aarch64");
  assert.throws(() => hostArch("riscv64"));
});

test("every tarball holds the licence, the third-party notices and the README next to its builds", () => {
  assert.deepEqual(tarballFiles("x86_64"), ["LICENSE", "README.md", "THIRD-PARTY-NOTICES", "earful", "libexec/earful-v3", "libexec/earful-vulkan"]);
  assert.deepEqual(tarballFiles("aarch64"), ["LICENSE", "README.md", "THIRD-PARTY-NOTICES", "earful", "libexec/earful-vulkan"]);
});

test("the baseline and Vulkan builds turn x86-64-v3 off, the v3 build on, and OpenMP is always off", () => {
  const base = buildEnv("x86_64", "baseline", "/t/x");
  assert.equal(base.GGML_AVX2, "OFF");
  assert.equal(base.GGML_FMA, "OFF");
  assert.equal(base.GGML_OPENMP, "OFF");
  assert.equal(base.GGML_NATIVE, "OFF");
  assert.equal(buildEnv("x86_64", "vulkan", "/t/x").GGML_AVX2, "OFF");
  assert.equal(buildEnv("x86_64", "v3", "/t/x").GGML_AVX2, "ON");
  assert.equal(base.GGML_SSE42, "OFF");
  assert.equal(buildEnv("x86_64", "v3", "/t/x").GGML_SSE42, "ON");
  assert.equal(buildEnv("aarch64", "baseline", "/t/x").GGML_AVX2, undefined);
  assert.equal(base.CARGO_TARGET_DIR, "/t/x");
  assert.equal(base.RUSTFLAGS, undefined);
  assert.equal(buildEnv("x86_64", "vulkan", "/t/x", "/nix/vk/lib").RUSTFLAGS, "-L native=/nix/vk/lib");
});

test("a release build sees no GGML_*, WHISPER_*, CMAKE* or compiler-flag variable but the ones the build sets", () => {
  // whisper-rs-sys hands every GGML_*, WHISPER_* and CMAKE_* variable to CMake, and the cmake crate reads CMAKE
  // (the program), CMAKE_* and their TARGET_/HOST_ forms: a stray one would change the release binary.
  const stray = {
    PATH: "/bin", HOME: "/home/x", GIT_DIR: "/elsewhere/.git",
    GGML_CUDA: "ON", GGML_AVX512: "ON", GGML_NATIVE: "ON", WHISPER_DONT_GENERATE_BINDINGS: "1", WHISPER_DEBUG: "1",
    CMAKE: "/tmp/cmake", CMAKE_TOOLCHAIN_FILE: "/tmp/t.cmake", CMAKE_C_FLAGS: "-O0", TARGET_CMAKE_GENERATOR: "Ninja",
    HOST_CMAKE_TOOLCHAIN_FILE: "/tmp/h.cmake", CMAKEFILES: "kept: not a CMake variable",
    // The cc and cmake crates read the compiler flags in these forms too.
    CFLAGS: "-march=native", CXXFLAGS: "-march=native", CPPFLAGS: "-DX", LDFLAGS: "-lfoo",
    TARGET_CFLAGS: "-O0", HOST_CXXFLAGS: "-O0", TARGET_LDFLAGS: "-lfoo",
    "CFLAGS_x86_64-unknown-linux-gnu": "-mavx512f", CXXFLAGS_x86_64_unknown_linux_gnu: "-mavx512f",
    "CXXFLAGS_x86_64-unknown-linux-gnu.2.35": "-mavx512f", "LDFLAGS_aarch64-unknown-linux-gnu": "-lfoo",
    NIX_CFLAGS_COMPILE: "-isystem /nix/x",
  };
  const env: Record<string, string> = buildProcessEnv("x86_64", "baseline", "/t/x", "", stray);
  assert.equal(env.GGML_NATIVE, "OFF");
  assert.deepEqual(env, {
    PATH: "/bin", HOME: "/home/x", CMAKEFILES: "kept: not a CMake variable", NIX_CFLAGS_COMPILE: "-isystem /nix/x",
    ...buildEnv("x86_64", "baseline", "/t/x"),
  });
  const arm = buildProcessEnv("aarch64", "vulkan", "/t/y", "/vk", stray);
  assert.deepEqual(Object.keys(arm).filter((k) => /GGML|WHISPER|CMAKE/.test(k) && k !== "CMAKEFILES").sort(), ["GGML_NATIVE", "GGML_OPENMP"]);
});

test("links against glibc 2.35 through zig, with the vulkan feature only for the Vulkan build", () => {
  const args = buildArgs("aarch64", "vulkan");
  assert.equal(args[0], "zigbuild");
  assert.ok(args.includes("--locked"));
  assert.equal(args[args.indexOf("--target") + 1], "aarch64-unknown-linux-gnu.2.35");
  assert.equal(args[args.indexOf("--features") + 1], "vulkan");
  assert.ok(!buildArgs("x86_64", "v3").includes("--features"));
});

test("each variant's build and its test-mode check use the same features", () => {
  for (const variant of ["baseline", "v3", "vulkan"] as const) {
    const args = buildArgs("x86_64", variant);
    const built = args.includes("--features") ? args[args.indexOf("--features") + 1].split(",") : [];
    assert.deepEqual(built, variantFeatures(variant), variant);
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
});

test("only the Vulkan build may need libvulkan.so.1", () => {
  const info = parseReadelf(readelf({ needed: ["libc.so.6", "libvulkan.so.1"], interp: "/lib/ld-linux-aarch64.so.1", machine: "AArch64" }));
  assert.deepEqual(elfProblems(info, "aarch64", "vulkan"), []);
  assert.match(elfProblems(info, "aarch64", "baseline").join(), /libvulkan.so.1/);
});

test("finds x86-64-v3 in /proc/cpuinfo flags", () => {
  assert.ok(cpuHasV3("processor\t: 0\nflags\t\t: fpu sse2 avx avx2 fma f16c bmi1 bmi2\n"));
  assert.ok(!cpuHasV3("processor\t: 0\nflags\t\t: fpu sse2 avx\n"));
});

test("an Earful release attaches a tarball per architecture and the schema; the mod a zip", () => {
  assert.deepEqual(expectedAssets("earful", "0.1.0"), ["earful-0.1.0-linux-x86_64.tar.gz", "earful-0.1.0-linux-aarch64.tar.gz", "earful.openrpc.json"]);
  assert.deepEqual(expectedAssets("herdr-voice", "0.2.0"), ["herdr-voice-0.2.0.zip"]);
});

test("a mod zip needs RECIPE.md, preview.png, the licence and the lock file", () => {
  const all = ["RECIPE.md", "preview.png", "LICENSE", "earful.lock.json", "mod.json"];
  assert.deepEqual(modZipMissing(all), []);
  assert.deepEqual(modZipMissing(all.filter((f) => f !== "LICENSE")), ["LICENSE"]);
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
  const git = (...a: string[]) => spawnSync("git", a, { cwd: root, encoding: "utf8", env: cleanGitEnv() });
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
