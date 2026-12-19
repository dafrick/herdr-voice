# Review: build time (bindgen, clang-sys, libloading, cmake, cc, build scripts)

- **Covers:** bindgen 0.72.1, clang-sys 1.9.1, libloading 0.8.9, cmake 0.1.58, cc 1.14.0, and every build script in Earful's tree.
- **Records:** `audits.toml`: `clang-sys`, `libloading`, `fs_extra`, `minimal-lexical`, `bitflags`, `wayland-scanner`, `schemars_derive` and `rustc-hash` (approved), `trusted.cc` and `trusted.cmake` (tier 1); bindgen through imported audits.
- **Report:** an AI agent's deep audit, dated 2026-12-19. It is not a person's attestation; the decision at the end says what the owner decided.
- **Re-review by:** 2027-06-19 (governance included, even if no version changes), and on any trigger in the [procedure](../README.md#when-to-come-back).

Snapshot: 2026-12-19, herdr-voice `main` at 91ccf831 (Earful 0.1.0-rc.2, `modules/earful/Cargo.lock`). Every count and
governance figure below is from that date. **[fact]** marks something I checked in source, the lock file or a public
API. **[judgement]** marks my assessment.

## 1. Summary

**Rating: medium.** The likelihood is low and the impact is critical. These crates come from strong suppliers: rust-lang
publishes bindgen, cc and cmake (cc through trusted publishing), Mozilla's audits cover bindgen, and the lock file
pins every crate by hash. The impact is critical because build-time code writes the release binary. Today nothing
would catch a poisoned build:

- the release build is not hermetic and has network access;
- nobody rebuilds a release and compares it;
- the Sigstore attestation would sign a poisoned binary just as readily.

**Recommendation: accept with conditions.**

1. A person reviews the pending tier 3 audits: clang-sys, libloading and fs_extra in this family, plus the other
   build-time ones listed in section 4.
2. Release builds of the baseline and v3 variants stop running bindgen and libclang.
3. The release build process gets an environment allowlist.

**Top remediation:** run the release compile with no network, then add a second build that must match byte for byte
before anything is published.

## 2. How Earful uses it

**[fact]** I resolved the graph for `x86_64-unknown-linux-gnu`, with and without `--features vulkan`, using
`cargo metadata` and `cargo tree -e normal,build`. aarch64 resolves to the same set. Earful's own three crates have no
`build.rs`, no build-dependencies and no proc macros of their own. Everything that runs at build time comes from
dependencies.

**What runs at build time.** 46 crates are build-time only, or are also used as build-time crates. The `vulkan`
feature adds no crates.

- **Behind whisper-rs-sys (build-dependencies):** bindgen 0.72.1, clang-sys 1.9.1, libloading 0.8.9, cmake 0.1.58,
  fs_extra 1.3.0 and semver 1.0.28.
  - bindgen brings in cexpr 0.6.0, nom 7.1.3, minimal-lexical 0.2.1, itertools 0.13.0, either, regex 1.13.2,
    regex-automata, regex-syntax, rustc-hash 2.1.5, shlex 1.3.0 and 2.0.1, prettyplease 0.2.37, log, bitflags and
    glob 0.3.4.
- **cc 1.14.0:** via cmake, aws-lc-sys and wayland-backend. It brings jobserver 0.1.35 and find-msvc-tools 0.1.18
  (Windows only).
- **Other build-dependencies:** pkg-config 0.3.34 (alsa-sys, aws-lc-sys, wayland-sys), dunce 1.0.5 (aws-lc-sys) and
  autocfg 1.5.2 (num-traits).
- **Proc macros:**
  - serde_derive, serde_derive_internals, clap_derive, thiserror-impl, tokio-macros, ref-cast-impl and
    schemars_derive;
  - visibility 0.1.1 (rubato);
  - wayland-scanner 0.31.11, which brings quick-xml 0.41.0;
  - their base: proc-macro2 1.0.107, quote 1.0.47, syn 2.0.119 and 3.0.10, unicode-ident and heck.
- **Not built:** ring 0.17.14 and portable-atomic appear in `cargo metadata`'s resolve but not in `cargo tree`. They
  are not built. ring is an optional dependency of rustls-webpki, and its `ring` feature is off.

**What feeds these crates.** Their input is the build itself:

- vendored C/C++ sources and headers (whisper.cpp 1.8.3, AWS-LC, wayland protocol XML);
- the environment of the build process;
- tools on `PATH`.

No user, network or model input reaches them. A memory-safety bug in bindgen's header parsing matters little. What
matters is whether a crate, or a tool it starts, can change the output, and whether it can reach anything outside the
build.

**Where they run.** Only on the build machine: GitHub-hosted runners for releases, and developer machines and CI for
everything else. None of their code is linked into `earful`, with two exceptions that end up in the binary:

- what they generate: bindgen's `bindings.rs`, proc-macro expansions, the C objects cc and cmake compile, and link
  directives;
- small runtime pieces of crates that are both build-time and runtime: libc, log, bitflags, cfg-if and memchr are
  audited as runtime crates elsewhere.

### Every build script in Earful's tree

**[fact]** I read every build script below for this report, apart from aws-lc-sys's 9k-line builder, which I sampled
(the existing exemption note covers it). These are the build scripts of every crate that `cargo tree` resolves for the
Linux release targets. "OUT_DIR only" means it writes nothing outside `OUT_DIR`.

| Crate | What it runs | Downloads | Environment it reads | Writes outside OUT_DIR |
| --- | --- | --- | --- | --- |
| **whisper-rs-sys 0.15.0** (`build.rs`, 395 lines) | Copies `whisper.cpp/` into OUT_DIR (fs_extra). Runs **bindgen** unless `WHISPER_DONT_GENERATE_BINDINGS` is set; bindgen dlopens libclang and runs `clang`, `rustc --version` and `rustfmt`. On a bindgen error it **silently falls back** to the bundled `src/bindings.rs` (a `cargo:warning` only, l.166–171). Runs CMake through the cmake crate. CMake in turn runs `git` (finds the *herdr-voice* checkout above OUT_DIR, see finding B3), uses `ccache`/`sccache` if either is on PATH (`GGML_CCACHE` defaults on), and with `vulkan` builds and runs `vulkan-shaders-gen` with `glslc`. | None by default. The CMake `FetchContent` for KleidiAI needs `GGML_CPU_KLEIDIAI=ON` (off); CUDA's needs `GGML_CUDA`. | **Every** `WHISPER_*`, `GGML_*` and `CMAKE_*` variable becomes a CMake `-D` (l.279–287); also `TARGET`, `OUT_DIR`, `DOCS_RS`, and LIBCLANG/BINDGEN/CC/CXX/CFLAGS through its tools. | `remove_file("bindings/javascript/package.json")`, relative to the crate's source folder in `~/.cargo/registry` (l.356). The file does not exist, so this is harmless, but it is outside OUT_DIR. |
| **aws-lc-sys 0.48.0** (`builder/`, 9k lines, sampled) | cc builder on Linux: compiles AWS-LC, compiler probes, `rustc -vV`; cmake builder only as fallback or FIPS. Uses pregenerated bindings for Linux x86_64 and aarch64. | None (no network code). The prebuilt NASM `.obj` files are Windows only. | `AWS_LC_SYS_*` (`CC`, `CFLAGS`, `CMAKE_BUILDER`, `NO_ASM`, `SYSTEM_DIR`, …), `CMAKE*`, `LDFLAGS`, `OPENSSL_*`, `LD_LIBRARY_PATH`. | OUT_DIR only |
| **aws-lc-rs 1.20.0** | nothing (feature and cfg checks) | none | `AWS_LC_RS_*`, `CARGO_CFG_*`, `PROFILE` | none |
| **alsa-sys 0.4.0** | `pkg-config --libs alsa` (dynamic link). bindgen only with `use-bindgen`, which is off, so its pregenerated bindings are used. | none | `PKG_CONFIG_*` | none |
| **wayland-sys 0.31.11** | pkg-config probes, only for features that are on (none here) | none | `CARGO_FEATURE_*` | none |
| **wayland-backend 0.3.17** | Compiles C shims with cc only with feature `log` (off); otherwise nothing | none | `CARGO_FEATURE_LOG` | none |
| **wayland-client 0.31.15**, **cpal 0.18.2**, **num-traits**, **getrandom**, **parking_lot_core**, **rustls**, **whisper-rs 0.16.0** | Print cfgs or `rustc-env` only. whisper-rs passes on the whisper.cpp version. | none | `CPAL_ASIO_DIR` (cpal), `DEP_WHISPER_*` (whisper-rs), `CARGO_CFG_SANITIZE` | none |
| **bindgen 0.72.1** | Writes `host-target.txt` | none | `TARGET`; rerun on `LIBCLANG_PATH`, `BINDGEN_EXTRA_CLANG_ARGS*` | none |
| **clang-sys 1.9.1** | With feature `runtime` (on), `main` does nothing. libclang is found later, inside bindgen. | none | none at build time | none |
| **libc, rustix, proc-macro2, quote, serde, serde_core, serde_json, thiserror, ref-cast, httparse, crossbeam-utils, cpufeatures, zmij, prettyplease** | rustc version and feature probes: they run `$RUSTC` (and `RUSTC_WRAPPER`) and compile a probe in OUT_DIR. rustix deletes its probe file. libc would run `freebsd-version` or `emcc` only on those targets. | none | `RUSTC`, `RUSTC_WRAPPER`, `CARGO_CFG_*`, `CARGO_ENCODED_RUSTFLAGS`, `RUST_LIBC_UNSTABLE_*` | OUT_DIR only |

**[fact]** None of these build scripts or proc macros contains network code. Prebuilt binaries: aws-lc-sys's Windows
`.obj` files, libloading's `tests/*.dll` and ring's `.o` files (ring is not built). None of them is executed or
linked on Linux.

### The bindgen and clang path in release builds

**[fact]** It runs in every release build today.

- `whisper-rs-sys` depends on bindgen unconditionally (`[build-dependencies.bindgen] version = "0.72"`); there is no
  feature to drop it. bindgen is built with `default`, `logging`, `prettyplease` and `runtime`; clang-sys with
  `runtime` plus `libloading`.
- `scripts/release.ts` does not set `WHISPER_DONT_GENERATE_BINDINGS`. It could not pass it in from outside either:
  `buildSteering` (release.ts l.112–115) strips every `WHISPER_*` variable from the build environment.
- So on every release runner, the whisper-rs-sys build script:
  - dlopens Nix's libclang (from `LIBCLANG_PATH`, set by `rustPlatform.bindgenHook` in `nix/shell.nix`);
  - parses `wrapper.h`;
  - runs `clang` (include-path discovery), `rustc --version` and `rustfmt` (bindgen's default formatter is Rustfmt;
    `RUSTFMT` or PATH);
  - writes `OUT_DIR/bindings.rs`, which is compiled into `earful`.

**[fact]** whisper-rs-sys ships pregenerated bindings. `src/bindings.rs` has 5,964 lines and says it was generated by
rust-bindgen 0.72.1. Every `whisper_*`/`ggml_*` function declared in `whisper.h`, `ggml.h`, `ggml-backend.h` and
`ggml-cpu.h` is in it; I compared names, not signatures. It has **no** `ggml-vulkan.h` declarations. Earful's
Vulkan variant calls `whisper_rs::vulkan::list_devices()` (`crates/earful/src/variant.rs:238`), which needs
`ggml_backend_vk_*`. So:

- **baseline and v3 (x86_64), baseline (aarch64):** can use the bundled bindings today, by setting
  `WHISPER_DONT_GENERATE_BINDINGS=1` in `buildEnv`. **[judgement]** This needs a test build to confirm, which I did
  not run.
- **vulkan:** needs bindgen, or bindings that we or upstream vendor with the Vulkan header.
- **Even with the variable set**, bindgen, clang-sys and libloading are still *compiled*. Their tiny build scripts
  still run, and bindgen's code is linked into whisper-rs-sys's build-script binary, but it is never called. That
  removes libclang, clang and rustfmt from the release path and with them the 33k lines of parsing and codegen that
  write Rust into the binary.
  - **[judgement]** It is not a full defence against a *malicious* bindgen release. Linked code can run before
    `main` through `.init_array`. Only removing the dependency (section 7, R6) closes that.

### How the release workflow builds

**[fact]** Source: `.github/workflows/earful-release.yml`, `scripts/release.ts`, `flake.nix`, `nix/*.nix`,
`flake.lock`, `rust-toolchain.toml`.

**Is the toolchain pinned? Yes.**

- Rust is 1.100.1 (`rust-toolchain.toml`), with rustfmt and clippy, through rust-overlay pinned at `e26da0b`
  (2026-12-15). rust-overlay fetches the official rustup dist files by hash.
- nixpkgs is `nixos-26.11` at `58ac2f0` (2026-12-14). It supplies:
  - zig 0.17.1 and cargo-zigbuild 0.23.4 (C/C++ compiler and linker for glibc 2.35);
  - cmake, pkg-config, alsa-lib, Vulkan headers, the loader and shaderc;
  - clang/libclang (through `bindgenHook`) and git.
- Actions are pinned to commit SHAs.
- Gaps: crates are pinned by `Cargo.lock` checksums with `--locked`, not `--frozen`. `PATH` still contains the
  runner image's `/usr/bin` and `/usr/local/bin` behind the Nix shell, so CMake's `find_program` (git, ccache,
  sccache) can pick up runner-image tools.

**Is there network access during the build? Yes.**

- `nix develop -c just earful-release-build <variant>` runs `cargo zigbuild --locked --release …` directly on the
  runner, not in a Nix derivation.
- Cargo downloads crates from crates.io in the same process, and every build script and proc macro runs with full
  network access as the runner user.
- No build script I read uses the network. Nothing *prevents* one from doing so.

**Is it hermetic? No.**

- The build process gets the runner's environment, minus `GIT_*`, `CMAKE_*`, `GGML_*`, `WHISPER_*` and `*FLAGS`
  (a denylist).
- `RUSTC_WRAPPER`, `RUSTFLAGS` (non-Vulkan), `CARGO_*`, `CC`/`CXX`/`AR`, `AWS_LC_SYS_*`, `BINDGEN_*`,
  `LIBCLANG_PATH`, `RUSTFMT` and `PKG_CONFIG_*` pass through.
- On a hosted runner the workflow controls these, so this is defence in depth, not an open hole. **[judgement]**
- The hermetic build exists, but not for releases: `nix/earful.nix` (`nix build .#earful`, run by `nix flake check`
  in CI) builds in the Nix sandbox, with no network, vendored crates and `--remap-path-prefix`. It produces a
  different binary: Nix glibc and libstdc++, not zig and glibc 2.35. It is not what ships.

**What provenance or attestation is produced?**

- The `publish` job (environment `release`, `id-token: write`) runs `actions/attest-build-provenance` v4.2.2 over the
  tarballs: SLSA provenance, signed with Sigstore and stored in GitHub's attestation store.
- It also writes `SHA256SUMS`, and the mod pins a SHA-256 per release (ADR 0016).
- Good separation: no crate build code runs in the job that holds write tokens. `publish` only runs node, `gh`,
  `cargo metadata` and `cargo tree`, and the last two do not run build scripts.
- **[judgement]** The provenance shows *which workflow at which commit* produced the tarball. It does not show that
  the build was untampered. It signs whatever the build job produced, including a binary poisoned at build time. The
  build runs in the same workflow, not a separate reusable one, so this is about SLSA Build L2, not L3.

**Can a build-time compromise be detected (reproducible builds)? Not today.**

- The tarball packing is deterministic: sorted, owner 0, commit mtime, `gzip -n`.
- The binaries are not shown to be reproducible, and nothing rebuilds them to compare.
- Known sources of difference:
  - no `--remap-path-prefix` in the release build, so `~/.cargo/registry` and workspace paths end up in panic
    locations;
  - ggml's `__FILE__` asserts carry the absolute OUT_DIR path;
  - ggml's CMake bakes `git rev-parse --short HEAD` of the herdr-voice checkout, plus `-dirty`, into `ggml_commit()`
    (finding B3).
- On GitHub-hosted runners these are probably stable from run to run (same paths, same commit), so two CI builds may
  already match. **[judgement]** Unverified.
- A caveat to keep in mind: reproducibility catches a compromised *build machine or runner*. It does not catch a
  compromised *crate*. A malicious build script produces the same malicious output every time. For crates, the
  defences are the lock file, the 7-day Dependabot cooldown and the vet audits.

## 3. Governance

**[fact]** Signals as of 2026-12-19. Sources: the crates.io API, the GitHub API, the OpenSSF Scorecard API and the
RustSec advisory-db.

| Signal | bindgen 0.72.1 | clang-sys 1.9.1 | libloading 0.8.9 | cmake 0.1.58 | cc 1.14.0 |
| --- | --- | --- | --- | --- | --- |
| Repo / org | rust-lang/rust-bindgen (org) | KyleMayes/clang-sys (user), moving into KyleMayes/clang-rs | nagisa/rust_libloading (user) | rust-lang/cmake-rs (org) | rust-lang/cc-rs (org) |
| crates.io owners | rust-lang-owner | KyleMayes, madsmtm | nagisa | rust-lang-owner | rust-lang-owner |
| Publisher of this version | emilio (manual) | madsmtm (manual), 2026-07-29 | nagisa (manual) | rust-lang-owner | crates.io **trusted publishing**, run 48730891089, sha 5935be1 |
| Committers, last 12 months | 98 commits; emilio 24, then 5 others with 3–9 | 14 commits; madsmtm 9 | 10 commits; several one-off contributors | 16 commits; hashcatHitman 11 | 100+ commits; NobodyXu, waltuov, bots |
| Latest release | 0.73.2 (2026-09-08) | 1.9.1 (1.9.0 and 1.8.2 yanked) | 0.9.1 (2026-11-13) | 0.1.58 | 1.15.0 (2026-12-18) |
| Crate == git tag | yes: sha d874de8, tag v0.72.1 (release branch, not on main) | yes: 8844c21, tag v1.9.1 | yes: f4ec9e7, tag 0.8.9 | yes: 6319069, tag v0.1.58 | yes: 5935be1, tag cc-v1.14.0 |
| Security contact | Rust project policy (Scorecard Security-Policy 10) | none (no SECURITY.md, private reporting off) | none | Rust project policy | Rust project policy (Scorecard 10) |
| RustSec / GHSA | none | none | none | none | none |
| Scorecard | 5.3 (2026-11-09) | 3.3 (2026-12-14), Maintained 0; clang-rs 3.2 | 3.5 (2026-11-23), Maintained 1 | no Scorecard | 6.7 (2026-11-09) |
| Fuzzing | none per Scorecard | none | none | none | none |
| Downloads (all time / 90 d) | 523M / 130M | 409M / 101M | 733M / 205M | 483M / 170M | 1.75G / 500M |
| Earful's vet cover today | Tier 1: imported safe-to-deploy chain (Mozilla, Zcash…) to 0.72.1 | Tier 3: AI audit, **human review pending** | Tier 3: AI backward delta from Mozilla's full 0.9.0 audit, **pending** | Tier 1: trusted rust-lang-owner | Tier 1: trusted rust-lang-owner, plus our trusted-publisher entry `github:rust-lang/cc-rs` |

**[fact]** I compared each crate's published files with the git commit in its `.cargo_vcs_info.json` (`diff -r`,
ignoring the normalised `Cargo.toml`). They are identical. bindgen also carries a copy of the repo's root README.
`Cargo.toml.orig` matches the repo's `Cargo.toml` for all five.

