# Review: speech (whisper-rs, whisper-rs-sys)

- **Covers:** whisper-rs 0.16.0, whisper-rs-sys 0.15.0, and whisper.cpp v1.8.3 / ggml 0.9.5 bundled in it.
- **Records:** `audits.toml`: `whisper-rs-sys` 0.15.0 (approved). `config.toml`: exemption `whisper-rs` (approval pending; ends
  2027-03-31, as Earful moves to transcribe-cpp, #74).
- **Report:** an AI agent's deep audit, dated 2026-12-19. It is not a person's attestation; the decision at the end says what the owner decided.
- **Re-review by:** 2027-06-19 (governance included, even if no version changes), and on any trigger in the [procedure](../README.md#when-to-come-back).
- **Withheld:** findings not yet fixed or reported upstream are summarised without their details, until they are reported.

Snapshot date for every figure: 2026-12-19. **[fact]** marks something I checked; **[judgement]** marks my assessment.

## 1. Summary

**Rating: Medium. Recommendation: accept with conditions.** Earful's own use is careful and avoids every unsound
API I found, but the stack has three weaknesses: a single-maintainer binding with no CI and no release for 9 months;
an upstream whisper.cpp with no security policy, no private reporting and no fuzzing; and a vendored whisper.cpp
(v1.8.3) that is about 11 months old and lacks loader fixes for a stack-buffer overflow and out-of-bounds reads on
malformed model files. These are reachable today only through a model file that was changed on disk after its
SHA-256 check, because Earful checks a Whisper model's hash at install but only its size at load. The conditions:
hash-check the model before whisper.cpp parses it, ban the unsound whisper-rs APIs by lint, and move to
whisper.cpp ≥ 1.9.5 by a dated deadline.

## 2. How Earful uses it

**[fact]** Taken from `modules/earful/crates/earful/Cargo.toml`, `src/transcribe/{whisper,vad}.rs`,
`src/models/*`, `src/variant.rs`, `nix/earful.nix`, `scripts/release.ts` and `.cargo/config.toml`.

- **Version and features.** `whisper-rs = "=0.16.0"` with default features (none), plus `vulkan` behind Earful's
  own `vulkan` feature. Releases build three Linux variants: baseline CPU, x86-64-v3 CPU, and Vulkan.
  `GGML_OPENMP=OFF` and `GGML_NATIVE=OFF`. The release build scrubs the environment (`scripts/release.ts:106-125`),
  so a stray `GGML_*`/`CMAKE_*` variable cannot reach CMake.
- **APIs reached.**
  - `WhisperContext::new_with_params` (from a path) with `use_gpu` set on Vulkan builds, `create_state`,
    `is_multilingual` and `token_eot`.
  - `FullParams::new(Greedy{best_of:5})` with the plain setters, plus `set_language` (only whisper's own static
    codes), `set_initial_prompt` (vocabulary cleaned of control characters, at most 100×80 characters) and
    `set_abort_callback_safe::<_, Box<dyn FnMut() -> bool>>`.
  - `WhisperState::full`, then `as_iter` / `get_token` / `token_id` / `token_probability` / `to_str_lossy` /
    `no_speech_probability`.
  - `get_lang_id` / `get_lang_str` (NUL is rejected first), `install_logging_hooks`, `print_system_info`,
    `vulkan::list_devices`.
  - VAD: `WhisperVadContext::new` (CPU, 1 thread), `detect_speech` and `probabilities`.
- **Not used.** Earful uses only the transcription, VAD and logging paths above; the other APIs, `*_unchecked` and
  `raw-api` are not used.
- **Threading.** One dedicated `earful-whisper` worker thread owns the context, state, VAD context and the cached
  `FullParams`. Nothing whisper-related crosses threads apart from `Arc`/atomic cancel flags inside the abort
  closure. Panics in the worker are caught (`catch_unwind`) and the state is dropped. Earful's Vulkan probe runs in a
  child process (`variant::probe`).
- **Input that reaches whisper.cpp.**
  - **Model files on disk** (`$XDG_DATA_HOME/earful/models/ggml-*.bin`, mode 0644). They come from a compiled-in
    catalogue: Hugging Face URLs pinned to a commit, with SHA-256 and size. The SHA-256 is checked after download
    and again on `models.install`. At load, the Whisper model is checked **only for size** (`Models::is_installed`,
    `models/mod.rs:173-176`). The VAD model is re-hashed whenever its size or mtime changes (`vad_verified`,
    `models/mod.rs:132-156`).
  - **Audio from the microphone**: stored as `i16` and converted to `f32` in [-1, 1] (`audio/capture.rs:152`), so no
    NaN or Inf can occur. Length is at most `limit_s` (1..=1800) + 5 s, about 28.9 M samples, below `i32::MAX`. Audio
    goes to the energy gate, then to VAD in chunks of 30 s or less, then to Whisper on the VAD span, which is at
    least 3,072 samples. Only in test builds (`Vad::Off`) can raw audio reach `full`.
  - **Local user strings**: the language code and the vocabulary (prompt), both validated.
  - **No network input** reaches whisper.cpp.

## 3. Governance

### Signals

| Signal | whisper-rs / whisper-rs-sys | whisper.cpp / ggml (ggml-org) |
|---|---|---|
| Owners / publishers [fact] | crates.io owner: one person, `tazz4843` ("Niko", Canada); every release in the last 2+ years was published by that account | GitHub org `ggml-org`; top committers in 2026: ggerganov 286, danbev 105, am17an 91, jeffbolznv 87, 0cc4m 76 |
| Commit share [fact] | Last 50 commits: Niko 41, six others 1–4 each | Broad, with several active maintainers |
| Org backing [fact/judgement] | None; personal project | ggml.ai (the company behind ggml); a broad contributor base. I did not verify any recent change of corporate ownership |
| Repo [fact] | Moved to Codeberg (`codeberg.org/tazz4843/whisper-rs`); the GitHub repo was archived 2025-07-30; 69 stars and 31 forks on Codeberg | 56k stars, 390 open issues, last push 2026-12-11 |
| Last release [fact] | whisper-rs 0.16.0 / -sys 0.15.0 on 2026-03-12; last commit 2026-03-14; nothing in the 9 months since | v1.9.6 on 2026-11-23 (v1.9.4 Sep, v1.9.5 Oct); v1.8.3 (the vendored one) on 2026-01-15 |
| Release practice [fact] | No git tags or releases on Codeberg; no trusted publishing (crates.io does not support Codeberg); `.cargo_vcs_info.json` names commit `7558e1b7`, and I confirmed the published `src/` and `build.rs` of both crates are byte-identical to that commit. CHANGELOG last updated for 0.8.0 (2023) | Releases are lightweight (unsigned) tags; `v1.8.3` = commit `2eeeba56` |
| CI [fact] | None found: no `.forgejo`/`.woodpecker` workflows, and `.github/` holds only a PR template | Extensive GitHub Actions, including `build-sanitize.yml` (ASan, TSan, UBSan) |
| Security policy [fact] | No SECURITY.md, no stated contact | whisper.cpp: no SECURITY.md (404), GitHub private vulnerability reporting **disabled**, 0 published GHSAs. llama.cpp's SECURITY.md (which covers `ggml/**`) says "The private security disclosure program is disabled until further notice … submit patches … as public PRs. Emails will be ignored." |
| Advisory history [fact] | No RustSec advisories for whisper-rs or whisper-rs-sys | whisper.cpp CVEs, all filed by VulDB from public issues: CVE-2025-14569 (UAF, examples only), CVE-2026-10298 (NULL deref in `whisper_model_load`), CVE-2026-17512 (OOB read in `log_mel_spectrogram`, fixed in 8631825d), CVE-2026-17513 (reachable assert, ftype), CVE-2026-110810 (OOB read via `ttype`, fixed in 1.9.5), CVE-2026-150756 (OOB read via `offset_t`, whisper-server, **open in 1.9.6**). Several entries say "has not responded yet". ggml/llama.cpp GHSAs include a series of GGUF parser overflows (CVE-2024-32878, -41130, CVE-2025-53630, CVE-2026-33298, CVE-2026-27940) and RPC bugs |
| Responsiveness [fact] | Unsound-API bugs left open: #243 `set_grammar` invalid pointer cast (2025-09); #277 / PR #278 abort-callback type confusion (2026-04-29, no response); #271 / #280 leaks; #283 build.rs issues (2026-06); PR #284 "Update whisper.cpp to v1.9.5" (2026-11-08) unmerged | Loader hardening landed in 2026: n_dims stack overflow (df1547b6, 2026-08-07), short-audio OOB read (8631825d), ttype (60c0be6a), VAD n_encoder_layers (a44e0784), n_vocab (b29763ed) |
| Adoption [fact] | whisper-rs 2.76 M downloads (1.52 M in the last 90 days); 110 reverse dependencies | Very wide |
| Fuzzing [fact] | None | No whisper.cpp project in OSS-Fuzz. OSS-Fuzz `llamacpp` fuzzes llama/GGUF loading (`fuzz_load_model`, `fuzz_inference` and others), which covers ggml/GGUF but **not** whisper.cpp's own GGML-format loader. llama.cpp also runs a periodic AI security scan |
| Scorecard [fact] | n/a (Codeberg) | api.securityscorecards.dev returns 404 for ggml-org/whisper.cpp and ggml-org/llama.cpp |

### Notes

- **[judgement] The bus factor for the binding is 1.** Its PRs get merged in bursts (11 on 2026-03-12), and safety
  bugs reported with a fix (PR #278) sit for 8 months. The binding pins whisper.cpp through a git submodule. So
  Earful's whisper.cpp version is whatever this one person last bumped it to, and upstream security fixes do not
  reach Earful unless he releases or we patch.
- **[judgement] Upstream is active and does fix memory-safety bugs in its loaders,** but it gives no private path
  for reports and does not fuzz the whisper loader. Its documented stance (llama.cpp SECURITY.md, "Untrusted
  models") is to run untrusted models in a sandbox. That puts the burden on us to load only trusted bytes.

## 4. Code review

### Scope and depth

- **Read in full [fact]:** all of whisper-rs 0.16.0 `src/` (4,364 lines across 20 files including examples; 128
  `unsafe` occurrences) and `build.rs`. Also whisper-rs-sys `build.rs`, `wrapper.h` and `Cargo.toml`.
- **Read, targeted [fact]:** whisper.cpp v1.8.3 `src/whisper.cpp`:
  - the model loader `whisper_model_load` (1485-1935) and VAD loader `whisper_vad_init_with_params` (4717-5075);
  - `whisper_vad_detect_speech`, the `whisper_full_get_*` accessors and the token functions;
  - initial-prompt handling and the abort-callback call sites;
  - ggml `ggml_nbytes` and `ggml_type_size`, the `gguf.cpp` overflow checks and `mem_size`;
  - the CMake files for network fetches.
- **Not read:** ggml compute kernels (CPU, Vulkan), `ggml-vulkan.cpp` (15.9k lines), the 174 Vulkan shaders, ggml
  backend/scheduler code, and the bulk of whisper.cpp's inference and decoding. **This is not an audit of the
  ~242k lines of vendored C/C++/GLSL.**
- **Provenance check [fact]:**
  - Every one of the 778 files under `whisper-rs-sys-0.15.0/whisper.cpp/` is **byte-identical** (`cmp`) to the same
    path in `ggml-org/whisper.cpp` tag `v1.8.3` (commit `2eeeba56`). The crate's submodule pointer at Codeberg
    commit `7558e1b7` is that same commit.
  - No file in the crate contains a NUL byte, so there are no binaries. (`file` misreports some `.hpp` files as
    "YAC archive"; they are text.)

### Unsafe in whisper-rs, by kind [fact]

| Kind | Count | Notes |
|---|---|---|
| `unsafe { }` blocks around FFI calls | 99 | Mostly one-line getters over `*mut whisper_context` / `whisper_state` |
| `unsafe fn` / `unsafe extern "C" fn` | 20 | 10 public raw-callback setters, `*_unchecked` constructors and getters, 5 trampolines |
| `unsafe impl Send/Sync` | 8 | `WhisperInnerContext`, `WhisperState`, `FullParams`, `WhisperVadContext` |
| Raw memory: `CStr::from_ptr`, `from_raw_parts`, `set_len`, `into_raw` | 26 | `into_raw` without any `from_raw` anywhere, so every boxed callback and CString leaks |

### Findings: whisper-rs (Rust)

| # | Finding | Where | Severity (library) | Earful reaches it? |
|---|---|---|---|---|
| R1 | **Type confusion in `set_abort_callback_safe`.** It stores `Box<Box<dyn FnMut>>` but installs `trampoline::<F>`, which reads it as `*mut F`. A safe call with any ordinary closure reads the fat pointer as closure state: heap over-read, and an arbitrary call through garbage. Known: Codeberg #277 / PR #278 (open since 2026-04-29) | `src/whisper_params.rs:628-646` | High (safe API, UB) | **No.** Earful passes `F = Box<dyn FnMut() -> bool>`, the one sound instantiation, and documents why (`transcribe/whisper.rs:449-471`) |
| R2 | whisper-rs: memory safety in a safe API; details withheld until reported upstream | whisper-rs | High | No |
| R3 | whisper-rs: `set_grammar` passes the rule array to C in the wrong shape (known: #243, open since 2025-09). A second memory-safety issue; details withheld until reported upstream | whisper-rs | High | No |
| R4 | whisper-rs: memory safety; details withheld until reported upstream | whisper-rs | Medium | No |
| R5 | whisper-rs: thread safety; details withheld until reported upstream | whisper-rs | Medium | No |
| R6 | **Leaks.** `set_language`, `set_initial_prompt`, `set_vad_model_path`, `WhisperVadContext::new` (`CString::into_raw`) and all three `*_safe` callbacks (`Box::into_raw`) are never freed. Known: #271, #280 | `whisper_params.rs:289-296, 812-816, 834-844, 465-470, 598-601, 639-646`; `whisper_vad.rs:149-152` | Low | Yes, bounded. `ParamsCache` builds parameters once per language/vocabulary change. Each inference leaks the abort box (~60-80 B, Earful's estimate); each VAD load leaks the path |
| R7 | whisper-rs: memory safety; details withheld until reported upstream | whisper-rs | Medium | Mitigated by Earful's own use and lint config |
| R8 | whisper-rs: memory safety; details withheld until reported upstream | whisper-rs | Low | Not in practice |
| R9 | whisper-rs: memory safety; details withheld until reported upstream | whisper-rs | Low | No |
| R10 | whisper-rs: memory safety (in practice an abort); details withheld until reported upstream | whisper-rs | Low | No |
| R11 | **`as c_int` length casts** in `full`, `pcm_to_mel`, `detect_speech`, `segments_from_samples` and `decode` truncate above 2³¹ samples | various | Low | No (≤ 28.9 M samples) |
| R12 | **Panics across FFI.** All trampolines are `extern "C"`; since Rust 1.81 a panic escaping one aborts the process (defined behaviour) | `whisper_params.rs` trampolines | Info | Earful's abort closure cannot panic (atomic loads only) |

I checked the existing exemption note in `supply-chain/config.toml` and it is accurate: `full()` refuses empty
input, the segment and token accessors are bounds-checked, the CString leaks and NUL panics are real, and the abort
callback is sound only for `Box<dyn FnMut() -> bool>`. It misses R2-R5 and R8-R10. None of them affects Earful's
current code, but they matter for review of any future change that touches these APIs.

### Findings: whisper-rs-sys `build.rs` [fact]

| # | Finding | Where | Severity | Earful |
|---|---|---|---|---|
| B1 | **What it does.** Copies the vendored tree into `OUT_DIR` (`fs_extra`), runs bindgen on `wrapper.h` (falling back to the bundled `src/bindings.rs` with only a `cargo:warning` on failure), and runs CMake (Release, static, no tests or examples). It links static `whisper`, `ggml`, `ggml-base`, `ggml-cpu` (and `ggml-vulkan`) plus `stdc++`. **No network by default.** KleidiAI (`GGML_CPU_KLEIDIAI`, MD5-pinned) and ZenDNN (`GGML_ZENDNN`, git clone) download only when switched on. With `vulkan`, CMake's `ExternalProject` builds the local `vulkan-shaders-gen` and runs `glslc` on the 174 vendored shaders: compiled from source, nothing fetched | `build.rs:103-353`; `ggml/src/ggml-vulkan/CMakeLists.txt:142-160`; `ggml-cpu/CMakeLists.txt:556-566` | Info | Matches the existing note |
| B2 | **Every `WHISPER_*`, `GGML_*` and `CMAKE_*` environment variable is forwarded as a CMake define** (reported upstream as #283) | `build.rs:279-287` | Low | Mitigated for releases by `buildProcessEnv` (`exactEnv`) |
| B3 | **Deletes `bindings/javascript/package.json` relative to the crate directory**, outside `OUT_DIR` | `build.rs:356` | Low | Harmless (the file is not in the crate) |
| B4 | **Bindgen fallback.** The bundled bindings lack the Vulkan functions, so with `vulkan` a fallback fails to compile, which is a safe failure. Bindgen layout asserts catch struct drift | `build.rs:160-173`; `src/bindings.rs` | Info | — |

### Findings: whisper.cpp v1.8.3 / ggml (C/C++), reached through the model and audio paths

| # | Finding | Where (v1.8.3) | Severity | Fixed upstream? | Earful reaches it? |
|---|---|---|---|---|---|
| C1 | **Stack-buffer overflow (write) on a malformed model.** `n_dims` from the file is unchecked and indexes `int32_t ne[4]`, with values chosen by the file | `src/whisper.cpp:1874-1886` (Whisper), `5002-5014` (VAD) | **High** | Yes: df1547b6 (2026-08-07), in 1.9.x | Only via a model file that changed after its hash check (see §5) |
| C2 | **Out-of-bounds read** of the global `type_traits[]` through an unchecked `ttype` (`ggml_type_size(ggml_type(ttype))`). This is CVE-2026-110810, the same bug class as ggml's CVE-2024-42477 | `whisper.cpp:1914`, `5042`; `ggml.c:1271-1273` | Medium | Yes: 60c0be6a, 1.9.5 | Same |
| C3 | **VAD loader trusts the file.** An unchecked encoder-layer count gives a heap out-of-bounds read (fixed in a44e0784). A further memory-safety issue in the VAD loader; details withheld until reported upstream | whisper.cpp | High | Partly; the rest open on master (2026-12-19) | Only via a model file that changed after its hash check (§5); the VAD file is re-hashed when its size or mtime changes |
| C4 | whisper.cpp model loaders: memory safety and crashes on malformed files; details withheld until reported upstream | whisper.cpp | Medium | Partly (n_vocab, b29763ed) | Same as C3 |
| C5 | **Heap OOB read in `log_mel_spectrogram` for audio shorter than 201 samples** (CVE-2026-17512). whisper-rs refuses only empty input | `whisper.cpp` (reflect pad) | Medium | Yes: 8631825d | **No** in release builds: the VAD span is ≥ 3,072 samples. `Vad::Off` is test-only |
| C6 | **The GGUF parser lacks the CVE-2026-27940 fix** (`mem_size` overflow, heap overflow, demonstrated as RCE upstream). The CVE-2025-53630 and CVE-2026-33298-class checks are present | `ggml/src/gguf.cpp:652-655` (no overflow check); `:550-556`, `:635` (checks present) | High in general | Yes in llama.cpp ≥ b8146 | **No.** whisper.cpp's `src/` never calls `gguf_*` (grep), and both Whisper and VAD use the legacy GGML format. The code is linked but dead. **It becomes live if Earful adds `llama-cpp-2`** (ADR 0014), which loads GGUF |
| C7 | whisper.cpp VAD: wrong result (wrong or missing text, no memory harm); details withheld until reported upstream | whisper.cpp | Low | Not checked | Yes in principle |
| C8 | **Abort-callback threading.** The callback is called only by ggml's thread 0, which with OpenMP off is the calling thread, and by whisper.cpp itself on the calling thread | `ggml-cpu.c:2947-2950`; `whisper.cpp:2455, 2977` | Info | — | Confirms Earful's comment |
| C9 | **Audio values.** NaN or Inf would only produce wrong text: they feed the FFT and matmuls, not indexing | — | Info | — | Impossible anyway (`i16` source) |

## 5. Risk assessment (for Earful)

**Reachability of the model-parser bugs (C1-C4).**

- **The network path is closed [fact].** Downloads come only from catalogue URLs pinned to a Hugging Face commit,
  TLS 1.3 through rustls, and the file is renamed into place only after its SHA-256 matches. A compromised Hugging
  Face, CDN or proxy cannot feed whisper.cpp a crafted file.
- **What remains is on disk.** Between install and load, the Whisper model is checked only by size.
  - **Same-user tampering.** Any process running as the person can rewrite it at the same size. [judgement] Such a
    process can already do anything Earful can, so the gain to it is small. It is a persistence and stealth
    vector, though: code would then run inside the process that hears every dictation.
  - **Disk or sync corruption** of the header: this turns design §18's "ends `error_model`" into a possible crash
    or memory corruption on v1.8.3.
  - **Other users** cannot write the file (0644) unless the folder's permissions are loosened.
- **[judgement] Audio is not a realistic memory-corruption vector.** It is bounded `i16`-derived floats with
  lengths Earful controls, and it is processed by arithmetic, not parsed. Someone in the room can make Earful
  produce *wrong text* (adversarial audio, prompt-injection words). That is a content risk for downstream sinks and
  cleanup, not a whisper-rs bug.

**Likelihood: low.** Reaching C1-C4 needs local write access as the user or disk corruption, and the Rust-side
unsound APIs are not called.

**Impact: high when triggered.** C1 and C3 can corrupt memory with values chosen by the file, in a process that:

- holds live transcripts and audio;
- can reach the keyring (API keys, the history key) and the network;
- pastes text into terminals.

The typical, non-malicious outcome is a crash of the service (DoS) or wrong text.

**Overall: Medium.** Earful's direct exposure is low, because pinned hashes and careful API use break the obvious
chains. But the dependency is in the worst position for a weakness: native code with no fuzzing parses files on
every model load, inside the most privileged process, through a single-maintainer binding that is 11 months behind
upstream loader fixes. Upstream also has no private disclosure channel. The rating is driven by that combination
and by how slowly fixes will reach us, not by a bug Earful reaches today.

## 6. Recommendation

**Accept with conditions** (tier 3 for the two Rust crates: our audit of the Rust code, `build.rs`, and the match of
the bundled sources to v1.8.3. Upstream whisper.cpp/ggml is tier 2 only, our supplier assessment: it fails tier 1,
since there is no fuzzing of this loader and no security process).

Conditions:

1. Hash-check the selected Whisper model (SHA-256 against the catalogue) before handing it to whisper.cpp, once per
   file identity. This is remediation 1 below.
2. Extend `clippy.toml`'s `disallowed-methods` to the unsound APIs (R1-R4, R9, R10 and the `*_unchecked`
   functions). Allow `set_abort_callback_safe` only inside one Earful wrapper that fixes `F` to
   `Box<dyn FnMut() -> bool>`.
3. Load only catalogue models. No user-supplied or "custom model" path until conditions 1 and 4 hold and inference
   is isolated (remediation 6).
4. Give the exemption or audit an end date: by 2027-03-31, or before 0.2.0, Earful runs on whisper.cpp ≥ 1.9.5 (C1,
   C2 and C5 fixed), through a patched `whisper-rs-sys` or our own bindings.
5. A person reviews this audit before a release ships it (ADR 0020: critical crate with native code).

**cargo-vet criteria if approved:**

- `whisper-rs-sys 0.15.0`: `safe-to-deploy`. Its `build.rs` is benign and its sources are identical to v1.8.3. The
  C++ is trusted at tier 2, with C1-C4 recorded as relying on the hash check.
- `whisper-rs 0.16.0`: `safe-to-deploy` only with notes naming R1-R5 and R9-R10 as unsound APIs that Earful does not
  use and bans by lint. [judgement] Read strictly, a crate whose safe API has use-after-free and type confusion
  deserves only `safe-to-run`. If the owner prefers that reading, keep an exemption with an end date instead of a
  `safe-to-deploy` audit.

## 7. Remediation

| # | Action | Effort | Reduces | Priority |
|---|---|---|---|---|
| 1 | **Verify the Whisper model's SHA-256 before load,** cached by `FileId` (device, inode, ctime, mtime), as `vad_verified` already does for VAD. Do it in `session::installed_model` / `Models::selected_path`, or in `Worker::ensure`. Cost: one hash per install or boot, about 1-3 s for `medium` [judgement, not measured]; it can run while the model preloads. Optional stronger form: read the file into memory, hash it, then `new_from_buffer_with_params`, which closes the same-user TOCTOU window at the cost of a transient memory peak | S | Makes C1-C4 unreachable except through a race by a same-user attacker; turns disk corruption into a clean `error_model` | **P1** |
| 2 | **Lint-ban the unsound APIs**: `clippy.toml` (`disallowed-methods`) bans the whisper-rs functions in R2-R5, R9 and R10 and the raw `unsafe` setters; the list is in the owner's private copy until they are reported. Wrap `set_abort_callback_safe` in one function | S | Stops future changes from reaching R1-R4, R9, R10 | **P1** |
| 3 | **Add an explicit minimum audio length** (for example pad to ≥ 1 s or refuse < 1,600 samples) in `Worker::transcribe` before `full` and before `detect_speech`, whatever the VAD mode | S | C5 on any path (test mode, a future `Vad::Off`) | P2 |
| 4 | **Upgrade to whisper.cpp ≥ 1.9.6** without waiting for the maintainer: a `[patch.crates-io]` of `whisper-rs-sys` (a fork in our org with the submodule bumped; see Codeberg PR #284 for the bindings diff), vendored and re-verified byte-for-byte against the tag as done here | M | C1, C2, C5 and part of C4; 11 months of other upstream fixes | **P1** (dated condition) |
| 5 | **Upstream contributions (drafts, not filed).** (a) Codeberg: review and merge PR #278 (R1). Report R2-R10 to the maintainer with fixes; whisper-rs publishes no security contact, so the owner decides how and when (details are kept out of this repo until then). R6: `Drop` for `FullParams` with `Arc`-owned CStrings and callbacks. (b) whisper.cpp: a PR fixing C3, C4 and C7 in both loaders. Upstream has no private channel and asks for public PRs, so the owner decides when to send it. (c) whisper.cpp: propose a libFuzzer harness for `whisper_init_from_buffer_with_params_no_state` and `whisper_vad_init_with_params`, and adding it to OSS-Fuzz next to `llamacpp` | M (a, b), M (c) | The root causes, for every user; a fuzzer finds the next C1 before an attacker | P2 |
| 6 | **Process isolation for inference.** Run the Whisper/VAD worker as a child process (Earful already spawns one for the Vulkan probe) that gets audio over a pipe and returns text. Inside it: Landlock with read-only access to the models folder and GPU device nodes and no other files, no network (seccomp denying `socket`/`connect`, or `unshare(CLONE_NEWNET)` where allowed), no keyring or D-Bus access, `PR_SET_NO_NEW_PRIVS`. A crash then costs one dictation instead of the service | L | Turns any remaining whisper.cpp/ggml/Vulkan-driver memory bug into a contained crash; protects keys, history and sinks | P2 (P1 before supporting non-catalogue models or llama.cpp) |
| 7 | **Build hardening check.** Confirm with `checksec` or `readelf` that the release binary built by zig has stack protector, `_FORTIFY_SOURCE`, full RELRO and PIE for the C/C++ parts, and pass `-fstack-protector-strong -D_FORTIFY_SOURCE=2` through `CMAKE_C_FLAGS`/`CMAKE_CXX_FLAGS` in `buildEnv` if they are missing. [Not verified here: no build was run] | S | Exploitability of C1/C3-class bugs | P2 |
| 8 | **Before adding `llama-cpp-2`:** treat GGUF as a separate, more exposed parser with a long CVE history (C6). Require a llama.cpp/ggml version ≥ b8146, hash-pinned models, and remediation 6 | — | C6 class | Re-audit trigger |
| 9 | **Monitoring.** Watch the GitHub releases of `ggml-org/whisper.cpp` and llama.cpp GHSAs (they cover `ggml/**`), and NVD/VulDB for "whisper.cpp", since that is where its CVEs appear. Also the Codeberg issues for whisper-rs, and RustSec (`deps-check` already). Re-audit on any whisper-rs or -sys bump, any change of crates.io owner, any change in which whisper-rs APIs Earful calls (grep the clippy ban list), any new model source, and any ggml advisory touching `ggml.c`, `ggml-cpu` or `ggml-vulkan` | S | Detection time | P2 |

### Alternatives

[judgement unless marked; speed figures are not measured here]

| Option | Safety | Speed (CPU / Vulkan) | Maintenance | Fit |
|---|---|---|---|---|
| **Keep whisper-rs, patch -sys to the current whisper.cpp** (rem. 4) | Same C++ as upstream, current; Rust footguns remain but are lint-banned | Best available CPU / yes | Small (bump the submodule, regenerate bindings, re-verify vendoring per release) | Best short-term fit |
| **Own thin bindings** (an `earful-whisper` crate, the one place `unsafe` is allowed under ADR 0005): about 25 C functions Earful uses (init from file or buffer, init/free state, `full_default_params`, `full_with_state`, segment/token getters, `token_eot`, `is_multilingual`, `lang_id`/`lang_str`, VAD init/detect/probs/free, log setters, system info, `ggml_backend_vk_*`), bindgen output checked in, whisper.cpp vendored from a verified tag | No unsound safe APIs; owned CStrings and callbacks freed; about 300-500 lines and about 30 unsafe calls we audit ourselves | Same as above | Medium, ongoing: we track whisper.cpp ourselves (we effectively do already, since whisper-rs lags) | Good medium-term fit; removes the bus-factor-1 dependency entirely |
| **Other whisper.cpp bindings** (`whisper-cpp-plus` 0.1.5: 5.9k downloads [fact]) | Unknown, unaudited | Same C++ | Even lower adoption than whisper-rs | Poor |
| **candle-transformers whisper** (Hugging Face; 0.11.1, 2026-10-31, 6.4M downloads [fact]; about 1.2k lines of whisper model code [fact]) | Pure-Rust model code; safetensors (a small, Rust-parsed format) or quantized GGUF parsed in Rust; some `unsafe` in kernels and `gemm`. Removes the C++ loader class (C1-C4) entirely | CPU: likely slower than whisper.cpp's quantized kernels. **No Vulkan backend** (CUDA, Metal only), which breaks ADR 0017's single Vulkan download | Low (HF org) but needs our own decode loop, timestamps, VAD (Silero via another runtime) and an energy/no-speech logic port | Strong on safety, weak on GPU and effort (L) |
| **sherpa-onnx** (k2-fsa official crate 2.0.4, 2026-12-09, 750k recent downloads [fact]) / **sherpa-rs** / **ort** | ONNX Runtime is a large C++ runtime with its own protobuf model parser (another untrusted-model parser). [fact] `sherpa-onnx-sys`'s build.rs **downloads prebuilt static libraries from GitHub releases at build time with no checksum check** unless `SHERPA_ONNX_LIB_DIR` is set; `ort` likewise downloads prebuilt binaries by default. Both conflict with ADR 0005's build-from-source and vet rules | Good CPU; **no Vulkan EP** in ONNX Runtime (CUDA, ROCm, OpenVINO, WebGPU instead) | Medium; well-funded upstreams (Microsoft ORT, k2-fsa active) | Interesting for other models (Parakeet, Moonshine, SenseVoice, bundled Silero VAD), but a worse supply-chain story and no Vulkan. Not recommended now |
| **burn + wgpu** (Vulkan through wgpu, pure Rust) | Strong memory safety on the Rust side; wgpu and the drivers remain | Unknown; community whisper ports are immature | High (we would own the model port) | Research only |

**[judgement]** The best path is remediations 1-2 now, remediation 4 within the condition deadline, and own thin
bindings (with remediation 6) as the medium-term target. None of the alternatives keeps both Vulkan and a
build-from-source supply chain while removing the C++ loader.

## 8. Sources

- Crates (downloaded from crates.io and read, not built): `whisper-rs/0.16.0`, `whisper-rs-sys/0.15.0`;
  `sherpa-onnx-sys/2.0.4` (build.rs only); `candle-transformers/0.11.1` (whisper module listing).
- whisper-rs: https://codeberg.org/tazz4843/whisper-rs (commit `7558e1b72f54f2f22a53589afb77e65681834c36`); issues
  #243, #271, #277, #280, #283; PRs #278, #284; archived https://github.com/tazz4843/whisper-rs
- crates.io API: `/api/v1/crates/whisper-rs`, `/owners`, `/versions`, `/reverse_dependencies`
- whisper.cpp tag v1.8.3: https://github.com/ggml-org/whisper.cpp/tree/v1.8.3 (commit `2eeeba56`); master
  `src/whisper.cpp` (fetched 2026-12-19)
- Upstream fixes: commits df1547b6 (n_dims), 8631825d (short audio), 60c0be6a (ttype), a44e0784 (VAD layers),
  b29763ed (n_vocab) in ggml-org/whisper.cpp
- CVEs (NVD keyword "whisper.cpp"): CVE-2025-14569, CVE-2026-10298, CVE-2026-17512, CVE-2026-17513,
  CVE-2026-110810, CVE-2026-150756
- ggml/llama.cpp advisories: https://github.com/ggml-org/llama.cpp/security/advisories (GHSA-3p4r-fq3f-q74v /
  CVE-2026-27940, GHSA-96jg-mvhq-q7q7 / CVE-2026-33298, GHSA-vgg9-87g3-85w8 / CVE-2025-53630, GHSA-mqp6-7pv6-fqjf /
  CVE-2024-42477, GHSA-p5mv-gjc5-mwqv / CVE-2024-32878, GHSA-49q7-2jmh-92fp / CVE-2024-41130, and others)
- llama.cpp SECURITY.md: https://github.com/ggml-org/llama.cpp/blob/master/SECURITY.md
- whisper.cpp private vulnerability reporting: GitHub API
  `repos/ggml-org/whisper.cpp/private-vulnerability-reporting` → `enabled: false`
- OSS-Fuzz: https://github.com/google/oss-fuzz/tree/master/projects/llamacpp (no whisper.cpp project)
- OpenSSF Scorecard API: `api.securityscorecards.dev/projects/github.com/ggml-org/whisper.cpp` → 404
- RustSec: https://github.com/rustsec/advisory-db/tree/main/crates (no whisper/ggml entries)
- Earful: `dafrick/herdr-voice` main, cloned with `--depth 1`; ADR 0005, 0014, 0017, 0020 (PR #31);
  `modules/earful/supply-chain/config.toml`; `openspec/changes/add-voice-dictation/design.md` §5, §6, §18

## Decision

- **Status:** Pending: the owner's review.
- **By:** —
- **Date:** —
- **Conditions:** —
- **Comments:** —

### Records decided on their own

The owner decided these records on their own, as recommended in the exemption review of 2026-12-19; their notes in
`audits.toml` and `config.toml` hold the audit and its conditions. The report above stays pending:

- `audits.whisper-rs-sys` 0.15.0: **approved** by @dafrick on 2026-12-19.
- Exemption `whisper-rs` 0.16.0: approval pending (@dafrick); ends 2027-03-31.
