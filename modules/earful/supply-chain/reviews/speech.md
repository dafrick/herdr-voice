# Review: speech (transcribe-cpp, transcribe-cpp-sys, transcribe-cpp-types; whisper-rs, whisper-rs-sys)

- **Covers:** whisper-rs 0.16.0, whisper-rs-sys 0.15.0, and whisper.cpp v1.8.3 / ggml 0.9.5 bundled in it, which
  Earful runs until the switch to transcribe-cpp (ADR 0022); and transcribe-cpp, transcribe-cpp-sys and
  transcribe-cpp-types 0.6.0, which replace them ([below](#transcribe-cpp-060)).
- **Records:** `audits.toml`: `whisper-rs-sys` 0.15.0 (approved); `transcribe-cpp`, `transcribe-cpp-sys` and
  `transcribe-cpp-types` 0.6.0 (approved). `config.toml`: exemption `whisper-rs`
  (approval pending; a bridge for development builds until the switch merges, never in a release).
- **Report:** two AI agents' deep audits, both dated 2026-12-19: whisper-rs first, then transcribe-cpp. They are
  not a person's attestation; the decision after each says what the owner decided.
- **Re-review by:** 2027-06-19 (governance included, even if no version changes), and on any trigger in the [procedure](../README.md#when-to-come-back).
  Process isolation ships by then, or before Earful loads any GGUF or user-supplied model, whichever comes first (#99).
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
- Exemption `whisper-rs` 0.16.0: approval pending (@dafrick); ends 2027-03-31. Since 2026-12-20 a bridge: development
  builds only until the switch to transcribe-cpp merges, never in a release (release gate, ADR 0022).

## transcribe-cpp 0.6.0

- **Covers:** transcribe-cpp, transcribe-cpp-sys and transcribe-cpp-types 0.6.0: transcribe.cpp at tag `v0.6.0`
  (`fcdf11ce`), its vendored ggml `2ca32666` plus six patches, miniz and Silero VAD.
- **Records:** `audits.toml`: the three audits, `safe-to-deploy`, AI-agent audits the owner approved on 2026-12-20.
- **Report:** an AI agent's deep audit, dated 2026-12-19, measured against the whisper-rs report above (its C, R
  and B labels). It is not a person's attestation; the decision at the end says what the owner decided.
- **Re-audit:** on every version, a change of crates.io owner, a new `ggml/UPSTREAM` commit, and any model family
  Earful starts to load (switch-to-transcribe-cpp design 2). A release that returns token probabilities for
  Whisper also brings back the confidence half of Earful's per-segment rule (switch-to-transcribe-cpp design 7):
  check them in that re-audit.
- **Withheld:** W1, a GGUF hparam validation gap found in our audit; upstream report pending; and the details of L6–L8, three low-severity `.bin` loader
  findings not yet reported upstream.

Snapshot date for every figure: 2026-12-19. **[fact]** marks something I checked; **[judgement]** marks my assessment.

### 1. Summary

**Rating: Medium, the same as the baseline, with a better code profile and a weaker governance profile.
Recommendation: viable with conditions.**

- **The code is much safer than the baseline.** transcribe.cpp's legacy `.bin` loader, Silero loader and C API
  close the baseline's loader bug classes C1–C5. They bound-check every length and dimension, and they catch C++
  exceptions at the C boundary. The vendored ggml is a year newer and includes every published GGUF CVE fix. The
  Rust wrapper is sound in everything I read, so none of R1–R10 recurs.
- **It has one new finding of its own (W1):** a GGUF hparam validation gap found in our audit; upstream report pending. Earful loads no GGUF model.
- **Governance is weaker than whisper.cpp's.** One person has made 579 of 602 commits, to about 131k lines of
  C++ written in 8 months. There is no security policy, private vulnerability reporting is off, nothing is fuzzed,
  and crates.io releases use a long-lived token.
- **The conditions:**
  - hash-check every model before load;
  - load only catalogue models: the `.bin` Whisper and Silero files Earful pins today, and no GGUF model while W1
    (a GGUF hparam validation gap found in our audit; upstream report pending) is open;
  - switch the whole binary at once, because the two ggml copies cannot coexist;
  - pass the build settings through `TRANSCRIBE_CMAKE_ARGS`;
  - start the service with `TRANSCRIBE_*` variables cleared;
  - a dated plan for process isolation.

### 2. How Earful would use it

**[fact]** Today's usage comes from `modules/earful/crates/earful/src/transcribe/{mod,whisper,vad,silence}.rs`,
`src/models/{catalogue,mod}.rs`, `nix/earful.nix`, `scripts/release.ts` and ADR 0005/0014/0017. I mapped each
call onto transcribe-cpp 0.6.0's API.

| Earful needs (today, whisper-rs) | transcribe-cpp 0.6.0 equivalent | Gap |
|---|---|---|
| Load `ggml-<size>.bin` from `ggerganov/whisper.cpp` (8 catalogue entries) | `Model::load_with`: the legacy `.bin` is detected by magic and parsed by its own loader (`src/transcribe-bin-loader.cpp`) | None. The same files and the same SHA-256 pins work |
| Silero `ggml-silero-v6.2.0.bin` (pinned SHA-256) | `Model::load` → `VadSession` (`run`, `stream_feed`, probabilities in `VadResult.probs`) | None. v5.1.2 and v6.2.0 `.bin` are both accepted |
| `full()` with language, prompt, `no_context`, suppress, thresholds | `Session::run` with `RunOptions{language, vocabulary, prompt, family: Whisper(WhisperRunOptions{initial_prompt, no_speech_thold, logprob_thold, temperature…})}` | `suppress_blank`/`suppress_nst` are not separate knobs (suppression is always on, from the model's lists) |
| Per-segment text, token probabilities (for `avg_logprob`) | `Transcript.segments`, `Transcript.tokens[].p` | None |
| Per-segment `no_speech_probability` | Only in C: `transcribe_get_whisper_chunk_trace` (one entry per 30 s window, with `no_speech_prob` and `avg_logprob`). **The safe crate does not wrap it** | Needs one `unsafe` sys call in Earful, an upstream wrapper, or relying on the library's own no-speech gate |
| Abort callback with cancel token | `Session::set_cancel_token(&CancelToken)` (an atomic, sound) | Granularity is coarser: polled between decode steps, not inside a ggml graph (§4.4) |
| `install_logging_hooks` | `transcribe_cpp::init_logging()` → `log` crate | Callback may run on ggml worker threads (documented) |
| Vulkan (`whisper-rs/vulkan`) | feature `vulkan` → `TRANSCRIBE_VULKAN=ON` | Default feature is `metal`: use `default-features = false` |
| Build switches via `GGML_*` env (`release.ts:95`, `nix/earful.nix:37-99`) | **Not forwarded.** `build.rs` reads only `TRANSCRIBE_DIR`, `TRANSCRIBE_CMAKE_ARGS` and `CMAKE_ARGS` | Build plumbing must change (§4.5) |

**Input that would reach the C++:** the same as today. Model files come from disk, after a pinned download. Audio
from the microphone is bounded to at most 28.9 M samples (`Session::run` rejects anything over `i32::MAX`). The
language and vocabulary strings come from local config. No network input reaches the library. Two things are
new:

- **The file decides which code runs.** A GGUF's `general.architecture` picks one of about 25 family loaders
  (`transcribe.cpp:1166-1188`). whisper.cpp had a single parser.
- **Environment variables are read at run time** by the library (§4.3, L11).

### 3. Governance

#### Signals

| Signal [fact unless marked] | transcribe-cpp / -sys / -types | Baseline: whisper-rs / whisper.cpp |
|---|---|---|
| crates.io owners | One: `cjpais` (CJ Pais), for all three crates | One: `tazz4843`. whisper.cpp: ggml-org |
| Who commits | 579 of 602 commits by CJ Pais. 69 of the 75 commits since 2026-09-01 are his. The repo carries `CLAUDE.md`/`AGENTS.md`, and 16 commits have a Claude co-author trailer | whisper-rs 41/50 by one person. whisper.cpp broad (ggerganov 286, danbev 105, …) |
| Bus factor [judgement] | **1**, for both the binding and the C++ engine | Binding 1, engine many |
| Org backing | GitHub org `handy-computer` (created 2026-01). It has one Hugging Face member (cjpais). It is behind *Handy* (`cjpais/Handy`, 43k stars), which runs every model through transcribe-cpp 0.6.0 | whisper-rs none. ggml.ai behind ggml |
| Repo | 2,318 stars, 211 forks, MIT. Created 2026-04-07. Last push 2026-12-07 | whisper-rs on Codeberg, 69 stars |
| Release cadence | 30 versions from 0.0.0 (2026-06-09) to 0.6.0 (2026-12-07). Pre-1.0: the ABI may break every minor version, and a load-time version gate enforces lockstep | whisper-rs: nothing for 9 months |
| Release practice | Annotated tag `v0.6.0` → `fcdf11ce` (a GitHub-verified commit). Published from CI (`publish.yml` `rust-release`, tag-only, `environment: crates-io` with an approval gate) using **`CARGO_REGISTRY_TOKEN`, not trusted publishing**, although the same workflow uses OIDC trusted publishing for PyPI. Actions are pinned to tags, not SHAs. I confirmed the published `src/`, `include/`, `cmake/`, `ggml/`, `bindings/rust/**` and both build.rs files are byte-identical to the tag tarball | No tags, no CI; bytes matched a commit |
| CI | Extensive: Linux/macOS/Windows native, Rust (static, shared, dynamic backends), Vulkan builds, Linux aarch64 wheels on native ARM runners. **`cpp-tests-sanitized`: ASan + UBSan** over the white-box suite (`native-ci.yml:140-174`), which includes `whisper_bin_parser_unit.cpp` truncation tests | whisper-rs none. whisper.cpp has ASan/TSan/UBSan |
| Fuzzing | **None**: no harness, no OSS-Fuzz project | None for whisper.cpp's loader. OSS-Fuzz `llamacpp` covers GGUF |
| Security policy | **No SECURITY.md.** Private vulnerability reporting **disabled** (`{"enabled":false}`). 0 GHSAs. The community profile lists no security file | whisper.cpp the same (disabled). llama.cpp: "public PRs, emails ignored" |
| Advisory history | No RustSec entries for any of the three crates. No CVEs for transcribe.cpp | Six whisper.cpp CVEs |
| Responsiveness | 83 issues: 45 open, 38 closed. External issues were closed in a median of **8.3 days**. 22 open external issues have no comment. Median open-issue age 63 days. 58 external PRs, 11 merged. Crash reports (#108, #163, #180) were closed in 10–45 days | whisper-rs: safety PR #278 open 8 months |
| Adoption | 262,595 downloads (223,486 in the last 90 days). 5 reverse dependencies (incl. `whisrs`, `handy-transcribe`). Handy and voxtype ship it | 2.76 M downloads, 110 reverse dependencies |
| Scorecard | `api.securityscorecards.dev` returns nothing for `handy-computer/transcribe.cpp` | 404 |
| Licences | transcribe.cpp MIT. Vendored: ggml MIT, miniz 3.1.1 MIT (used only to *compress* output for the compression-ratio metric), Silero VAD MIT (`THIRD-PARTY-LICENSES.md`). Models: per upstream (Parakeet v2 CC-BY-4.0, Whisper MIT) | MIT throughout |
| Upstream ggml | `ggml-org/ggml` `2ca32666` (2026-11-25, "bump version to 1.1.0"), plus 6 patches | ggml 0.9.5 (inside whisper.cpp v1.8.3, 2026-01) |

#### Notes

- **[judgement] It is very active, but one person owns all of it.** It is much more responsive than whisper-rs:
  there are releases every 1–2 weeks, crash issues get fixed, and CI is serious, including sanitizers. But one
  maintainer, assisted by AI, has written and now owns a new 131k-line C++ inference engine (25 model families)
  in 8 months. That is a lot of code that no second person reviews, that is not fuzzed, and that has no private
  channel for reports.
- **[judgement] Handy depends on it.** It is the maintainer's flagship app, so the project is unlikely to be
  abandoned soon. It also means priorities follow Handy's needs (macOS, Windows, new model families), not hardening.

### 4. Code review

#### 4.1 Scope and depth

- **Read in full [fact]:**
  - all of `transcribe-cpp` 0.6.0 `src/` (17 files, 3,848 lines) and its `build.rs`;
  - `transcribe-cpp-sys` `build.rs` (600 lines) and `src/lib.rs`;
  - `src/transcribe-bin-loader.{h,cpp}`, `src/arch/whisper/bin_load.{h,cpp}` (the legacy Whisper `.bin` path) and
    the Silero `.bin` loader (`arch/silero_vad/model.cpp:233-450`);
  - `src/transcribe-api-guard.h`, the load dispatch (`transcribe.cpp:1051-1200`) and `transcribe-loader.cpp`
    (GGUF open);
  - the six ggml patches.
- **Read, targeted [fact]:**
  - the tokenizer's id bounds, the result getters (`transcribe-asr.cpp:1700-2045`), stream text, and the mel
    short-audio guard;
  - vendored `gguf.cpp` overflow checks, `ggml_new_tensor_impl` and `ggml_row_size`;
  - debug/env handling (`transcribe-debug.cpp`), mmap (`transcribe-mmap.cpp`, `transcribe-load-common.cpp:560-610`);
  - hparams validation and parts of the decode code in two GGUF families (a sample), and the CMake files
    (network fetches and options).
- **Generated bindings (`transcribe_sys.rs`, 2,241 lines): sampled.** Enums are `#[repr(transparent)]` newtypes,
  not Rust enums, so unknown C values are defined behaviour, and bindgen layout asserts are present.
- **`transcribe-cpp-types`: grep only.** It has no `unsafe`.
- **Not read:**
  - the other ~23 family loaders and graphs, and most of the two families sampled;
  - ggml CPU kernels (~99k lines), Vulkan (~55k lines plus shaders) and the scheduler.
  - **This is not an audit of ~131k lines of transcribe.cpp C++ plus ~523k lines of vendored ggml.**
- **Provenance [fact]:**
  - `.cargo_vcs_info.json` names `fcdf11ce` for all three crates, and tag `v0.6.0` points there.
  - Every file in the sys crate tarball (1,994 files) is text; none is binary.

#### 4.2 Unsafe in the Rust wrapper, and the R1–R12 comparison

**[fact]** Counted over `src/`: 246 `unsafe { }` blocks (almost all one-line FFI calls or `mem::zeroed` for
C POD structs: 56 of those), 9 `unsafe impl Send/Sync`, 0 `unsafe fn`, and 8 raw-memory reads
(`slice::from_raw_parts`, `CStr::from_ptr`). There is no `into_raw`, `set_len`, `transmute` or `forget`. An earlier estimate of
"about 160 unsafe lines" undercounts the blocks, but the kinds are the same: thin FFI calls.

| Baseline finding (whisper-rs) | transcribe-cpp 0.6.0 | Verdict |
|---|---|---|
| R1 abort-callback type confusion | `CancelToken` stores `Arc<AtomicBool>`; the trampoline casts `userdata` back to exactly `*const AtomicBool`. The `Arc` is retained in the session (`cancel` field) and replaced only after the new callback is installed (`session.rs:84-92`). No generic `F` | **Closed by design** |
| R2 `tokenize` negative-length | `Model::tokenize` grows the buffer on `n < 0` and treats `INT_MIN` as not-implemented; it uses `truncate`, never `set_len` (`model.rs:412-437`) | **Closed.** Minor: a C bug that returned `-k` with `k ≤ len` would loop forever (L1) |
| R3 grammar cast and Clone UAF | No grammar API. `RunOptions` is plain data; C strings live in a `PromptingKeepalive` bundle for the duration of the call (`session.rs:364-434`) | **Closed** |
| R4 DTW `aheads` UAF | No borrowed pointers stored by C beyond a call; the library copies strings (`whisper.h:80`) | **Closed** |
| R5 `Send + Sync` on params | `Session`/`VadSession`/… are `Send` but **not** `Sync`; mutation needs `&mut`. `ModelInner` is `Send + Sync`, backed by the C contract "model functions are thread-safe" (`transcribe.h:6-30`). A per-model `Mutex` serializes every compute call, enforcing the documented 0.x "one compute per model" limit | **Sound** as far as the C contract holds |
| R6 leaks | No leaks: every handle has `Drop`, strings are owned by Rust for the call | **Closed** |
| R7 `&'static str` into a rebuilt `std::string` | All C strings are copied at the boundary (`result.rs:18-40`); `print_system_info` is absent | **Closed** |
| R8 NULL check without return | `forward_log` returns on NULL (`logging.rs:26-28`); `owned_str` maps NULL to `""` | **Closed** |
| R9 `from_raw_parts` on NULL | Every `from_raw_parts` checks `ptr.is_null() || n <= 0` first (`vad.rs:61-65`, `turn.rs:55-61`, `model.rs:332-350`) | **Closed** |
| R10 C++ exception across `extern "C"` | Every allocating C entry point is wrapped in `api_guard_*` (`try`/`catch (...)` → status) (§4.4) | **Closed** |
| R11 `as c_int` truncation | `clamp_len` uses `i32::try_from` and errors (`session.rs:437-439`) | **Closed** |
| R12 panics across FFI | Abort trampoline: one atomic load. Log trampoline: wrapped in `catch_unwind` (`logging.rs:17-23`) | **Closed** |

**New Rust-side observations [fact]:**

| # | Finding | Where | Severity | Earful reaches it? |
|---|---|---|---|---|
| L1 | `tokenize` retry loop has no iteration bound (relies on C returning a strictly larger size) | `model.rs:416-436` | Info | No (not needed) |
| L2 | `mem::forget(stream)` leaves the model's compute lease set: every later run on that model returns `Error::Busy`. Safe, no UB | `session.rs:481-503` | Info | No |
| L3 | `debug_assert!(!out.is_null())` only. Release builds trust the C postcondition "OK ⇒ non-NULL" (the C side enforces it for failures, `transcribe.cpp:1313-1322`). The C getters all NULL-check | `model.rs:164`, `session.rs:70`, `vad.rs:94` | Info | Yes, harmless |
| L4 | Private safe fn `copy_probs(p: *const f32, n)` does `from_raw_parts`; sound at its call sites but not marked `unsafe` | `turn.rs:55-61` | Info | No |
| L5 | `default = ["metal"]` on both crates. On Linux it is a no-op (build.rs forwards Metal only on Apple), but `default-features = false` is the documented safe posture | `Cargo.toml` | Info | Set `default-features = false` |

#### 4.3 The model loaders, compared with C1–C6

| Baseline class (whisper.cpp 1.8.3) | transcribe.cpp | Where | Verdict [fact] |
|---|---|---|---|
| **C1** `n_dims` unchecked → stack write | `n_dims` must be 1–4; the dims are positive `int32`. The Silero loader accepts only exact ranks/shapes from a fixed table | `transcribe-bin-loader.cpp:300-336`; `silero_vad/model.cpp:347-370` | **Closed** |
| **C2** unchecked `ttype` → OOB `type_traits` | Allowlist of 14 ggml types (Whisper); `type ∈ {0,1}` (Silero) | `bin-loader.cpp:34-54, 308-311` | **Closed** |
| **C3** VAD loader trusts the file (`str_len`, layer count) | The Silero `.bin` loader checks the magic and tag, version ∈ {5.1.2, 6.2.0}, a fixed 19-value geometry, name_len 1–128, the name in a fixed table, no duplicates, exact shapes, and all payloads within the remaining bytes. Sizes are computed from trusted dims only | `silero_vad/model.cpp:306-412` | **Closed.** The best-hardened loader in either stack |
| **C4** tensor-name length, `n_mel*n_fft` overflow, hparams only `assert`ed, exceptions out of init | Lengths and hparams are checked against fixed ranges; every tensor shape is re-validated against the hparams (`find_tensor`); stray and duplicate tensors are rejected; the payload is bounded by the file size; every C entry point is exception-guarded | `.bin` loader | **Mostly closed.** Residuals L6–L8 below |
| **C5** short-audio OOB in mel | Reflect pad refuses input shorter than `pad + 1` | `transcribe-mel.cpp:411-416` | **Closed** |
| **C6** GGUF parser lacks the CVE-2026-27940 fix | Vendored `gguf.cpp` has the `mem_size` overflow checks (`:816-842`), the CVE-2026-33298 check (`:736`), the n_tensors/n_kv bounds (`:508-521`). No published ggml/llama.cpp GGUF advisory postdates the vendored commit (latest: GHSA-96jg-mvhq-q7q7, 2026-03-18) | `ggml/src/gguf.cpp` | **Closed for known CVEs.** But GGUF is now **live** (Parakeet, and Whisper GGUFs), not dead code |
| **C7** VAD returns success after a failed compute | `vad_score` propagates `encode_block` status | `silero_vad/model.cpp:221-223` | Closed (as read) |
| **C8** abort-callback threading | The callback runs on the run thread (`transcribe.h:1897`) | — | Same as today |

**New C/C++ findings [fact unless marked]:**

| # | Finding | Where | Severity (library) | Earful reaches it? |
|---|---|---|---|---|
| W1 | a GGUF hparam validation gap found in our audit; upstream report pending | withheld | withheld | No: Earful loads no GGUF model |
| L6 | transcribe.cpp `.bin` loader: an integer overflow before validation; in practice a clean rejection or an `abort()`. Details withheld until reported upstream | `.bin` loader | Low (crash) | Only via a tampered `.bin` |
| L7 | transcribe.cpp `.bin` loader: a shape check on quantized tensors that is too weak; only clean errors or wrong text found, not proven for every backend. Details withheld until reported upstream | `.bin` loader | Low, not fully analysed | Only via a tampered quantized `.bin`. Earful's catalogue is F16 |
| L8 | transcribe.cpp `.bin` loader: an hparam without an upper bound; in practice a clean rejection. Details withheld until reported upstream | `.bin` loader | Low | Same |
| L9 | **ggml `GGML_ASSERT`s remain reachable from malformed models**, for example the tensor element-count overflow and `get_rows` index bounds (`ggml-cpu/ops.cpp:5424`). They call `abort()`: the api_guard cannot catch them, and neither can Earful's `catch_unwind`. Result: the whole service dies, not just one dictation | ggml | Low (DoS) | Only via a tampered model. Same class as the baseline |
| L10 | **Tensor data is `mmap`ed `MAP_SHARED` by default** for GGUF (`transcribe-mmap.cpp:4`; `.bin` is always copied). Rewriting the file in place after Earful's hash check changes the weights that inference sees (wrong text), and truncation gives `SIGBUS` | `transcribe-mmap.cpp`; `ModelOptions::no_mmap` | Low | GGUF only. Use `no_mmap: true` |
| L11 | **Run-time environment changes behaviour in release builds**: `TRANSCRIBE_DUMP_DIR` (not behind the validation-hooks guard) makes the Whisper, Parakeet and Silero paths **write intermediate tensors** (mel features, logits, LSTM state) to that directory. `TRANSCRIBE_BACKENDS` narrows backends. `TRANSCRIBE_NO_MMAP` and about 40 tuning variables apply too. ggml's own `GGML_VK_*` variables are the same as in the baseline | `transcribe-debug.cpp:114-130`; `grep getenv src/` | Low (same-user, but it is an audio-derived data leak to disk) | Yes, if the variable is set in Earful's environment |
| L12 | The arch is chosen by file content: a GGUF can name any of ~25 families, and each has its own hand-written hparams and tensor loader. I sampled two families. Both validate shapes through `find_tensor` | `transcribe.cpp:1166-1188` | Info (attack surface) | Only via an unpinned GGUF |

**[judgement]** The legacy `.bin` and Silero loaders are written defensively, clearly in response to
whisper.cpp's history (comments cite whisper.cpp line numbers). The GGUF family loaders are the newer, larger,
less-hardened part. W1 is a GGUF hparam validation gap found in our audit; upstream report pending.

#### 4.4 Exceptions and aborts at the C API

- **[fact]** Every entry point that allocates or reaches ggml goes through `api_guard_status`/`_value`/`_void`.
  That covers model and session load and free, run, run_batch, stream_*, tokenize, VAD and the backend functions
  (`transcribe.cpp:1265-1332`, `transcribe-asr.cpp:2324-2406`, `transcribe-vad.cpp:585-620`). `bad_alloc` maps to
  OOM, any other exception to `ERR_BACKEND`, and teardown never throws.
- **[fact]** The unguarded getters are nothrow by construction: they read PODs, `c_str()` pointers or
  bounds-checked vector slots, and copy out a struct prefix (`transcribe-asr.cpp:1885-2045`). Out-of-range indices
  return zeroed rows. Results are per-session storage.
- **[fact]** `transcribe_model_load_file` also enforces "failure ⇒ `*out == NULL`" and frees partial models.
- **Remaining:** `abort()` from `GGML_ASSERT`/`GGML_ABORT` (L9). **No C++ exception reaches `extern "C"`** in what
  I read. This is the baseline's C4 and R10 fixed.
- **Cancellation.** `poll_abort()` runs between encoder and decoder steps (19 sites in Whisper and Parakeet). There
  is no ggml CPU abort callback inside a graph (`transcribe-load-common.cpp:82-95` installs only a no-op Metal
  one). whisper.cpp polls inside ggml compute. **[judgement]** So cancel latency is up to one encoder graph: a
  few seconds for `medium` on a 4-core CPU. The POC should measure it.

#### 4.5 build.rs, CMake and the vendored ggml

| # | Finding | Severity | Earful |
|---|---|---|---|
| B1 | **No network by default.** `build.rs` runs `cmake` (Release, static, no tests, examples or tools; `TRANSCRIBE_USE_SYSTEM_BLAS=OFF`, OpenMP OFF unless the feature is on) and parses its own `transcribe-link.json` for link lines. Downloads exist only behind non-default flags, as in the baseline: `GGML_OPENMP_FETCH` (Windows, SHA-256-pinned), KleidiAI (`GGML_CPU_KLEIDIAI`, MD5), CUDA CCCL (`GGML_CUDA_CCCL_VERSION`, git), ZenDNN, OpenCL Adreno, Hexagon, virtgpu. Vulkan: `ExternalProject` builds the local `vulkan-shaders-gen`, and `glslc` compiles vendored shaders | Info | Offline build possible (ADR 0005) |
| B2 | **The build inputs Earful must control are different from today's.** `TRANSCRIBE_DIR` makes build.rs **skip the vendored build and link whatever prebuilt library is at that prefix**. `TRANSCRIBE_CMAKE_ARGS`/`CMAKE_ARGS` are split and passed verbatim to CMake. `GGML_*` environment variables are **not** forwarded (better than whisper-rs-sys B2), so Earful's current `GGML_NATIVE=OFF` and x86-64-v3 tier variables (`release.ts:69-95`, `earful.nix:37-99`) would be **silently ignored**. ggml would then default `GGML_NATIVE=ON` on Linux, and release binaries would be built with `-march=native` | **Medium** (fit) | Must pass `-DGGML_NATIVE=OFF` and the tier flags (or `-DTRANSCRIBE_X86_CONSERVATIVE=ON` plus explicit v3 flags) via `TRANSCRIBE_CMAKE_ARGS`. Add `TRANSCRIBE_DIR`, `TRANSCRIBE_CMAKE_ARGS` and `CMAKE_ARGS` to `buildProcessEnv`'s exact env |
| B3 | Windows-only junction creation (`cmd /C mklink`), inert on Linux | Info | — |
| B4 | **The vendored ggml matches upstream plus the patches.** `ggml/UPSTREAM` names `ggml-org/ggml` `2ca32666e16586ff4e8008b8c92f2e534b8e4f51`. I downloaded that tree, applied the six patches with `git apply` (all applied cleanly) and diffed it against the crate's `ggml/{CMakeLists.txt,cmake,include,src,scripts,LICENSE,AUTHORS,ggml.pc.in}`: **identical**. The differences between unpatched upstream and the crate are exactly the patched files | Info | Verified |

**The six downstream patches [fact]:**

| Patch | What it does | Security relevance [judgement] |
|---|---|---|
| 0001 threadpool-oversubscription | MSVC `pause` for spin-wait; after 4,096 spins the barrier falls back to `sched_yield()`, fixing a deadlock when threads > vCPUs | Liveness fix; harmless |
| 0002 backend-reg-filter | Adds `ggml_backend_set_reg_filter()` (an atomic function pointer consulted before registering a compiled-in backend or opening a module) and honours `GGML_DISABLE_VULKAN` | Narrows what loads; harmless. `ggml_backend_load(path)` itself is unfiltered, but only reached via `init_backends(dir)`, which Earful would not call |
| 0003 metal-mapped-buffer-null | Returns NULL instead of wrapping a NULL Metal buffer | macOS only; a crash fix |
| 0004 cpu-x86-score-os-xsave-check | The CPU-variant score now checks XCR0 (OS-enabled AVX/AVX-512/AMX state), not just CPUID | Prevents SIGILL; relevant to the dynamic-backends build only |
| 0005 vulkan-keep-physical-devices | Enumerates Vulkan physical devices once and indexes that list (the order could change at run time) | Correctness; harmless |
| 0006 dev-props-device-uuid | **Adds a `device_uuid` field to the public `struct ggml_backend_dev_props`**, filled in by the backends | Harmless alone, but it **changes ggml's public struct layout**, a further reason the two ggml copies cannot share one link (§4.6) |

#### 4.6 Coexistence with whisper-rs

- **[fact]** voxtype measured it (`peteonrails/voxtype`, `crates/gguf-worker/Cargo.toml` and `src/main.rs`): "transcribe.cpp and
  whisper-rs each vendor a copy of ggml exporting the same 644 global symbols … the linker resolves each name once
  … transcribe.cpp's ggml 0.20.2 won outright and whisper.cpp, compiled against 0.9.5, was running against it."
  Separate binaries in one cargo package did not help, because the link directives are package-wide. voxtype's
  answer is an out-of-process worker crate that never links whisper-rs.
- **[fact]** Patch 0006 also changes `ggml_backend_dev_props`, so mixing the two is an ABI mismatch, not just an
  ODR violation.
- **[judgement] So the migration must be all at once within Earful's binary** (remove whisper-rs in the same
  change), or transcribe-cpp must live in a separate executable from the start. The second option is also the
  baseline's remediation 6 (process isolation). There is no safe gradual "both backends behind a flag" in one
  binary.

#### 4.7 Model supply chain

- **Today's models stay usable [fact].** transcribe.cpp loads the exact `ggerganov/whisper.cpp` `ggml-*.bin` files
  and `ggml-org/whisper-vad` `ggml-silero-v6.2.0.bin` that Earful pins (Whisper vocab 51864/51865, 80 mels; Silero
  6.2.0 tag). Earful's catalogue (commit-pinned URLs plus SHA-256 plus size, `models/catalogue.rs`) carries over
  **unchanged**. A switch therefore needs **no new model publisher**.
- **handy-computer GGUFs (for Parakeet) [fact]:**
  - They are published on Hugging Face by the org `handy-computer`, whose only member is cjpais.
  - `parakeet-tdt-0.6b-v2-gguf`: 176k downloads, CC-BY-4.0, current revision `58239cf6…` (2026-10-16). It has had
    10 commits since 2026-04, several of them re-conversions or re-quantizations.
  - Uploads are made from the maintainer's machine through `huggingface_hub`, not from CI.
  - The model card names the upstream (`nvidia/parakeet-tdt-0.6b-v2` commit `1b149a3`) and the transcribe.cpp
    commit it was validated against.
  - The converter is `scripts/convert-parakeet.py` in the repo.
  - The repo's `catalog/*.json` lists file names and sizes **but no hashes**.
  - Hugging Face exposes each file's LFS SHA-256, for example Q8_0 `f0d0e99c…e5caa` and F16 `84401252…afe81`.
- **Can Earful pin its own SHA-256? Yes [fact/judgement].** Pin the HF revision (`resolve/58239cf6…/…`) plus the
  LFS SHA-256 plus the size in Earful's catalogue, exactly as today. Provenance is "trust one person's
  conversion" (tier 2). A stronger option is to re-run `convert-parakeet.py` from NVIDIA's `.nemo` at the pinned
  commit and compare hashes, which shows whether conversion is reproducible. That is a POC item; conversion needs
  Python and torch and must run in a sandbox, since `.nemo` contains pickles.
- **[judgement]** Because of W1 (a GGUF hparam validation gap found in our audit; upstream report pending) and L12, any GGUF Earful loads must be
  hash-pinned *and* verified before load, every time (remediation 1). The baseline's "size only at load" gap becomes more important, not less.

#### 4.8 Fit for Earful (ADR 0005, 0014, 0017)

| Requirement | Status [fact unless marked] |
|---|---|
| Linux x86_64 and aarch64 | Upstream CI builds Linux x86_64 (Rust, native, ASan) and Linux aarch64 (manylinux_2_28 wheels with Vulkan, native ARM runner). There is no Rust-crate aarch64 lane. Earful's glibc 2.35 baseline must be checked in the POC |
| ADR 0017 variants: baseline, x86-64-v3, Vulkan | Possible, through `TRANSCRIBE_CMAKE_ARGS` (B2). `TRANSCRIBE_X86_CONSERVATIVE=ON` gives an SSE2 floor. Vulkan via feature `vulkan`. The `dynamic-backends` feature (runtime-loaded CPU tiers and a Vulkan module) would match ADR 0017's "Vulkan loader optional at run time" better, but means shipping `.so` modules next to the binary, against the single-binary goal (ADR 0008). [judgement] Keep the static build and three variants |
| VAD | Silero v6.2.0 `.bin` with probabilities. `stream_feed` keeps LSTM state across chunks, so Earful's overlap-and-drop `chunk_plan` could be simplified. Probability parity with whisper.cpp's Silero is unverified |
| Cancel | `CancelToken` is sound. Latency up to one graph (§4.4). A cancelled run returns `Error::Aborted` with a partial transcript (discard it) |
| Logging | `init_logging()` once at startup → `log` → Earful's subscriber. The callback may run on ggml worker threads. Earful's install-once pattern fits the C contract |
| Energy gate and no-speech logic | The energy gate is Earful's own (unchanged). `avg_logprob` comes from `tokens[].p`. `no_speech_prob` exists only per 30 s window via the unwrapped C accessor (§2). The library also has its own HF-style no-speech skip (`no_speech_thold` 0.6, `logprob_thold` −1.0, the same values as Earful's) |
| Token and segment data | Segments (text, t0/t1, token range) and tokens (id, p, text) are owned copies. Special tokens are excluded unless `keep_special_tags` is set, so Earful's `< eot` filter may become unnecessary (POC) |
| Build from source, no downloads (ADR 0005) | Yes (B1). Needs cmake, a C++17 compiler, and `glslc`/Vulkan headers for the Vulkan variant, as today |
| Rust MSRV | 1.82. Dependencies: `thiserror 2`, `log 0.4`; build: `cmake 0.1`, `serde_json 1` |
| Concurrency | One compute per model (documented C limit, enforced by the Rust lock). This matches Earful's single worker |

### 5. Risk assessment (for Earful)

- **Reachability [judgement].** With Earful's current models (`.bin` Whisper and Silero) and the baseline's
  remediation 1 (hash before load), none of the findings is reachable. Without remediation 1, a
  same-user rewrite of a `.bin` model reaches only L6–L9, which mean a crash or a clean error, not the baseline's
  C1/C3 attacker-controlled writes. If Earful adds Parakeet or Whisper **GGUF** models, the larger GGUF family
  code becomes reachable by any tampered file, and so does W1 (a GGUF hparam validation gap found in our audit; upstream report pending).
- **Likelihood: low.** It needs local write access as the user, or a hash-pin failure.
- **Impact: high if a C++ bug is triggered** (in the most privileged process: keys, audio and transcripts,
  terminal sinks). Typical non-malicious outcome: a clean `error_model` (better than the baseline), or `abort()`
  of the service (L9).
- **Overall: Medium.**
  - The code-level risk is lower than the baseline: the loaders are hardened, exceptions are caught at the C API,
    the Rust wrapper is sound, and ggml is current with no known open GGUF CVE.
  - The governance risk is higher: bus factor 1 for the whole engine, AI-assisted code velocity, no fuzzing, no
    disclosure channel, token-based publishing, and pre-1.0 ABI churn every few weeks.
  - These roughly cancel. The rating stays where the baseline is, but the *kind* of risk moves from "known unfixed
    bugs in old code" to "less-reviewed new code with fast change".

### 6. Recommendation

**Verdict: viable with conditions.**

#### Side by side with the baseline [fact unless marked]

| Class | whisper-rs 0.16.0 + whisper.cpp 1.8.3 | transcribe-cpp 0.6.0 + transcribe.cpp fcdf11ce |
|---|---|---|
| `.bin` Whisper loader | C1 stack write, C2 OOB read, C4 unchecked lengths and hparams; fixes only in ≥1.9.5, some still open | Bounded and allowlisted; residual L6–L8 (crash or clean error) |
| VAD loader | C3 heap write (`str_len` still open upstream) | Fixed-geometry, exact-shape reader; closed |
| Short audio | C5 OOB read | Guarded |
| GGUF | Dead code, but lacks the CVE-2026-27940 fix (C6) | Live (Parakeet, Whisper GGUF); all published fixes present; W1: a GGUF hparam validation gap found in our audit; upstream report pending |
| Exceptions across `extern "C"` | Propagate (C4, R10) | Caught at every allocating entry point; only `GGML_ASSERT` aborts remain (L9) |
| Unsound safe Rust APIs | R1–R5, R9, R10 (type confusion, UAF, OOB); leaks (R6) | None found; no leaks |
| Panics across FFI | Abort only (R12) | Avoided (`catch_unwind`, atomic-only trampoline) |
| build.rs env exposure | Forwards all `GGML_*`/`WHISPER_*`/`CMAKE_*` (B2) | `TRANSCRIBE_DIR` (prebuilt swap), `TRANSCRIBE_CMAKE_ARGS`, `CMAKE_ARGS` |
| Build-time network | None by default | None by default |
| Vendored bytes = upstream | Yes (v1.8.3) | Yes (ggml `2ca32666` + 6 patches, verified by apply and diff) |
| ggml age | 0.9.5, about 11 months old | 1.1.0 plus patches, 3 weeks old |
| Run-time env | `GGML_*` | `TRANSCRIBE_*` (incl. `TRANSCRIBE_DUMP_DIR` file writes) + `GGML_*` |
| Maintainers | Binding 1; engine many | Binding **and** engine 1 |
| CI / sanitizers | Binding none; engine ASan/TSan/UBSan | ASan + UBSan lane; broad matrix |
| Fuzzing | No (loader) | No |
| Security contact | None | None (private reporting disabled) |
| Release | Manual, no tags | Tag-gated CI with an approval environment, `CARGO_REGISTRY_TOKEN` |
| Responsiveness | Safety PR open 8 months | External issues closed in a median of 8 days |
| Models | Same pinned files | Same pinned files; optional Parakeet GGUF (one-person conversion, LFS SHA-256 available) |
| No-speech data | Per segment | Per 30 s window, C-only accessor |
| Cancel granularity | Inside ggml graph | Between steps |

#### Conditions for a switch

1. **Hash before load, for every model, every load** (the baseline's remediation 1, now mandatory). Cache by file
   identity. For GGUF also set `no_mmap: true` (L10), or accept that in-place edits change weights.
2. **Catalogue models only.** Phase 1 uses the existing `.bin` Whisper and Silero files. **No GGUF model (Parakeet
   or Whisper GGUF) ships while W1 is open** (a GGUF hparam validation gap found in our audit; upstream report pending), plus a dated plan for process isolation.
3. **All at once.** Remove whisper-rs in the same change; never link both (§4.6).
4. **Build plumbing.**
   - Pin `transcribe-cpp = { version = "=0.6.0", default-features = false }` (+ `vulkan`).
   - Pass ggml options through `TRANSCRIBE_CMAKE_ARGS`.
   - Add `TRANSCRIBE_DIR`, `TRANSCRIBE_CMAKE_ARGS` and `CMAKE_ARGS` to the release `exactEnv` scrub.
   - Add a release smoke test that proves `GGML_NATIVE` is off. For example, run the baseline variant under
     `qemu-x86_64 -cpu Nehalem`, or check the binary for AVX instructions.
5. **Run-time environment.** Start Earful with `TRANSCRIBE_*` cleared: the systemd unit's `UnsetEnvironment=` or
   the launcher. Or refuse to start when `TRANSCRIBE_DUMP_DIR` is set (L11).
6. **Lint and API discipline.** One Earful module owns the transcribe-cpp calls. If the chunk-trace accessor is
   needed, it is the single allowed `unsafe` sys call, with a SAFETY note, until upstream wraps it.
7. **Re-audit on every bump.** It is pre-1.0 with releases every ~2 weeks; the ABI and version gate force lockstep
   bumps anyway. A person reviews this audit before release (ADR 0020).

**cargo-vet criteria if approved:**

- `transcribe-cpp 0.6.0`: `safe-to-deploy` (tier 3: wrapper read in full, sound).
- `transcribe-cpp-types 0.6.0`: `safe-to-deploy` (pure Rust, no `unsafe`; grep-level).
- `transcribe-cpp-sys 0.6.0`: `safe-to-deploy` for build.rs and provenance (tier 3). The C++ engine is trusted at
  **tier 2** only, with W1 and L6–L12 noted as relying on conditions 1–2. It fails tier 1: no fuzzing, no security
  process, a single maintainer.

#### POC plan (phase 2): what a technical proof of concept must prove

Effort: **M, about 4–6 engineer-days** for the POC. A full migration after a green POC is about **1.5–2 weeks**:
release and nix plumbing, the vet entries, tests, the docs and ADR 0014 update. [judgement]

| # | Prove | Pass criterion |
|---|---|---|
| P1 | **Offline source build**, x86_64 baseline and Vulkan (and v3) | `cargo build` with `CARGO_NET_OFFLINE=true`, vendored crates, network namespace off. CMake log shows no fetch. Baseline binary has no AVX (`objdump`, or runs under `qemu -cpu Nehalem`). Vulkan variant runs on a GPU and falls back to CPU without one. Linked libs ⊆ today's (`libasound.so.2`, plus `libvulkan.so.1` as today). glibc ≤ 2.35 symbols |
| P2 | **aarch64** build of the same | Builds and runs the fixtures on Linux aarch64 |
| P3 | **Same transcripts** on `tests/models/fixtures/*.wav` (`en-raven`, `de-erlkoenig`, `speech`, noise set) with today's catalogue models (`base`, `small`, `.en` variants) and today's pins | Text equal or within the agreed WER; noise fixtures still give `NoSpeech` through the energy gate, then VAD, then the no-speech decision |
| P4 | **Parakeet TDT 0.6b-v2** (handy-computer GGUF pinned by revision and LFS SHA-256) | Transcribes the English fixtures; record WER, latency and RAM; check that the GGUF never loads unhashed. Optional: reproduce the conversion from NVIDIA's `.nemo` in a sandbox and compare the SHA-256 |
| P5 | **Latency and RAM vs today**, same machine, same threads | Cold load, warm run (RTF), peak RSS and VRAM for whisper-rs vs transcribe-cpp, CPU and Vulkan; with and without mmap |
| P6 | **VAD parity** | Silero v6.2.0 probabilities from `VadSession` vs `WhisperVadContext` on the fixtures (max abs diff); `speech_span` gives the same ranges; stream vs chunked |
| P7 | **Cancel mid-run** | Cancel during the encoder and during decoding for `medium`: measure time to return (worst case reported), no leak, the next request succeeds; the abort counter still works |
| P8 | **Corrupted-model tests** | Truncated, bit-flipped header, wrong magic, zero-length, `.bin` with a bad dims count, oversize vocab length, Silero with a wrong geometry, a GGUF with a wrong arch string: each must fail with `Error::ModelLoad`, the service stays up, `error_model` outcome. Run under ASan (a local `TRANSCRIBE_SANITIZE=ON` build). Record which inputs reach `abort()` (L9) |
| P9 | **Hash-before-load** wired in and tested: an in-place edit after install is caught before the parser runs | Load refused |
| P10 | **Environment hardening**: `TRANSCRIBE_DUMP_DIR` set in the user env does not produce dumps from the service | No files written |
| P11 | **No whisper-rs in the graph** | `cargo tree -i whisper-rs-sys` empty; one ggml in `nm` |
| P12 | **no_speech data path** decided | Either the chunk-trace accessor wrapped in Earful (one audited `unsafe`), or the library gate shown to give the same no-speech outcomes on the fixtures |

### 7. Remediation

| # | Action | Effort | Reduces | Priority |
|---|---|---|---|---|
| 1 | **Hash every model before load** (baseline remediation 1), cached by `FileId`; `no_mmap: true` for GGUF | S | L6–L10 reachable only by a race; disk corruption → clean error | **P1** (condition) |
| 2 | **W1:** a GGUF hparam validation gap found in our audit; upstream report pending. The owner reports it | S | W1 for every user | **P1** |
| 3 | **Build plumbing** (condition 4): `TRANSCRIBE_CMAKE_ARGS`, the env scrub, a no-AVX smoke test, `default-features = false` | S | Wrong-CPU releases (B2), prebuilt swap via `TRANSCRIBE_DIR` | **P1** |
| 4 | **Clear `TRANSCRIBE_*` at service start** (unit file or launcher) | S | L11 data-to-disk and behaviour changes | P1 |
| 5 | **Upstream hardening PRs (drafts):** (a) `.bin` parser fixes for L6–L8; (b) stricter load-time hparams validation in every family (L12); (c) a safe `Session::whisper_chunk_traces()`; (d) a libFuzzer harness for `transcribe_model_load_file` over `.bin`, Silero and GGUF (header phase with `metadata_only`) and the per-family `load_header`, run in the ASan CI lane, and OSS-Fuzz later; (e) crates.io trusted publishing and SHA-pinned actions | M | Root causes; supply chain of the crate itself | P2 |
| 6 | **Process isolation**: run transcribe-cpp in an `earful-transcribe` worker executable (voxtype's pattern, needed anyway if any gradual migration is wanted). Landlock to the models directory and GPU nodes, no network, no keyring, `PR_SET_NO_NEW_PRIVS`. `abort()` (L9) then costs one dictation, not the service | L | Any residual C++ or ggml bug; L9 DoS | P2; **P1 before shipping any GGUF model or user-supplied models** |
| 7 | **Monitoring**: watch `handy-computer/transcribe.cpp` releases and issues, llama.cpp GHSAs (they cover `ggml/**`), RustSec. Re-audit on every bump (expected every ~2 weeks), any new family Earful loads, a change of crates.io owner, or a `ggml/UPSTREAM` SHA change (re-run the apply-and-diff check of §4.5 B4) | S | Detection time | P2 |
| 8 | **Model provenance**: pin HF revision plus LFS SHA-256 plus size for any handy-computer GGUF; optionally reproduce the conversion once (P4) | S–M | A tampered or re-converted upload | P2 |

#### Alternatives (short)

- **Stay on whisper-rs and patch `-sys` to whisper.cpp ≥ 1.9.6** (baseline remediation 4). Smaller change and a
  broader upstream, but it keeps R1–R10 behind lints and the still-open C3 `str_len`. No Parakeet.
- **transcribe-cpp in a worker process from day one** (remediation 6). This is the same as this recommendation
  plus isolation. [judgement] Best if Parakeet or other GGUFs are wanted soon.
- **sherpa-onnx / ort, or candle:** see the baseline. Nothing has changed.

### 8. Sources

- Crates, downloaded from crates.io into their own folders and read, not built: `transcribe-cpp/0.6.0`,
  `transcribe-cpp-sys/0.6.0`, `transcribe-cpp-types/0.6.0`; crates.io API `/crates/transcribe-cpp{,-sys,-types}`
  (`/owners`, `/reverse_dependencies`, versions).
- transcribe.cpp: https://github.com/handy-computer/transcribe.cpp, tag `v0.6.0` = `fcdf11ce393741db1bf7a84c9d3b6d74c6684866`
  (codeload tarball, diffed against the crates); `.github/workflows/{native-ci,rust-ci,publish,python-wheels}.yml`;
  `ggml/UPSTREAM`; `patches/ggml/0001–0006`; `catalog/parakeet-tdt-0.6b-v2.json`; GitHub API (repo, issues, PRs,
  `private-vulnerability-reporting`, `security-advisories`, community profile).
- ggml: https://github.com/ggml-org/ggml/tree/2ca32666e16586ff4e8008b8c92f2e534b8e4f51 (codeload tarball, patched
  and diffed).
- Advisories: https://github.com/ggml-org/llama.cpp/security/advisories (latest GGUF: GHSA-96jg-mvhq-q7q7 /
  CVE-2026-33298, GHSA-3p4r-fq3f-q74v / CVE-2026-27940); RustSec advisory-db (no entries).
- OpenSSF Scorecard API: `api.securityscorecards.dev/projects/github.com/handy-computer/transcribe.cpp` (no data).
- Hugging Face API: `api/models/handy-computer/parakeet-tdt-0.6b-v2-gguf?blobs=true`, `…/commits/main`,
  `api/models?author=handy-computer` (84 repos), `api/organizations/handy-computer/members`.
- voxtype: https://github.com/peteonrails/voxtype `crates/gguf-worker/{Cargo.toml,src/main.rs}` (the ggml symbol
  collision).
- Handy: https://github.com/cjpais/Handy `src-tauri/Cargo.toml` (depends on transcribe-cpp 0.6.0).
- Earful: `dafrick/herdr-voice` main (`--depth 1`): `modules/earful/crates/earful/src/{transcribe,models}/*`,
  `nix/earful.nix`, `scripts/release.ts`, ADR 0005, 0014, 0017; the whisper-rs report above.

### Decision (transcribe-cpp)

- **Status:** Approved: `audits.transcribe-cpp`, `audits.transcribe-cpp-sys` and `audits.transcribe-cpp-types`
  0.6.0, as recommended, on the owner's audit review page.
- **By:** @dafrick
- **Date:** 2026-12-20
- **Conditions:** those in the notes of `audits.transcribe-cpp-sys`.
- **Comments:** none.