Notes:

- **rust-lang crates (bindgen, cc, cmake).**
  - Backed by the Rust project and published through the shared `rust-lang-owner` account or trusted publishing. cc
    has the strongest release practice of the five: release-plz and trusted publishing, so each release ties to a
    workflow run and commit.
  - bindgen is effectively led by emilio (Mozilla, which uses it in Firefox). Mozilla's auditors cover it delta by
    delta.
  - cmake-rs is small, slow-moving and has one main contributor in the last year. **[judgement]** It is fine for a
    1.2k-line wrapper.
  - cc releases weekly. The 7-day cooldown in `.github/dependabot.yml` is the right brake.
- **clang-sys (KyleMayes).**
  - The weakest governance here: two individuals, no security contact, Scorecard 3.3 with Maintained 0.
  - The repo is being folded into `KyleMayes/clang-rs` (issue clang-rs#195, opened 2026-08-04 by madsmtm). The
    `clang-rs` tree already has `clang-sys/` at 1.9.1.
  - 1.9.1 is the first release from madsmtm; all earlier ones were KyleMayes's. That is a publisher change within 6
    months, a red flag in our own tier 2 table.
  - Mitigating facts: madsmtm (Mads Marquart, GitHub since 2015) is a public member of the `rust-lang` GitHub org,
    and the published 1.9.1 matches its signed tag.
  - The repo has a `workflow_dispatch` "SSH" workflow (`mxschmitt/action-tmate@v3`, unpinned actions). Only
    maintainers can start it and it publishes nothing. **[judgement]** Low risk; it is a hygiene signal.
- **libloading (nagisa).**
  - One long-standing maintainer (Simonas Kazlauskas, since 2015), no security contact. **[judgement]** Bus factor 1,
    offset by its simplicity: about 2.4k lines of dlopen/LoadLibrary wrappers.
  - Mozilla has fully audited 0.9.0, not 0.8.x.
  - In Earful it runs only inside bindgen, to load libclang. **[fact]** `cargo tree -i libloading`: the only path is
    clang-sys → bindgen → whisper-rs-sys (build).
- **Why libloading is 0.8.9 and not 0.9: confirmed.**
  - **[fact]** clang-sys 1.9.1 declares `libloading = { version = "0.8", optional = true }`, both on crates.io and in
    the current `clang-rs/clang-sys/Cargo.toml`. bindgen 0.72.1 and 0.73.2 both take `clang-sys ^1`.
  - Upstream PR KyleMayes/clang-sys#211 ("Bump libloading to 0.9", by DaniPopes, open since 2026-03-20) is clean and
    mergeable. madsmtm held it back because 0.9 raises the MSRV to 1.88 (clang-sys is at 1.71), then asked for it to
    be re-filed against clang-rs.
  - **What would unblock 0.9:** a clang-sys release that accepts it. clang-sys uses only `Library::new(&PathBuf)` and
    `Library::get(&[u8])`, and both still exist in 0.9. **[judgement]** A range `libloading = ">=0.8, <0.10"` should
    compile against both and keep the 1.71 MSRV for those who resolve 0.8. That is the PR to propose (section 7, R7).
  - Earful cannot get there on its own without `[patch]`ing clang-sys.
  - The gain is evidence, not security. On Unix, 0.9 changed no security-relevant code (its NUL fix is Windows only).
    But Mozilla's full audit of 0.9.0 would make libloading tier 1 instead of a pending backward delta.

## 4. Code review

### Scope and depth

**Read in full:**

- the build scripts and build modules in the table above (apart from aws-lc-sys);
- whisper-rs-sys `build.rs`, `wrapper.h` and `src/lib.rs`;
- clang-sys `build.rs` and `build/{common,dynamic}.rs` discovery logic, and `src/link.rs`'s loader;
- bindgen `build.rs`, plus the process, file and environment code in `lib.rs` and `features.rs`;
- libloading's use by clang-sys;
- Earful's `release.ts` build path, `flake.nix`, `nix/earful.nix`, `nix/shell.nix` and the release workflow;
- ggml's top-level CMake for git, ccache and FetchContent.

**Sampled:**

- aws-lc-sys's builder (process and environment use);
- the environment variables cc and cmake read and the processes they start (grep, plus the relevant functions);
- whisper.cpp's CMake tree for downloads (grep);
- bundled `bindings.rs` against the headers (function names only).

**Not read:**

- bindgen's IR and codegen (about 30k lines);
- cc's 13.6k lines beyond the environment and process code;
- syn, quote and proc-macro2, and the other proc macros (their tier 1 trust or audits stand);
- quick-xml;
- the C/C++ that cc and cmake compile.

The `unsafe` code matters little here, since the inputs are trusted vendored files:

- libloading: 68 `unsafe` (dlopen/dlsym FFI);
- clang-sys: 9 outside its generated extern block;
- bindgen: about 180, nearly all in `clang.rs` wrapping libclang;
- cc: 36; jobserver: 39; cmake: 1;
- fs_extra, glob, dunce and pkg-config: 0.

I did not review these line by line. I did not build or run anything. The bindings claim for baseline and v3 needs a
test build.

**Other build-time crates' cover today [fact]:**

- Tier 1 (trusted publishers): syn, proc-macro2, quote (imports), prettyplease, serde_derive, thiserror-impl,
  ref-cast-impl, unicode-ident (dtolnay); regex*, memchr (BurntSushi); clap_derive (epage); tokio-macros (Darksonn);
  autocfg, either (cuviper); glob, jobserver, cfg-if (rust-lang-owner); log, libc (rust-lang trusted publishing).
- Imported audits: cexpr, nom 7.1.3, semver, dunce, shlex, heck, visibility, pkg-config.
- **Tier 3, pending human review:** clang-sys, libloading, fs_extra, wayland-scanner, schemars_derive,
  minimal-lexical, rustc-hash (delta) and bitflags (delta).
- **Exempt:** quick-xml (Mozilla's imports cover 0.41.0, but only at safe-to-run) and itertools.

### Findings

| # | Finding | Where | Severity | Earful reaches it? |
| --- | --- | --- | --- | --- |
| B1 | The release build is non-hermetic and online. Crates are fetched and every build script and proc macro runs in one process, with network access, as the runner user. The environment is filtered by a denylist. The Nix sandbox build exists but does not produce the release. | `scripts/release.ts:239`, `buildSteering` l.112; `earful-release.yml` build job | Medium (defence in depth; this is where a poisoned crate would act) | Yes, every release |
| B2 | bindgen, libclang, clang and rustfmt run in every release, although baseline and v3 could use the shipped bindings. The bindgen output is Rust compiled straight into `earful`. | whisper-rs-sys `build.rs:119–174` | Medium (most executed build-time code with the most direct path into the binary) | Yes |
| B3 | ggml's CMake runs `git rev-parse` and `git diff-index` in `OUT_DIR/whisper.cpp`. Git walks up to the **herdr-voice** checkout, so `ggml_commit()` embeds herdr-voice's short hash and possibly `-dirty`. It runs `git` from PATH. | `whisper.cpp/ggml/CMakeLists.txt:10–36` | Low (reproducibility; one more tool on the path) | Yes |
| B4 | `GGML_CCACHE` defaults to ON. If `ccache` or `sccache` is on PATH, every C/C++ compile goes through it. A shared or poisoned compiler cache would feed the build. Neither is in the Nix shell, so it depends on the runner image. | `ggml/src/CMakeLists.txt:68–89` | Low | Only if present on PATH (not verified on the runner image) |
| B5 | whisper-rs-sys turns **every** `WHISPER_*`, `GGML_*` and `CMAKE_*` environment variable into CMake definitions. Earful already strips these and sets its own. Good, keep it. | `build.rs:279–287`; `release.ts:112` | Info (mitigated) | Mitigated |
| B6 | If bindgen fails, whisper-rs-sys silently uses `src/bindings.rs` (a cargo warning). A release can therefore contain different bindings depending on whether libclang loaded. | `build.rs:166–171` | Low | Possible |
| B7 | whisper-rs-sys deletes `bindings/javascript/package.json` relative to its own source folder: a write outside OUT_DIR. | `build.rs:356` | Info | Harmless (the file does not exist) |
| B8 | libclang discovery trusts `LIBCLANG_PATH`, `LLVM_CONFIG_PATH`, `LD_LIBRARY_PATH`, `LIBRARY_PATH`, and `/usr/lib*` and `/usr/local/lib*` globs, and dlopens the highest-versioned match. On a dirty machine another libclang could be loaded. In the release build `LIBCLANG_PATH` points to Nix's. | clang-sys `build/common.rs:264–368`, `src/link.rs:238` | Low | Release: Nix-pinned. Dev machines: depends |
| B9 | Variables that can steer the build pass the denylist: `RUSTC_WRAPPER` (cargo, and cc uses it too), `RUSTFLAGS`/`CARGO_ENCODED_RUSTFLAGS`, `CC`/`CXX`/`AR`, `AWS_LC_SYS_*` (`CMAKE_BUILDER`, `NO_ASM`, `SYSTEM_DIR`, `CFLAGS`, `CC`), `BINDGEN_EXTRA_CLANG_ARGS*`, `RUSTFMT`, `PKG_CONFIG_*`. | `release.ts:112–125` | Low (the workflow controls the environment; matters for local release builds) | Release: not set by the workflow |
| B10 | No `--remap-path-prefix` and no `-ffile-prefix-map` in release builds, so absolute runner paths are embedded. That is a reproducibility obstacle across machines, and a small information leak (runner layout only). | `release.ts` `buildEnv` | Low | Yes |
| B11 | The attestation covers the tarball's origin, not its integrity against build-time compromise; there is no second build. | `earful-release.yml` publish job | Medium (detection gap) | Yes |
| B12 | No prebuilt binaries are executed at build time on Linux. All five core crates match their signed tags. No network code in any build script or proc macro. | n/a | Positive | n/a |

## 5. Risk assessment

**Likelihood: low.** **[judgement]**

- **Suppliers:** three of the five core crates are Rust-project crates; cc uses trusted publishing; bindgen has
  continuous safe-to-deploy audits by Mozilla.
- **Pinning:** crates are hash-pinned by `Cargo.lock`, `--locked` and the 7-day cooldown; the toolchain and tools by
  `flake.lock`.
- **No caches:** the release restores no cache, so cache poisoning is closed (zizmor).
- **Weakest points:**
  - clang-sys's thin governance and recent publisher change;
  - libloading's bus factor of 1;
  - the large amount of build-time code that executes, about 46 crates plus libclang, clang, rustfmt, cmake, git and
    zig.

**Impact: critical.** Any of these crates, or a tool they start, can change the release binary without being seen:

- extra Rust in `bindings.rs` or a proc-macro expansion;
- an extra object file or flag from cc or cmake.

That binary runs as the person, with the microphone and the clipboard, on every user's machine. The mod's SHA-256 pin
and the Sigstore attestation would both vouch for it.

Two further harms come from the online build:

- **Exfiltration:** whatever the runner holds during the build job. That is little: `contents: read`, no secrets,
  `persist-credentials: false`.
- **Lateral tampering:** with other matrix jobs' artifacts. **[judgement]** This is possible in principle through the
  runtime token in runner memory. It adds little beyond tampering with one's own binary.

**Overall: medium.** The suppliers are about as good as build tooling in the Rust ecosystem gets, so a compromise is
unlikely. But the impact is total, and the pipeline has no step that would *notice* one: the build is not sandboxed,
not reproducible and not rebuilt. ADR 0005 asks for signed attestations, and they exist. Today they show where a
binary was built, not that it was built from the reviewed inputs. Closing the detection gap and shrinking the code
that executes are cheap compared with the impact, which is why I rate this medium and not low.

## 6. Recommendation

**Accept with conditions** as the build-time family, at cargo-vet **`safe-to-deploy`**, the criterion ADR 0020 and
cargo-vet require for build dependencies.

Conditions before 0.1.0 (not a pre-release):

1. A person reviews and approves the pending tier 3 audits in this family: clang-sys 1.9.1, libloading 0.9.0 → 0.8.9
   and fs_extra 1.3.0. Also the other pending build-time ones (wayland-scanner, schemars_derive, minimal-lexical,
   rustc-hash, bitflags), or replace them with imports.
   - For clang-sys, the note should record the 2026-07 publisher change (madsmtm, a `rust-lang` org member) and the
     move to `KyleMayes/clang-rs` as known.
2. Baseline and v3 release builds set `WHISPER_DONT_GENERATE_BINDINGS=1` in `buildEnv` (R2). The build fails if
   whisper-rs-sys prints "Using bundled bindings" unexpectedly, or prints the generation warning.
3. The release build process gets an environment allowlist, and `GGML_CCACHE=OFF` and `GIT_CEILING_DIRECTORIES` are
   set (R3).

**safe-to-run versus safe-to-deploy for build dependencies.** Keep safe-to-deploy.

- **For safe-to-run:**
  - For build-only crates, most of what safe-to-deploy adds (soundness of unsafe code under hostile input) does not
    apply, because the input is trusted.
  - The property that matters (no surprising side effects, faithful output) is close to safe-to-run's "no surprising
    consequences".
- **Against:**
  - ADR 0020 says safe-to-deploy "for what ships or runs at build time".
  - My understanding of cargo-vet 0.10 (verify before relying on it): it gives build-dependencies the normal
    criteria, and `dependency-criteria` can lower only edges from first-party crates. So lowering a transitive build
    dependency such as quick-xml cleanly is not possible anyway.
  - The large build crates (bindgen, cc, cmake, syn) already have safe-to-deploy evidence, so there is little to
    gain.
- **Better:** when auditing a build-only crate at safe-to-deploy, aim the review at output integrity and side effects
  (what it runs, writes, reads and emits), not at the soundness of every unsafe line, and say so in the notes. For
  quick-xml, cite Mozilla's safe-to-run audits in the exemption as supporting evidence, which it already does.

## 7. Remediation

| # | Action | Effort | Reduces | Priority |
| --- | --- | --- | --- | --- |
| R1 | Human review of the pending tier 3 audits listed in section 6, condition 1 | S–M | Unreviewed build-time code accepted on an agent's word | P1 (0.1.0 blocker under ADR 0020) |
| R2 | Set `WHISPER_DONT_GENERATE_BINDINGS=1` in `buildEnv` for baseline and v3 (it must be in `buildEnv`, because `buildSteering` strips `WHISPER_*`). Add a check that the build log has no "Unable to generate bindings" or "Using bundled bindings" line, or that `OUT_DIR/bindings.rs` equals the crate's `src/bindings.rs` byte for byte. Keep bindgen for vulkan until R6. | S | libclang, clang, rustfmt and bindgen's codegen running in 3 of the 5 release builds; B6's nondeterminism | P1 |
| R3 | Build-process environment: switch `buildProcessEnv` from a denylist to an allowlist: `PATH` (Nix shell first, ideally only Nix), `HOME`, `TMPDIR`, `LIBCLANG_PATH`/`BINDGEN_EXTRA_CLANG_ARGS` only where bindgen still runs, `PKG_CONFIG_PATH`, plus `buildEnv`. Add `GGML_CCACHE=OFF`, and `GIT_CEILING_DIRECTORIES=<target dir>` (or `GIT_DIR=/nonexistent`) so ggml records `unknown` instead of herdr-voice's hash. | S | B3, B4, B9; stray tools and variables steering a release | P1 |
| R4 | Offline compile: in the build job, run `cargo fetch --locked` first, then `cargo zigbuild --frozen --offline` with no network. Options: `unshare -rn` (user namespaces work on ubuntu-22.04 runners; check on the arm runner), or the build inside a Nix derivation, where zig and cargo-zigbuild run fine in the sandbox (`importCargoLock` vendoring). The Nix route also isolates the build from the runner's `/usr`. | M (unshare) / L (derivation) | Exfiltration and download-and-run by a compromised build script; non-hermetic tool lookup | P2, the top structural fix |
| R5 | Reproducibility check. Add `--remap-path-prefix` for `$CARGO_HOME` and the workspace, and `-ffile-prefix-map` for C/C++ through `buildEnv` (CFLAGS/CXXFLAGS are stripped from the outside environment, so set them there). Then a `rebuild` job on a second runner rebuilds each variant, and `pack` or `publish` fails unless the SHA-256 values match. Later: the owner rebuilds a tagged release locally in `nix develop` and compares it with SHA256SUMS. Publish the per-binary hashes in the release notes. | M | B10, B11: detects a compromised runner, image or action. It does *not* detect a malicious crate (that is R1, the lock file and the cooldown). | P2 |
| R6 | Remove bindgen from the release path entirely. Upstream (whisper-rs is on Codeberg, tazz4843/whisper-rs): a draft PR making `bindgen` an optional build-dependency behind a default `generate-bindings` feature that whisper-rs passes through, and shipping pregenerated `bindings-vulkan.rs` (wrapper.h with `GGML_USE_VULKAN`). Fallback: `[patch.crates-io] whisper-rs-sys` with a vendored copy whose build script only copies bindings that we generate in CI and check in. | M (upstream) / M (patch, plus a re-audit on each update) | All of bindgen, clang-sys, libloading, cexpr, nom 7, minimal-lexical, itertools, regex*, prettyplease and shlex leave the build (about 15 crates, 33k+ lines); closes the `.init_array` residual from R2 | P3 |
| R7 | Upstream: re-file KyleMayes/clang-sys#211 against KyleMayes/clang-rs, with `libloading = ">=0.8, <0.10"` instead of `"0.9"`, so the MSRV stays at 1.71 for those who resolve 0.8 and Earful can take 0.9.x. Draft only; do not file from here. | S | libloading moves to a version with Mozilla's full safe-to-deploy audit (tier 1); off an old line | P3 |
| R8 | Attestation hardening: move build, pack and attest into a reusable workflow called from the release workflow (signer isolation, SLSA Build L3 style). Also attest each binary, not only the tarballs. Document `gh attestation verify --repo dafrick/herdr-voice` in the README or SECURITY.md. | S–M | Provenance forged by code in the calling workflow; easier verification by users and the mod | P3 |
| R9 | Keep: `--locked`, SHA-pinned actions, no caches, the `GGML_*`/`CMAKE_*`/`WHISPER_*` stripping, the 7-day cooldown, `persist-credentials: false`, and no build in the job that holds write tokens. | – | – | Keep |
| R10 | Monitoring and re-audit triggers: the clang-sys release moving to clang-rs (new repo and workflow: re-assess at tier 3); any new clang-sys or libloading publisher; bindgen 0.73 once whisper-rs-sys takes it (Mozilla delta expected); cc's weekly releases (rely on the cooldown and the trusted-publisher pin `github:rust-lang/cc-rs`; re-check if `trustpub_data` disappears); a flake.lock bump changing zig, cargo-zigbuild, cmake or clang (review the diff in the Dependabot PR). | S | Silent governance drift | Ongoing |

## 8. Sources

- herdr-voice: `modules/earful/Cargo.lock`, `crates/earful/Cargo.toml`, `scripts/release.ts`,
  `.github/workflows/earful-release.yml`, `flake.nix`, `flake.lock`, `nix/earful.nix`, `nix/shell.nix`,
  `.cargo/config.toml`, `rust-toolchain.toml`, `.github/dependabot.yml`, `modules/earful/supply-chain/`,
  `docs/adrs/0005-security-first.md`, `docs/adrs/0020-accept-dependencies-by-tiered-trust.md`,
  `openspec/changes/add-repo-foundation/design.md` (https://github.com/dafrick/herdr-voice)
- Crate sources: from crates.io through `cargo metadata --locked` (checksums from Cargo.lock), read in
  a local cargo registry
- crates.io API: https://crates.io/api/v1/crates/{bindgen,clang-sys,libloading,cmake,cc} (owners, versions,
  `published_by`, `trustpub_data`, dependencies)
- Upstream repos and tags: https://github.com/rust-lang/rust-bindgen (v0.72.1),
  https://github.com/KyleMayes/clang-sys (v1.9.1), https://github.com/KyleMayes/clang-rs,
  https://github.com/nagisa/rust_libloading (0.8.9), https://github.com/rust-lang/cmake-rs (v0.1.58),
  https://github.com/rust-lang/cc-rs (cc-v1.14.0)
- clang-sys libloading PR: https://github.com/KyleMayes/clang-sys/pull/211; repo merge:
  https://github.com/KyleMayes/clang-rs/issues/195
- libloading changelog (0.9.0 breaking changes, MSRV 1.88):
  https://github.com/nagisa/rust_libloading/blob/master/src/changelog.rs
- OpenSSF Scorecard: https://api.securityscorecards.dev/projects/github.com/rust-lang/rust-bindgen, …/rust-lang/cc-rs,
  …/KyleMayes/clang-sys, …/KyleMayes/clang-rs, …/nagisa/rust_libloading (none for rust-lang/cmake-rs)
- RustSec advisory-db: https://github.com/rustsec/advisory-db/tree/main/crates. None for the five core crates.
  quick-xml RUSTSEC-2026-0194 and RUSTSEC-2026-0195 are patched in 0.41.0, the version in use. shlex RUSTSEC-2024-0006
  is patched in 1.3.0, the version in use.
- whisper-rs (upstream of whisper-rs-sys): https://codeberg.org/tazz4843/whisper-rs
- cargo-vet criteria: https://mozilla.github.io/cargo-vet/built-in-criteria.html
- GitHub artifact attestations and SLSA levels:
  https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations

## Decision

- **Status:** Pending: the owner's review.
- **By:** —
- **Date:** —
- **Conditions:** —
- **Comments:** —

### Records decided on their own

The owner decided these records on their own; the report above stays pending:

- **Approved** by @dafrick on 2026-12-19: `audits.clang-sys` 1.9.1, `audits.libloading` 0.9.0 -> 0.8.9,
  `audits.fs_extra` 1.3.0, `audits.minimal-lexical` 0.2.1, `audits.bitflags` 2.11.1 -> 2.13.2,
  `audits.wayland-scanner` 0.31.11, `audits.schemars_derive` 1.2.3 and `audits.rustc-hash` 2.1.1 -> 2.1.5.
- **Comment on libloading:** "why not use 0.9.0?"
  - **Answer:** clang-sys 1.9.1, which bindgen uses to load libclang, requires `libloading = "0.8"`, and Earful
    cannot choose a version for it without patching clang-sys. Upstream PR KyleMayes/clang-sys#211 (bump to 0.9)
    would unblock it; it waits on the move of clang-sys into KyleMayes/clang-rs (section 3). When a clang-sys
    release accepts 0.9, Earful takes it and Mozilla's full audit of 0.9.0 covers libloading.

## Audit notes

The notes of the approved audits, as the agent wrote them; `audits.toml` keeps only a summary of each.

- **clang-sys 1.9.1** (`safe-to-deploy`): Read build.rs, build/{common,dynamic,static,macros}.rs, src/link.rs and
  src/support.rs in full; src/lib.rs (2.9k lines of extern declarations and enums) skimmed, its only unsafe is
  mem::zeroed Default for C structs. With bindgen's runtime feature build.rs does nothing. At run time (inside
  bindgen, build-time only) it looks for libclang in LIBCLANG_PATH, llvm-config --prefix (LLVM_CONFIG_PATH),
  LD_LIBRARY_PATH, LIBRARY_PATH and fixed /usr/lib* globs, checks the ELF class from the header and dlopens it
  through libloading; support.rs runs clang and llvm-config (CLANG_PATH, PATH) to find include dirs. No network.
- **libloading 0.9.0 -> 0.8.9** (`safe-to-deploy`): Backward delta from Mozilla's full audit of 0.9.0 (the imported
  0.7.x -> 0.8.6 chain has no full root). 0.8.9 is the std-based 0.8 line (edition 2015, CString-based errors).
  Unix: dlopen/dlsym/dlclose/dlerror FFI, interior NULs rejected, a size check before transmuting symbols; Windows:
  LoadLibraryExW/GetProcAddress. No build.rs, no file, network or process access; dependencies cfg-if (unix) and
  windows-link (windows). Build-time only: clang-sys loads libclang with it inside bindgen.
