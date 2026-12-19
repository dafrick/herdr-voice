# Proposal

## Why

A deep audit of Earful's critical dependencies (2026-12-19: ureq and rustls, aws-lc, whisper-rs, cpal and alsa,
the local server's crates, the clipboard crates, and the build-time crates) found no reason to replace any of them.
It found that how Earful builds and uses them leaves gaps: a release could link a system AWS-LC or run bindgen
that it does not need, a model file is trusted after its download without being checked again, anyone on the
machine can fill the server's pre-`hello` slots, dictated text can stay on the clipboard indefinitely or cross the
network to a remote X display, and a stuck download cannot be cancelled. The owner approved the fixes on
2026-12-19. ADR 0005 asks for limits and validation on every input and for the protocol parser to be fuzzed; ADR
0013 keeps text on the machine; ADR 0020 asks for accurate trust records.

## What Changes

- **Release build environment.** Every build pins AWS-LC to the bundled source (`AWS_LC_SYS_USE_SYSTEM=0`, forced). The
  baseline and v3 builds use whisper-rs-sys's shipped bindings instead of running bindgen. The release build gets
  an environment allowlist instead of a denylist, with `GGML_CCACHE=OFF` and `GIT_CEILING_DIRECTORIES` set.
- **Advisories.** The GitHub repository advisories of aws/aws-lc-rs and aws/aws-lc are checked, since RustSec does
  not carry all of them.
- **Model integrity.** A Whisper model's SHA-256 is checked on the path a dictation takes to the file, on a blocking
  thread, cached by file identity, as the voice activity model already is. A model that fails it is shown as not
  installed. (The lint bans on unsound whisper-rs functions and the move to whisper.cpp 1.9.6 were removed on
  2026-12-19: `switch-to-transcribe-cpp` replaces both crates. If no release ships that switch by 2027-03-31,
  a new change, `whisper-cpp-fallback-upgrade`, takes up the upgrade.)
- **Local server.** A first message over 4 KiB is refused before it is parsed, and `hello` is parsed into a typed
  struct. When the pending slots are full, the oldest pending connection is closed rather than the newest refused,
  and the hello timeout is shorter. The CLI checks the service's lock before trusting `connection.json`.
- **Terminal-safe names.** Device names and client names lose their control characters before they are printed or
  sent.
- **Clipboard.** The `xclip`/`xsel` fallback goes; when arboard's X11 clipboard dies (a lost X connection, or a
  synthetic `DestroyNotify` from another X client), Earful reconnects it instead. `wl-copy` is passed
  `--sensitive`; `result.copy` sanitises its text; the service is started without `WAYLAND_SOCKET`. A `DISPLAY` on
  another host is refused; loopback (`ssh -X`'s `localhost:N`) and Unix-socket displays still work. Clipboard text
  is cleared 60 s after each copy by default, if Earful still owns it (X11 and `wl-copy`; not on Wayland with
  data-control yet); `clipboard_clear_s = 0` keeps it.
- **What people notice.** With `DISPLAY` on another host, clipboard deliveries end `kept` with
  `clipboard_unavailable` and the detail "DISPLAY=… is on another host; Earful uses only a display on this
  machine", where they worked before. Dictated text is gone from the clipboard after 60 s on X11 and `wl-copy`. A
  setup where arboard fails for good and only `xclip`/`xsel` worked now ends `kept`, with the arboard error in
  `detail`.
- **Downloads.** Cancel and stop interrupt a blocked read (`ureq::Agent::shutdown`); a guard always ends an install
  thread's bookkeeping; a stall watchdog and a DNS timeout end a download that makes no progress; TLS offers only
  the X25519MLKEM768 and X25519 key-exchange groups.
- **Fuzzing.** A cargo-fuzz target for Earful's JSON-RPC parser and `hello`, with a short run as a just recipe.
- **Records.** The supply-chain notes the audit found wrong or incomplete are corrected, the signal-hook-registry
  exemption becomes a delta audit and data-encoding's a full audit.

Out of scope: an offline, reproducible release build (issue #66) and process sandboxing.

## Capabilities

### New Capabilities

- `repo/release-build-environment`: what a release build may see from its environment, and which C sources and
  bindings it builds from.
- `repo/advisory-watch`: catching security advisories that RustSec does not carry.
- `earful/model-integrity`: checking a model before the speech engine reads it.
- `earful/connection-limits`: what the server accepts before `hello`, and how the CLI decides a service is real.
- `earful/display-safe-text`: names from devices and clients are printed without control characters.
- `earful/clipboard-privacy`: who can read clipboard text and for how long.
- `earful/download-control`: cancelling, stopping and timing out model downloads, and the TLS groups offered.
- `earful/protocol-fuzzing`: fuzzing the protocol parser.

## Impact

- `scripts/release.ts`, `.cargo/config.toml`, `nix/earful.nix`, `scripts/advisory-watch.ts` and a workflow.
- Earful: `server.rs`, `jsonrpc.rs`, `client.rs`, `cli.rs`, `audio/cpal_source.rs`, `sink/clipboard.rs`,
  `session/mod.rs`, `models/`, `transcribe/whisper.rs`; a `fuzz/` crate.
- Protocol: a config field for the clipboard clear, `clipboard_clear_s` (protocol 1.2.0).
- `modules/earful/supply-chain/`: corrected notes and two audits.
- `openspec/changes/add-voice-dictation/design.md`: the OSS-Fuzz and FIPS wording, the hello limit and pending
  connections, and the clipboard fallback.
- `docs/architecture.md`: the clipboard fallback (`xclip`/`xsel`).
- The dev shell: Xvfb, for the arboard reconnect test.
- `modules/earful/CHANGELOG.md`: the user-visible changes.
