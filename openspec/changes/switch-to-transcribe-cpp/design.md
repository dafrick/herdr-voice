# Design

## Context

The owner decided on 2026-12-19 to move Earful's speech engine from whisper-rs 0.16.0 and whisper.cpp 1.8.3 to
transcribe-cpp 0.6.0 (ADR 0022, which supersedes ADR 0014; ADR 0023 restates ADR 0017 for the new engine). The
evidence is the deep audit of transcribe-cpp of 2026-12-19, measured against the whisper-rs audit of the same day,
and a proof of concept on branch `poc/transcribe-cpp`. The audit's verdict is "viable with conditions"; this design
says how Earful meets each condition, and how it replaces what the switch takes away. The proof of concept is the
starting point for the code, not a patch to apply: its shortcuts are listed under each decision.

What the proof of concept measured, on a 4-core Xeon with an Intel iGPU and an NVIDIA Quadro under NVK:

- **Transcripts**: word for word the same on CPU for `tiny`, `base` and `small` on the three speech fixtures; the
  noise fixtures and the tone are `no_speech` in both engines. On Vulkan, one punctuation difference for `tiny` on
  German, where whisper-rs's own GPU output also differs from its CPU output.
- **Speed and memory (CPU)**: 1.5–2.9 times faster on `base` and `small`, `tiny` about the same; 18–40% less peak
  memory; the cold first request for `small` 5.5 s instead of 10.3 s.
- **Voice activity**: identical speech spans on all eight fixtures; probabilities within 0.02 on speech.
- **Cancel**: faster in every case (for example 3.0 s instead of 8.5 s when cancelled 500 ms in). Neither engine
  can stop inside an encoder pass.
- **Damaged models**: 39 files, 35 clean errors and 4 loads (flips in the weights), no abort or signal, also under
  ASan and UBSan. whisper-rs on the same files: 6 aborts and 8 out-of-memory kills.
- **Vulkan**: on the same device both engines run at the same speed, but the library's automatic choice took the
  Quadro, twice as slow here as the iGPU whisper-rs used.
- **Size**: the release binaries grow by 2–2.4 MB.
- **Build**: offline builds pass; the baseline's ggml has no AVX instruction; the binaries need glibc 2.34 at most.
  aarch64 was not built (no aarch64 toolchain on that machine).

## Goals / Non-Goals

**Goals:** one engine in the binary; every condition of the audit met and, where possible, checked; no regression
in what people get (text, `no_speech`, GPU, cancel); the obsolete parts of `harden-dependency-use` removed.

**Non-goals:** streaming (Nemotron, an opt-in English mode, its own change after this one), GGUF models, a device
setting, and process isolation itself (only its dates, decision 13).

## Decisions

### 1. One engine, switched in one pull request
whisper-rs-sys and transcribe-cpp-sys each bundle ggml, exporting the same symbols. The linker keeps one of each,
so whisper.cpp would run against transcribe.cpp's newer ggml; transcribe.cpp's patch to `ggml_backend_dev_props`
also changes a struct both use. voxtype found that separate binaries in one Cargo package do not help either. So
there is no "both behind a flag" phase: the pull request that adds transcribe-cpp removes whisper-rs.

`deny.toml` `[bans] deny` gains `whisper-rs` and `whisper-rs-sys`, and `llama-cpp-sys-2` with the reason "a second
ggml; only in a process of its own (ADR 0022)", so `deps-check` stops them coming back by accident.
`add-transcript-cleanup` planned llama.cpp in-process; its design gets a note that this no longer works, and that
change decides how to run it.

### 2. Pinned exactly, default features off, re-audited on every bump
`transcribe-cpp = { version = "=0.6.0", default-features = false }`, and `vulkan = ["transcribe-cpp/vulkan"]` for
the GPU build. The default `metal` feature does nothing on Linux, but off is the safe posture. transcribe-cpp,
-sys and -types move in lockstep: the library refuses to load against a different C version.