- **fs_extra 1.3.0** (`safe-to-deploy`): 2.8k lines, no unsafe, no build.rs, no dependencies, no network, process
  or environment access; wraps std::fs (create_dir*, recursive read_dir walk, std::fs::copy, remove_dir_all,
  metadata). Read the copy, create, remove, move and directory-listing paths. Overwrite/skip checks are separate
  exists() calls (not atomic) and the walk follows symlinked directories, acceptable for trusted build-time paths.
  Only whisper-rs-sys's build script uses it, to copy the vendored whisper.cpp into OUT_DIR.
- **minimal-lexical 0.2.1** (`safe-to-deploy`): 5.4k lines of float parsing; no build.rs, no I/O, no dependencies.
  All 46 unsafe uses reviewed: unchecked push/extend/resize/set_len in StackVec and HeapVec are guarded by capacity
  checks in the safe wrappers; normalize/shl_limbs check bounds explicitly; get_unchecked in pow_fast_path and
  int_pow_fast_path is bounded by is_fast_path and the exponent limits; the x87 fldcw/fnstcw asm compiles only with
  the nightly feature (off). The Bytecode Alliance audited this version for safe-to-run. Build-time only (nom 7 ->
  cexpr -> bindgen).
- **bitflags 2.11.1 -> 2.13.2** (`safe-to-deploy`): The 1k-line diff only changes macro_rules code:
  #[bitflags(flag_name = ...)] renaming through token-tree macros that emit a private module of name constants,
  Flags::all_named() and iter_equal_names() (a safe iterator over FLAGS), and all() computed in a const. No new
  unsafe (external.rs 2, internal.rs 1, unchanged), no dependency changes, no build.rs, no I/O.
