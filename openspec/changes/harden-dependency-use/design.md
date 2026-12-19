# Design

## Context

The audit reports (2026-12-19) cover seven dependency families. Each found the crates acceptable and named fixes in
how Earful builds and uses them; the owner approved sixteen of them. This design records how each is done, where
the code showed a report to be wrong or impractical, and the larger trade-offs (the clipboard clear, fuzzing and
the whisper.cpp upgrade). The work lands as one pull request per area, in the order of `tasks.md`.

## Decisions

### 1. The release build sees an allowlist, and pins its C sources
`buildProcessEnv` in `scripts/release.ts` today copies the environment minus a denylist (`CMAKE_*`, `GGML_*`,
`WHISPER_*`, `*FLAGS`). It becomes an allowlist: `PATH`, `HOME`, `TMPDIR`, `TERM`, `LANG`/`LC_ALL`, `USER`, `NIX_*`
(the Nix compiler wrappers need theirs), `PKG_CONFIG_PATH` (alsa-sys), `CARGO_HOME`/`RUSTUP_HOME` and, for the
vulkan build only, `LIBCLANG_PATH` and `BINDGEN_EXTRA_CLANG_ARGS*`; then `buildEnv`. Everything else, `RUSTC_WRAPPER`,
`RUSTFLAGS`, `CC`, `AWS_LC_SYS_*`, `OPENSSL_*` included, is dropped. The exact list is fixed in the pull request by
what a real `just release-dry-run` needs, and a test keeps a stray variable of each kind out.

`buildEnv` adds:

- `AWS_LC_SYS_USE_SYSTEM=0`: aws-lc-sys otherwise links a system AWS-LC it finds through `OPENSSL_DIR` or
  pkg-config. The same goes into `.cargo/config.toml` `[env]` (dev and CI builds) and `nix/earful.nix` `env`;
  `[env]` does not override a variable that is set, which is why the release sets it itself.
- `WHISPER_DONT_GENERATE_BINDINGS=1` for baseline and v3, so libclang, clang and bindgen do not run there. The
  shipped bindings lack the Vulkan functions, so the vulkan build keeps bindgen. It has to be in `buildEnv` because
  the allowlist (like the denylist before it) drops every inherited `WHISPER_*`.
- `GGML_CCACHE=OFF` (ggml would use a `ccache` on `PATH`) and `GIT_CEILING_DIRECTORIES=<target dir>`, so ggml's
  `git rev-parse` stops at the build folder and records `unknown` instead of herdr-voice's commit.

The audit also suggested failing the build when whisper-rs-sys prints that it fell back to bundled bindings, or
when aws-lc-sys prints that it auto-detected a system AWS-LC. `earfulBuild` already captures the build output, so
it fails on either line.

### 2. Advisories outside RustSec are checked by a scheduled job
GHSA-xv35-xp83-5wrf (aws-lc-rs) exists only as a GitHub repository advisory, which cargo-deny cannot see. A script
lists `repos/aws/aws-lc-rs/security-advisories` and `repos/aws/aws-lc/security-advisories` and fails when one
affects a version in `modules/earful/Cargo.lock`. For aws/aws-lc, whose advisories name AWS-LC releases rather
than crates, the script maps aws-lc-sys's locked version to the AWS-LC tag it bundles through a table kept next to
the script, which the bump that changes it must update.

- *As a `deps-check` step:* `just check` would need the network and a GitHub token, and would fail offline and
  in forks. Rejected.
- *Chosen:* a `advisory-watch` recipe, run weekly by a workflow that opens or comments on an issue through
  `scripts/ci-issue.ts`, as the nightly model test does. It also runs on pull requests that change `Cargo.lock`, and
  it stays off `just check`.

### 3. The model is checked before every load
`Models::selected_path` returns the selected model once its size matches. It now also requires its SHA-256 to
match the catalogue, cached by file identity (device, inode, size, mtime, ctime), as `vad_verified` does for the
voice activity model by size and mtime; the VAD cache moves to the same identity. A mismatch makes the model count
as missing (`needs: model`, `error_model` on dictation), and the file is left where it is: the person may want it,
and `models.install` replaces it. The first check after an install or a boot costs one hash (about 1–3 s for
`medium`); the install itself has just hashed the file, so it seeds the cache. Hashing runs where `selected_path`
is called today, on blocking threads; a test checks it is never called on the runtime's threads.

Reading the file into memory and loading it from the buffer would also close the same-user race between check and
load; it doubles peak memory for the load, and a same-user attacker can do worse. Not done.