A bump is a new version in `Cargo.lock`, which `vet-check` refuses until it has an audit (decision 12). cargo-vet
accepts a pending AI-agent audit as well as an approved one, so until `vet-check` can tell them apart
(`record-audit-reviews`, #68), review enforces the rest of ADR 0020: a bump merges only once the owner has approved
its audit. The audit of a bump also re-runs the apply-and-diff check of the vendored ggml against
the upstream commit named in `ggml/UPSTREAM` and its patches, and reads the change log for new model families and
new environment variables. It also checks that Earful never calls ggml's backend loader
(`transcribe_init_backends`, `ggml_backend_load_all*`), which `GGML_BACKEND_PATH` would point at a file to load,
and that no `GGML_*` variable makes a release build write data. The re-audit triggers are written into the
cargo-vet notes: every version, a change of crates.io owner, a new `ggml/UPSTREAM` commit, and any model family
Earful starts to load. `advisory-watch`
(`harden-dependency-use` task 1.4) also lists `handy-computer/transcribe.cpp`'s repository advisories.

### 3. Build settings go through `TRANSCRIBE_CMAKE_ARGS`
transcribe-cpp-sys's build script reads only `TRANSCRIBE_DIR`, `TRANSCRIBE_CMAKE_ARGS` and `CMAKE_ARGS`; it does
not forward `GGML_*` variables. Without new settings, every build would silently fall back to ggml's default,
`GGML_NATIVE=ON` (`-march=native`): a release built on a fast runner would crash on an older CPU.

- **Where it is set.** `.cargo/config.toml` `[env]` sets `TRANSCRIBE_CMAKE_ARGS` for development and CI builds
  (x86-64-v3, as the `GGML_*` lines do today, which go). `nix/earful.nix` sets it from its `ggmlV3` and `vulkan`
  arguments. `scripts/release.ts` `buildEnv` sets it per variant, so the release does not depend on the config
  file.
- **What it holds.** Always `-DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_CCACHE=OFF` (the release's `GGML_CCACHE`
  variable no longer reaches CMake). Baseline on x86_64: `-DTRANSCRIBE_X86_CONSERVATIVE=ON` and every SIMD switch
  above SSE2 off. v3: `GGML_SSE42`, `AVX`, `AVX2`, `FMA`, `F16C` and `BMI2` on. aarch64: no CPU switches. The
  `vulkan` feature turns on transcribe.cpp's Vulkan backend itself. Never `-march=native`.
- **What the release keeps out.** The release environment is an allowlist (`harden-dependency-use` decision 1),
  so `TRANSCRIBE_DIR` (which skips the vendored build and links whatever library is at that path),
  `TRANSCRIBE_CMAKE_ARGS` and `CMAKE_ARGS` from the calling shell never reach it. Its test gains a stray variable
  of each.
- **No bindgen at all.** transcribe-cpp-sys ships its bindings for every variant, so the whisper-rs-sys bindings
  check in `release.ts` and its requirement in `harden-dependency-use` (task 1.2, done) go; the release instead
  fails if any build script ran bindgen (`bindgen` must not be in `cargo tree -e build`).
- **What the release proves.** `earful version --json` keeps `cpu_features`, now from the switches the build passed
  (`TRANSCRIBE_CMAKE_ARGS`, recorded when Earful is compiled), since transcribe.cpp has no system-info call.
  That says what was asked for, not what ggml did, so the release check also scans the static ggml and
  transcribe.cpp libraries in the build folder: the baseline's must hold no VEX- or EVEX-encoded instruction, and
  the v3 build's must hold AVX2 ones. The Rust part of the binary holds AVX code that picks its path at run time
  (AWS-LC, the standard library), as today, so the whole binary is not scanned.
- **Development.** CMake reruns only when transcribe-cpp-sys's build script asks for it. The pull request checks
  which variables it watches; if `TRANSCRIBE_CMAKE_ARGS` is not one of them, Earful's CONTRIBUTING says to run
  `cargo clean -p transcribe-cpp-sys` after changing it, as it says today for whisper-rs-sys.

Proof of concept shortcut replaced: it derived `cpu_features` from an `option_env!` and had no instruction scan.

### 4. The service runs without `TRANSCRIBE_*` variables, and maps no model
transcribe.cpp reads about 40 variables at run time in release builds. `TRANSCRIBE_DUMP_DIR` makes it write mel
features, logits and model state, which are derived from the person's audio, to that folder; `TRANSCRIBE_BACKENDS`
and `TRANSCRIBE_NO_MMAP` change how it runs. Earful clears every variable whose name starts with `TRANSCRIBE_`
before the engine can read it:

- `spawn_service` (the CLI starting the service) removes them from the child's environment;
- `variant::start`, which already execs the chosen variant from `libexec/`, removes them in that exec;
- when there is no `libexec/` (a development build, or `earful serve` started by hand), `serve` execs itself once
  without them, if any is set. Removing them in the running process is not possible: `std::env::remove_var` is
  `unsafe` in Rust 2024, and Earful's crate forbids `unsafe` (ADR 0005).

ggml's own `GGML_VK_*` variables stay as they are today.

Every model is loaded with `ModelOptions { no_mmap: true, .. }`. `.bin` files are always copied into memory, so
this changes nothing today; it keeps a GGUF file, if one is ever loaded, from changing under the engine after its
hash check (the audit's in-place rewrite case).

### 5. Models: the hash check stays, `.bin` only, no GGUF
- **Hash before every load.** `harden-dependency-use` task 3.1 (the SHA-256 on the load path, cached by file
  identity) is written for any engine and stays there. It lands before the switch: the audit makes it a condition,
  and the switch pull request checks that both models (Whisper and Silero) pass through it.
- **Only today's formats.** Earful opens a model once and reads the first four bytes from that handle. It loads
  only a file whose magic is on an allowlist of the formats the catalogue ships (ggml's `lmgg`, for Whisper and
  Silero), and ends the dictation with `error_model` for anything else, whatever its name: a GGUF file (with its
  own message), a file it cannot read, one too short to be a model. So a GGUF file never reaches the engine's family
  loaders, and the engine reads the very file that was checked (`/proc/self/fd/<n>`). The
  catalogue holds the same `.bin` Whisper files and the Silero v6.2.0 `.bin` as today, unchanged (same URLs,
  sizes and hashes), and a unit test fails if any catalogue entry is not a `.bin`.
- **No GGUF until fixed.** There is a GGUF hparam validation gap found in our audit; upstream report pending. No
  GGUF model (Parakeet, a Whisper GGUF, the streaming models) comes into the catalogue until a transcribe.cpp
  release closes it and that release is re-audited, and not before process isolation (decision 13). The refusal
  above is removed in that change, not before.

### 6. Earful chooses the Vulkan device
`Backend::Auto` prefers a discrete GPU. On the test machine that was the Quadro under NVK, twice as slow as the
iGPU; whisper-rs used ggml's first Vulkan device (`gpu_device` 0), the iGPU. Earful keeps today's choice: the first
device in `transcribe_cpp::devices()` whose kind is `vulkan` and which is not a software renderer (the
`is_software_device` list that `variant.rs` already uses), passed as `ModelOptions { backend: Vulkan, device:
Some(..) }`. With no such device, or when loading on it fails, the model loads on the CPU, as today. The voice
activity model always runs on the CPU, as today.

The rule is a pure function over a device list, unit-tested with an iGPU listed before a discrete GPU, a software
renderer listed first, and only a software renderer. The pull request also records a run on the two-GPU machine.
A setting to pick another device is a later change; the person can still narrow ggml's list with
`GGML_VK_VISIBLE_DEVICES`, as today.

Proof of concept shortcut replaced: it used `Backend::Auto`.

### 7. Keeping invented text out without per-segment no-speech data
**What changes.** Today a recording goes through four filters: the energy gate (`silence::has_sound`), the Silero
voice activity model (`speech_span`), whisper.cpp's own rule inside `full()` (skip a 30 s window whose no-speech
probability is above 0.6 while its mean log probability is below -1.0), and Earful's `silence::decide`, which applies
the same rule to each segment and drops annotations such as `[BLANK_AUDIO]`. transcribe-cpp's safe API has segments
(text, start, end, token range) and tokens (with their probability), but no no-speech probability: that exists only
per window in a C function the Rust crate does not wrap. Calling it would need `unsafe` in Earful, which ADR 0005
forbids outside the bindings. The proof of concept set both per-segment values to 0, which turned Earful's
per-segment rule off.

**What replaces it.**

1. The energy gate and the voice activity model stay as they are. They stop all of today's noise tests before the
   model is loaded.
2. The library's own rule stays on with the same thresholds (`no_speech_thold` 0.6, `logprob_thold` -1.0, per 30 s
   window), as whisper.cpp's did inside `full()`.
