# Tasks

## 1. Release build environment

- [ ] 1.1 `AWS_LC_SYS_USE_SYSTEM=0` in `.cargo/config.toml`, `buildEnv` and `nix/earful.nix`; `AWS_LC_SYS_*` and `OPENSSL_*` kept out of the release build; fail on "Auto-detected system-installed AWS-LC"
- [ ] 1.2 `WHISPER_DONT_GENERATE_BINDINGS=1` in `buildEnv` for baseline and v3; fail on a bindings fallback or generation line
- [ ] 1.3 Allowlist instead of denylist in `buildProcessEnv`; `GGML_CCACHE=OFF` and `GIT_CEILING_DIRECTORIES`; test with a stray variable of each kind
- [ ] 1.4 Advisory watch for aws/aws-lc-rs and aws/aws-lc: a script with a test, a recipe, and a weekly workflow that opens an issue

## 2. Local server

- [ ] 2.1 Refuse a first message over 4 KiB before parsing; parse `hello` into a typed struct; cap the token at 64 characters
- [ ] 2.2 Evict the oldest pending connection when the slots are full; `HELLO_TIMEOUT` 500 ms
- [ ] 2.3 Clean device names (`cpal_source.rs`) and client names and versions (`hello`); clean service strings the CLI prints
- [ ] 2.4 Check `earful.lock` before trusting `connection.json`; remove a stale one and start a service

## 3. Whisper

- [ ] 3.1 Check the selected model's SHA-256 before load, cached by file identity; the VAD check uses the same identity
- [ ] 3.2 Ban the unsound whisper-rs functions in `clippy.toml`; wrap `set_abort_callback_safe` once

## 4. Text out

- [ ] 4.1 Remove the `xclip`/`xsel` fallback; `wl-copy --sensitive` with a retry without it
- [ ] 4.2 `text::sanitize` in `result.copy`
- [ ] 4.3 Remove `WAYLAND_SOCKET` when spawning the service; refuse a non-local `DISPLAY`
- [ ] 4.4 `clipboard_clear_s` setting (protocol minor); clear on X11 while owner; `wl-copy --foreground` killed after the delay; draft upstream issue for Wayland data-control in the pull request

## 5. Downloads

- [ ] 5.1 Keep each install's `ureq::Agent`; `shutdown()` on cancel and on stop
- [ ] 5.2 Drop guard in the install thread: remove `running`, decrement `active`, publish `failed`
- [ ] 5.3 Stall watchdog (64 KiB in 60 s) and `timeout_resolve` of 30 s
- [ ] 5.4 Offer only X25519MLKEM768 and X25519

## 6. Fuzzing

- [ ] 6.1 cargo-fuzz crate with targets for `jsonrpc::parse_request` and the `hello` parse; seed corpus; vet its dependencies
- [ ] 6.2 `earful-fuzz` recipe for a short run, and a weekly CI job

## 7. Records

- [ ] 7.1 Correct the notes: alsa's Mozilla chain, data-encoding, wayland-client #950, x11rb-protocol line counts, `OPEN_TIMEOUT`, design's OSS-Fuzz claim and FIPS wording
- [ ] 7.2 signal-hook-registry and data-encoding exemptions as delta audits, AI-agent, human review pending

## 8. whisper.cpp

- [ ] 8.1 Check whether whisper-rs 0.16.0 builds against whisper.cpp 1.9.6's bindings; record the result here
- [ ] 8.2 Patched `whisper-rs-sys` with whisper.cpp v1.9.6 or later, checked against the tag; vet notes for the diff from 1.8.3; `just model-test` passes

## 9. Change log and archive

- [ ] 9.1 `modules/earful/CHANGELOG.md` entries for the user-visible changes (in each pull request)
- [ ] 9.2 Archive the change