### 4. Unsound whisper-rs functions are banned by clippy
`clippy.toml` `disallowed-methods` gains `WhisperContext::tokenize`, `FullParams::set_grammar` and `set_start_rule`,
`WhisperContextParameters::dtw_parameters`, `WhisperState::get_segment_unchecked`, `WhisperSegment::get_token_unchecked`
(where they exist in 0.16.0), `WhisperContext::token_to_str`, `token_to_str_lossy` and `token_to_bytes`,
`WhisperVadContext::segments_from_samples` and `segments_from_probabilities`, and `FullParams::set_abort_callback_safe`.
The one call of the last is wrapped in a function that fixes the closure type to `Box<dyn FnMut() -> bool>`, with an
inline `#[expect(clippy::disallowed_methods, reason = ...)]` (ADR 0002). The pull request lists the paths clippy
actually resolves; a path that does not exist is a clippy warning, which `lint-check` denies, so the list cannot
rot silently.

### 5. The server refuses large or untyped first messages and evicts the oldest pending connection
- A first message over 4 KiB closes the connection with `CloseCode::Size` before it is parsed. The WebSocket limit
  stays 1 MiB, since tokio-tungstenite cannot change its config after the handshake; the check is on the received
  text's length.
- `hello` is parsed with `serde_json::from_str` into a typed `HelloRequest { jsonrpc, id, method, params }` with
  `deny_unknown_fields` at the top level, instead of a `Value`. `params` keeps `HelloParams` from `earful-proto`, so
  the schema does not change. A token longer than 64 characters is refused.
- The pending slots become a queue: when all 16 are taken, the oldest pending connection is closed and the new one
  takes its place. A real client completes its handshake and `hello` in milliseconds, so an attacker now needs a
  sustained flood rather than 16 idle sockets.
- `HELLO_TIMEOUT` falls from 2 s to 500 ms. The mod and the CLI send `hello` straight after the handshake; the
  service tests that a slow but honest client is still accepted within it.

The audit's peer-UID check (`NETLINK_SOCK_DIAG`) and a Unix-socket transport are later steps, not part of this.

### 6. Names lose their control characters at the source
`text::sanitize` already strips control and bidi characters from dictated text. Device names are cleaned (and capped
at 128 characters) in `audio/cpal_source.rs`, before they enter `Device`, the device list and errors. Client names
and versions from `hello` are cleaned and capped at 64 characters before they become `Session.owner`. The CLI also
cleans every service string it prints in text mode (`owner`, `target_label`, `detail`), since it may talk to an older
or impostor service (decision 9).

### 7. Downloads can always be cancelled
- Each install keeps its `ureq::Agent` in its `Running` entry. `models.cancel`, `cancel_all` (service stop) and
  the stall watchdog call `Agent::shutdown()` on a clone, which makes a blocked read fail at once. Resolution and
  connect are not interrupted by it, so `timeout_resolve` is set to 30 s.
- The install thread holds a guard whose `Drop` removes the `running` entry, decrements `active` and publishes
  `failed`, so a panic in ureq, rustls or Earful no longer leaves a model "downloading" and the service unable to
  idle.
- **Stall watchdog:** an attempt that receives less than 64 KiB in 60 s is shut down and counts as a cut transfer
  (retried, then failed). `timeout_global` is not used: a large model on a slow link legitimately takes long.
- **Key exchange:** the crypto provider offers only `X25519MLKEM768` and `X25519`. Both Hugging Face hosts
  (`huggingface.co`, the `*.hf.co` CDN) were checked to accept X25519 before the change.

### 8. Clipboard: fewer helpers, a hint everywhere, local displays only
- `xclip` and `xsel` are removed: arboard's X11 backend is pure Rust and needs only the same `DISPLAY`, so they
  added no reach, only a copy without the history hint that outlives Earful.
- `wl-copy` (used when arboard fails on Wayland) gets `--sensitive`. If it exits with an error straight away (an
  older wl-copy that does not know the flag), it is run once more without it.
- `result.copy` runs `text::sanitize` on the text, for both variants, as the sink and the fallback already do.
- `spawn_service` removes `WAYLAND_SOCKET` from the service's environment: the service never gets a socket passed
  that way, and wayland-client's handling of it is unsound in a threaded process (wayland-rs #950).
- A `DISPLAY` that is not local (`:N`, `:N.S`, `unix:N` or an absolute socket path) makes the X11 clipboard
  unavailable instead of connecting over TCP; `localhost:N` (SSH forwarding) is TCP and refused too. Earful then
  reports `clipboard_unavailable`, and the client can choose another sink.

### 9. The CLI checks the lock before trusting `connection.json`
`connect_running` tries a shared, non-blocking `flock` on `earful.lock` first. If it gets it, no service holds the
lock, so `connection.json` is stale: the CLI removes it and starts a service, instead of connecting to whatever now
listens on that port. Mutual authentication in `hello` (the service proving it knows the token) is a protocol change
left for later.

### 10. The clipboard is cleared after a while, only while Earful owns it
Text Earful put on the clipboard is cleared after `clipboard_clear_s` (a new setting, default 60 s; 0 keeps it until
replaced), but only if Earful still owns the selection, so it never wipes what the person copied since.