3. **Earful's per-segment rule uses energy instead of the no-speech probability.** A segment is dropped when its
   part of the audio holds no sound *and* its text is not confident:
   - *no sound*: the segment's span, widened by 200 ms on each side (Whisper's timestamps are approximate), has no
     run of `GATE_MIN_RUN` frames above the recording's sound threshold. The threshold is the energy gate's,
     computed once over the whole recording (`GATE_RMS`, and 10 dB above the recording's noise floor), not over the
     span, so a span that is all speech is not measured against itself;
   - *not confident*: the mean log probability of its text tokens is below `LOGPROB_THRESHOLD` (-1.0). It is
     computed from `Transcript.tokens[].p` over the segment's token range, as today from whisper-rs's tokens;
     transcribe-cpp leaves special tokens out, so the end-of-text filter goes.

   Both are needed, as in OpenAI's rule: a quiet but clearly spoken "yes" is kept, and so is confident text over a
   span the timestamps placed badly.
4. Annotations and punctuation-only segments are dropped, as today.

`silence::Segment` becomes `{ text, start, end, avg_logprob }` and `decide` takes the audio and its threshold. The
values (200 ms, the thresholds) may be tuned in the pull request by the test below; the rule is what is decided.

**The test that must show no regression.** A model test (`tests/models/noise.rs`) feeds each case straight to the
model, past the energy gate and the voice activity model, through an option only test-mode builds have:

- digital silence (3 s), and hiss, hum, noise bursts, typing and knocks (the synthetic cases of `engine.rs`);
- the four recorded noise fixtures (`noise-keyboard`, `noise-cough`, `noise-lip-smack`, `noise-room-fan`);
- each speech fixture (`speech`, `en-raven`, `de-erlkoenig`) followed by 5 s of silence, and followed by 5 s of
  the room-fan recording, where Whisper is known to add "Thank you." or "you".

It runs `tiny` and `base` on the CPU. The first pull request adds it while Earful still runs whisper-rs, and
records each outcome in `tests/models/no-speech-baseline.json` (text, or `no_speech`). From then on it fails when a
case that was `no_speech` gives text, when a speech case's words differ from the baseline, or when a noise case
that gave invented text gives different invented text. A case may improve (invented text becomes `no_speech`); the
pull request that improves one updates the baseline and says so. The existing full-pipeline tests (noise is
`no_speech` without loading the model) stay.

If the new rule cannot match the baseline, the fallback is to ask upstream for a safe accessor to the per-window
trace (the audit's remediation 5c), not `unsafe` code in Earful.

**Divergence, found in the switch pull request: no sound alone drops a segment.** transcribe.cpp 0.6.0 returns no
token rows for the Whisper family (its richest timestamps are per segment), so `Transcript.tokens` is empty and
there is no mean log probability to compute. The "not confident" half of item 3 cannot be built. Decided with the
owner: a segment is dropped when its widened span has no sound, however sure its text; `silence::Segment` is
`{ text, start, end }`. The risk is losing quiet speech, so a model test (`accuracy.rs`) plays the Raven and
Erlkönig fixtures 20, 25 and 30 dB quieter and holds them to the full-level word error rate limits, and the no-speech
baseline still passes.

The energy gate's fixed -50 dBFS floor then dropped quiet speech: at -30 dB, `tiny`'s and `base`'s Erlkönig gave
`no_speech` (WER 100%; the loudest 30 ms frame was 0.0035 RMS against 0.00316, so no run of 3 frames). Decided with
the owner: the per-segment threshold is the recording's noise floor plus 10 dB, with an absolute floor of
-65 dBFS (`SEGMENT_RMS`), so digital silence has no sound; `GATE_MIN_RUN` stays 3, and the energy gate in front
of the model keeps its -50 dBFS. From review: the segment levels are taken after a second-order 80 Hz high-pass, so a
slow drift or a mic-handling thump is not sound; and when the recording's levels vary (90th percentile frame over
the 10th above 2), as dense speech's do, the floor term is capped at -40 dBFS, so a softer last phrase is kept.
A pure tone such as mains hum does not vary and stays its own floor. Real noise does vary: the room-fan fixture's
p90/p10 is between 3 and 4, so on it, and on any recording with speech in it, the rule falls back to the cap. Then noise
louder than -40 dBFS counts as sound, and text over it is kept (a unit test asserts this limit); only the voice
activity model's trimming keeps text over loud steady noise out. Measured on x86_64 with `--test-threads=1`:

| WER | -20 dB | -25 dB | -30 dB (gate floor) | -30 dB (-65 dBFS floor) | limit |
|---|---|---|---|---|---|
| `tiny` Raven | 12.9% | 12.9% | 16.1% | 16.1% | 25% |
| `tiny` Erlkönig | 38.7% | 38.7% | 100% | 38.7% | 60% |
| `base` Raven | 0% | 0% | 0% | 0% | 10% |
| `base` Erlkönig | 32.3% | 29.0% | 100% | 25.8% | 35% |

The no-speech baseline does not change: of 32 cases per model, the pipeline's 21 and the straight-to-model 34
segment decisions, and every delivered text, are the same with either floor, and with the high-pass and the
conditional cap. (An unconditional cap moved one: `base` straight to the model wrote "you" over the 50 Hz hum.) `speech_in_noise` passes. Token probabilities (or a per-segment mean log probability) for Whisper are a feature
request for upstream, for the owner to file; when a release has them, the confidence half comes back, and that
release's re-audit checks it.

### 8. Language codes only
whisper-rs's `get_lang_id` accepted full names (`english`) as well as codes; transcribe-cpp has no model-free
lookup. Earful's config already accepts only `auto` and the ISO 639-1 codes in `config::LANGUAGES`, and refuses
`english` with `invalid_config`; so nothing reaches the engine that it does not know. The engine side now matches:
`known_language` and `static_language` look the code up in Earful's own list of Whisper's codes and refuse
anything else. A unit test (written first, failing on whisper-rs) checks that `english` is refused. The speech
transcription spec now says so.

### 9. Cancel, logging and decoding
- **Cancel.** Earful's `CancelToken` holds a `transcribe_cpp::CancelToken` (an `Arc<AtomicBool>` too), which is set
  on the session for each run; the service's stop cancels the running request's token. So a cancel reaches the
  library at once, with no helper thread. The proof of concept polled Earful's flag every millisecond from a
  scoped thread; that goes. A cancelled run returns a partial transcript, which is dropped, and the `aborts`
  counter still counts it. Cancelling still waits for the current encoder pass, as with whisper.cpp.
- **Logging.** transcribe.cpp's log can hold fragments of the transcript, which nothing may log. Earful calls
  `transcribe_cpp::disable_logging()` once, before the first model or device call; `clippy.toml` bans
  `transcribe_cpp::init_logging`. The ban on `whisper_rs::print_system_info` goes with whisper-rs.
- **Decoding.** Greedy decoding with the library's temperature fallback, `condition_on_prev_tokens: false` (today's
  `no_context`), the vocabulary as the initial prompt, segment timestamps on (decision 7 needs them). Blank and
  non-speech-token suppression are always on in transcribe.cpp; they were on in Earful too. A `<|...|>` term in the
  prompt is refused by the library; `prompt::initial_prompt` already drops control characters, and the pull request
  makes it drop such terms too, with a test.
