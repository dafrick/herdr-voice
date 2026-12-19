# Tasks

## 1. Release build environment

- [x] 1.1 `AWS_LC_SYS_USE_SYSTEM=0` in `.cargo/config.toml` (with `force`), `buildEnv` and `nix/earful.nix`; `AWS_LC_SYS_*` and `OPENSSL_*` kept out of the release build; fail on "Auto-detected system-installed AWS-LC" in the build scripts' output and on a `libcrypto`/`libssl` NEEDED entry
- [x] 1.2 `WHISPER_DONT_GENERATE_BINDINGS=1` in `buildEnv` for baseline and v3; fail when `OUT_DIR/bindings.rs` differs from the crate's `src/bindings.rs`, and on "Unable to generate bindings"
- [x] 1.3 Allowlist instead of denylist in `buildProcessEnv`, with named `NIX_*` variables only; `GGML_CCACHE=OFF` and `GIT_CEILING_DIRECTORIES`; test with a stray variable of each kind, `NIX_CFLAGS_COMPILE` included
- [x] 1.4 Advisory watch for aws/aws-lc-rs and aws/aws-lc: a script with a test, an `advisory-watch-verify` recipe, and a weekly workflow that opens an issue; the pull-request job stays out of `required`

## 2. Local server

- [x] 2.1 Refuse a first message over 4 KiB before parsing; parse `hello` into a typed struct; cap the token at 64 characters; keep the version error reply
- [x] 2.2 Evict the oldest pending connection when the slots are full; `HELLO_TIMEOUT` 500 ms; update `add-voice-dictation`'s design (hello limit, pending connections)
- [x] 2.3 Clean device names (`cpal_source.rs`, cut to 200, the `device` setting's limit) and client names and versions (`hello`, cut to 64); clean service strings the CLI prints
- [x] 2.4 Check `earful.lock` (no `O_CREAT`, released at once) before trusting `connection.json`; remove a stale one and report no service

## 3. Models

- [x] 3.1 Check the model's SHA-256 on the load path (`installed_model`, on a blocking thread), cached by file identity, single-flight, with a warm-up at start and seeding by installs; `ready`, `needs` and `list` read only the cache; a failed file is `installed: false` and published at once; the VAD check uses the same identity; the checked identity goes to the transcriber (`CheckedFile`), which re-checks it before and after every load

Task 3.2 (banning the unsound whisper-rs functions by lint) was removed on 2026-12-19: `switch-to-transcribe-cpp`
replaces whisper-rs. Task 3.1 is written for any speech engine and lands before that switch.

## 4. Text out

- [x] 4.1 Remove the `xclip`/`xsel` fallback; reconnect arboard's X11 clipboard once per copy (one mutex-held handle; `detail` points to `earful service stop`), pin `arboard = "=3.7.0"`, an Xvfb test that runs in `just check`, and the upstream issue draft; `wl-copy --sensitive` with a retry without it; the clipboard error in `detail`; update `docs/architecture.md` and `add-voice-dictation`'s design
- [x] 4.2 `text::sanitize` in `result.copy`
- [x] 4.3 Remove `WAYLAND_SOCKET` when spawning the service; refuse a `DISPLAY` whose host is not this machine (loopback and Unix sockets allowed)
- [x] 4.4 `clipboard_clear_s` setting (protocol minor, 0 to 86400, default 60); the delay restarts at every copy; clear on X11 while owner; `wl-copy --foreground` killed after the delay and when the service exits, background mode for 0; draft upstream issue for Wayland data-control in the pull request

## 5. Downloads

- [x] 5.1 Keep each install's `ureq::Agent`; `shutdown()` on cancel and on stop
- [x] 5.2 Drop guard in the install thread: remove `running`, decrement `active`, publish `failed` unless `done` or `cancelled` was published
- [x] 5.3 Stall watchdog (64 KiB in 60 s) and `timeout_resolve` of 30 s
- [x] 5.4 Offer only X25519MLKEM768 and X25519; check a real download from `huggingface.co` and `us.aws.cdn.hf.co` with the restricted provider and record it in the pull request; remove `cdn-lfs*.huggingface.co` from `is_hf_host`, its test (to the refused cases) and `add-voice-dictation`'s design

## 6. Fuzzing

- [ ] 6.1 cargo-fuzz crate with targets for `jsonrpc::parse_request` and the `hello` parse; seed corpus; vet its dependencies
- [ ] 6.2 `earful-fuzz` recipe for a short run, and a weekly CI job

## 7. Records

- [ ] 7.1 Correct the notes: alsa's Mozilla chain, data-encoding, wayland-client #950, x11rb-protocol line counts, the aws-lc-sys and aws-lc-rs exemptions, arboard A1 (and the re-audit trigger "any arboard bump: re-check the X11 reset") and wl-clipboard-rs W2, tier 1 notes for tokio, serde_json and rustls, `OPEN_TIMEOUT`, design's OSS-Fuzz claim and FIPS wording
- [ ] 7.2 signal-hook-registry exemption as a delta audit from 1.4.1, data-encoding as a full audit of 2.11.1; both AI-agent, human review pending

## 8. whisper.cpp (removed)

Group 8 (whisper.cpp 1.9.6 through a patched `whisper-rs-sys`) was removed on 2026-12-19: `switch-to-transcribe-cpp`
replaces whisper.cpp with transcribe.cpp. That change also removes task 1.2's bindings check, with whisper-rs-sys,
and its requirement by a `REMOVED` delta. Fallback: if no Earful release ships transcribe.cpp by 2027-03-31, a new change,
`whisper-cpp-fallback-upgrade`, takes up group 8 under the existing whisper-rs and whisper-rs-sys exemptions and
also sets those exemptions' end (`switch-to-transcribe-cpp` task 5.1); this change may be archived by then.

## 9. Change log and archive

- [ ] 9.1 `modules/earful/CHANGELOG.md` entries for the user-visible changes (in each pull request), including: no `xclip`/`xsel`, a remote `DISPLAY` refused, the clipboard clear by default after 60 s (0 keeps it; not on Wayland data-control), and a damaged model shown as not installed
- [ ] 9.2 Archive the change