- **X11:** Earful keeps one `arboard::Clipboard`. Dropping it after the delay clears the selection only while
  Earful owns it, because the history hint is set (arboard `x11.rs`, `Drop`). The next copy creates a new one.
- **Wayland (data-control):** arboard ignores `wait_until` on Wayland, and its `clear()` clears even when another
  app owns the selection; wl-clipboard-rs serves in a thread Earful cannot stop. So Earful cannot clear safely
  there yet. The pull request carries a draft issue for wl-clipboard-rs (a deadline or a cancel handle for the
  background copy) and arboard (honour `wait_until` on Wayland), and the setting says it applies to X11 and to
  `wl-copy`.
- **`wl-copy`:** run with `--foreground` and kept as a child; killing it after the delay ends its source, which the
  compositor drops only if it is still the selection. A `wl-copy` that has already been replaced has exited.

The setting is a new `Config` field, a protocol minor version, set with `earful config set` or `config.set`. The
mod's settings do not show it in this change.

- *Alternative: a fixed delay.* Simpler and no protocol change, but text a person means to paste later would
  vanish with no way to keep it. Rejected.

### 11. Fuzzing the protocol parser
A cargo-fuzz crate in `modules/earful/fuzz/` (its own workspace, out of the release) with two targets:
`jsonrpc::parse_request` on arbitrary text, and the `hello` parse (decision 5) on arbitrary bytes. `just
earful-fuzz` runs each for a short time from a small seed corpus kept in the repo; CI runs it weekly, not on every
pull request, and a crash fails the run. cargo-fuzz needs a nightly compiler for its sanitizer flags; the pull
request either runs it with `--sanitizer none` on the pinned toolchain or adds a nightly toolchain to the dev
shell, whichever works, and says which. Its dependencies (`libfuzzer-sys`, `arbitrary`) are vetted like any other.

### 12. whisper.cpp 1.9.6 through a patched `whisper-rs-sys`
whisper-rs 0.16.0 and whisper-rs-sys 0.15.0 (2026-03) bundle whisper.cpp 1.8.3, which lacks the fixes for a stack
overflow on a malformed model (fixed in 1.9.x), CVE-2026-110810 (1.9.5) and CVE-2026-17512 (1.9.5). Decision 3 makes
the first two reachable only through a file that changed after its check; the third is not reached in release
builds. So the upgrade lowers risk but is not urgent, and it is done last.

Options:

- **A vendored copy in the repo** (`modules/earful/vendor/whisper-rs-sys`, `[patch.crates-io]` by path): the 0.15.0
  crate with whisper.cpp replaced by the v1.9.6 tag, checked byte for byte, and bindings regenerated. Reviewable in
  one place, no outside repository, but about 15–20 MB of C and C++ in the repo, and every bump is a large diff.
- **A fork on GitHub** referenced by git revision: a small diff here, but a second repository to secure and keep,
  and cargo-vet treats git sources as first-party, so the audit has to live in the notes.
- **Waiting for whisper-rs** (Codeberg PR #284 bumps the bindings): no work, but no date.

The pull request first checks whether whisper-rs 0.16.0 compiles against the 1.9.6 bindings unchanged (the
`whisper_full_params` and `whisper_context_params` layouts are what matter). If it does, the vendored copy is the
plan, the files are added in their own commit so review can skip them, and the audit of the diff from 1.8.3 goes
into the vet notes. If whisper-rs itself needs changes, the patch grows into a fork of both crates, and the pull
request stops at a written plan for the owner instead.

### 13. Records
The supply-chain notes are corrected as the reports say: alsa's Mozilla audit chain, data-encoding (it decodes the
WebSocket key too), wayland-client (#950), the x11rb-protocol line counts (about 31k of 142k lines compiled;
`resource_manager` not compiled), the `OPEN_TIMEOUT` comment (cpal's poll timeout, not an open deadline),
`add-voice-dictation` design's OSS-Fuzz claim (AWS-LC is fuzzed in AWS's own CI; BoringSSL is on OSS-Fuzz) and its
FIPS wording (the FIPS branches are validated, not this build). The signal-hook-registry and data-encoding
exemptions become delta audits, marked as AI-agent audits pending human review. PR #61 edits the same files, so
this lands on top of it.

## Risks / Trade-offs

- **The allowlist may miss a variable a build needs** on some machine. It shows as a failed build, not a bad
  binary; the dry run catches it on this machine and the release workflow's dry run on CI.
- **The model hash costs seconds** on the first dictation after a boot. Acceptable for the guarantee; it can move
  to the preload later.
- **Eviction lets a flood still slow clients down**, only no longer lock them out with a handful of idle sockets.
- **The clipboard clear is not on Wayland data-control** until upstream allows it; the setting says so.
- **Fuzzing on a schedule** finds bugs later than on every pull request, but costs no CI time per change.