- **Leaks.** whisper-rs leaked the language, the prompt and the abort closure; Earful's parameter cache existed to
  bound that. transcribe-cpp copies and frees its strings per call, so the cache stays only to count builds, or
  goes if nothing needs the count.

### 10. aarch64 before release
The release workflow already builds aarch64 on `ubuntu-22.04-arm`, and dry-runs on pull requests that change the
release files, which the switch does. The switch pull request needs that dry run green on both architectures
(build, ELF check, smoke test). The model test gains an aarch64 job before the switch (it works with whisper-rs as
well), so the switch's own model test run covers the fixtures there too, decision 7 included. No Earful release
ships transcribe.cpp before both have passed on aarch64.

### 11. What `harden-dependency-use` loses
- Task 3.2 (ban unsound whisper-rs functions by lint) and its requirement "Unsound binding functions are not used":
  removed; there is no whisper-rs.
- Group 8 (whisper.cpp 1.9.6 through a patched whisper-rs-sys, by 2027-03-31) and its requirement "whisper.cpp with
  the known loader fixes": removed; transcribe.cpp's loaders replace whisper.cpp's.
- Task 3.1 (the hash check before every load) stays, worded for any engine.
- Task 1.2 (whisper-rs-sys's shipped bindings, done): the switch pull request removes the code (decision 3), and
  this change carries a `REMOVED` delta for its requirement "Baseline and v3 builds use the shipped bindings" in
  `repo/release-build-environment`, so the requirement does not stay in the specs when both are archived.
  `harden-dependency-use` is therefore archived before this change.
- No release ships whisper-rs (decision 15), so nothing replaces the old upgrade: if the switch slips, releases
  wait for it.

Each is noted in that change's design and tasks.

### 12. cargo-vet: three audits pending the owner, whisper entries removed
New audits, written by an AI agent and marked `AI-agent audit (not a human attestation; human review pending).`
(ADR 0020):

- `transcribe-cpp 0.6.0`, `safe-to-deploy`, tier 3: the wrapper read in full and found sound.
- `transcribe-cpp-types 0.6.0`, `safe-to-deploy`, tier 3: plain Rust, no `unsafe`.
- `transcribe-cpp-sys 0.6.0`, `safe-to-deploy`, tier 3 for the Rust, the build script and the packaging (bundled
  sources byte-identical to tag `v0.6.0`, the vendored ggml identical to its upstream commit plus six patches).
  The C++ engine is assessed at tier 2 in the notes, not tier 1: one maintainer, no fuzzing, no security channel.

Their full reports go in the speech review file (`supply-chain/reviews/speech.md`, from `record-audit-reviews`;
inline notes if that change has not landed), without the withheld detail. The owner approves each on his audit
review page; on approval `who` becomes his handle and the pending note goes. ADR 0020 requires a person's review
of a critical crate with native code before a release ships it, and says review does not accept a crate on a
pending audit alone. So the switch pull request merges only after the owner has approved all three (task 2.2),
not only before a release.

Every passage of the audit that describes the withheld finding becomes the one agreed phrase, "a GGUF hparam
validation gap found in our audit; upstream report pending", in the review file and in the cargo-vet notes: the
summary, the findings table row, the two remediation items, and §4.6 (dropped whole), as well as its mentions in
the risk assessment, the comparison table and the conditions. The review-file pull request is checked for this
before it is pushed.

Until the switch, the `whisper-rs` and `whisper-rs-sys` exemptions are a bridge for development builds only. Their notes
say "Development builds only until the switch to transcribe-cpp merges; never in a release (release gate)". `vet-check`
accepts their pending marker until 2027-01-19; if the switch has not merged by then, the owner approves the bridge on
those terms. The switch pull request removes them, and `cargo vet prune` removes the entries of crates that leave the
graph (fs_extra, bindgen, clang-sys and the others the pull request lists).

Every pull request that touches `modules/earful/supply-chain/` needs the owner's explicit approval before it
merges, and says in its description which audits await his approval.

### 13. Process isolation, with dates
The audit's lasting answer to a one-person C++ engine is to run it in a worker process (`earful-transcribe`): only
the models folder and the GPU device nodes readable (Landlock), no network, no keyring, `PR_SET_NO_NEW_PRIVS`,
and an `abort()` in ggml costing one dictation instead of the service. That is its own OpenSpec change, because it
changes the process model (ADR 0007) and needs its own ADR. Dates:

- its OpenSpec change is proposed by **2027-03-31**;
- it ships in an Earful release by **2027-06-19** (the speech review file's re-review date), or before Earful
  loads any GGUF model or any model the person supplies, whichever comes first.

So the ship date outlives this change, it is kept in a tracking issue and in the speech review file's re-review
entry.

### 14. Pull requests
0. **Release gate** (decision 15), test-first in `scripts/release.test.ts`.
1. **No-speech baseline** (tests only, on whisper-rs): the model test of decision 7 and its baseline file.
2. **Engine-agnostic work**, each small and test-first where it changes code: the `TRANSCRIBE_*` clearing
   (decision 4), the GGUF refusal and the catalogue test (decision 5), and the aarch64 model test job (decision
   10). They work with whisper-rs too. `harden-dependency-use` task 3.1 lands before the switch.
3. **cargo-vet audits** (supply-chain only): the three pending audits and the speech review section; the owner's
   approval.
4. **The switch**: dependencies, `transcribe/` rebuilt from the proof of concept (decisions 6–9), build settings
   (3), `no_mmap`, the `deny.toml` bans, the removed exemptions and pruned entries, THIRD-PARTY-NOTICES, docs, ADR
   references in code comments, `harden-dependency-use`'s task 1.2 requirement, and the change log. Tests first in
   each part: the language refusal, the device choice, the per-segment rule, the prompt filter and `no_mmap` fail
   before their code. It needs the release dry run green on both architectures, `just model-test`, the owner's
   approval of the three audits (3 done), and his approval for its supply-chain changes.
5. **Process isolation proposal** (decision 13), its own OpenSpec change.
6. **Archive.**

### 15. No release ships whisper-rs
The owner decided on 2026-12-20 that no Earful release ships whisper-rs, the first release included. The release
build and the release dry run (`scripts/release.ts`) therefore refuse to build when the resolved dependency graph
(`cargo metadata` on the locked `Cargo.lock`, the normal and build dependencies of every release target) holds
`whisper-rs` or `whisper-rs-sys`, with an error that names `switch-to-transcribe-cpp`. It is the first Phase 2 pull
request, so from then on no release can go out until the switch lands. After the switch, `deny.toml` bans both
crates (decision 1), and the gate stays as a second guard.

## Risks / Trade-offs

- **One maintainer, fast releases.** Every bump costs an audit, and a security fix upstream may come without
  notice. The exact pin, the re-audit triggers and `advisory-watch` keep Earful on a version someone read; process
  isolation (decision 13) limits what a missed bug can do.
- **The per-segment rule is new.** Energy is a different signal from Whisper's own no-speech estimate. The
  no-regression test guards the cases we know; a case we do not know could behave differently. The energy gate and
  the voice activity model, which stop most noise, do not change.
- **The GPU choice keeps today's rule**, which is not best everywhere (a desktop whose first device is a weak iGPU
  next to a fast discrete one). It is no worse than today; a device setting can follow.
- **Cancel waits for an encoder pass**, as today; the measured times are shorter than whisper.cpp's.
- **The instruction scan checks the libraries, not the binary.** An AVX instruction in ggml code that the linker
  pulls from elsewhere would not be seen; the libraries are where ggml's code comes from, and the smoke test runs
  the baseline on the CI machine.
- **Clearing `TRANSCRIBE_*` costs one extra exec** when Earful is started by hand with one of them set; nobody sets
  them by accident.