- **wayland-scanner 0.31.11** (`safe-to-deploy`): Proc macro, compile time only. Opens only the protocol XML path the
  calling crate gives (relative to CARGO_MANIFEST_DIR) and parses it with quick-xml. The generated client and server
  code contains no unsafe; the only unsafe is in c_interfaces, used for the sys backend. rustfmt is spawned only in
  tests.
- **schemars_derive 1.2.3** (`safe-to-deploy`): Proc macro, 3.2k lines, #![forbid(unsafe_code)], no build.rs, no file,
  environment, process or network access (include_str! only for its own docs). Dependencies proc-macro2, quote, syn,
  serde_derive_internals. The generated JsonSchema impls refer only to ::core, ::alloc and schemars::_private helpers
  and contain no unsafe. Attribute parsing and code generation read, not every branch traced. Reviewed 1.2.3 directly
  (a delta from Embark's 0.8.12 would be about 4.5k changed lines).
- **rustc-hash 2.1.1 -> 2.1.5** (`safe-to-deploy`): Hash-function changes only: the 32-bit finish xors with a 15-bit
  rotate, a FAST_WIDE_MUL const selects the multiply_mix path, multiplies are wrapping, and the bulk byte loop is
  rewritten with chunks_exact (same coverage). Default is derived; the optional rand dep moves 0.8 -> 0.9; CI
  workflows are hash-pinned. No unsafe, no build.rs, no I/O. Build-time only in earful (bindgen).
