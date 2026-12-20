# Design

## Context

The audit reports (2026-12-19) cover seven dependency families. Each found the crates acceptable and named fixes in
how Earful builds and uses them; the owner approved sixteen of them. This design records how each is done, where
the code showed a report to be wrong or impractical, and the larger trade-offs (the clipboard clear, fuzzing and
the whisper.cpp upgrade). The work lands as one pull request per area, in the order of `tasks.md`.

## Decisions

### 1. The release build sees an allowlist, and pins its C sources
`buildProcessEnv` in `scripts/release.ts` today copies the environment minus a denylist (`CMAKE_*`, `GGML_*`,
`WHISPER_*`, `*FLAGS`). It becomes an allowlist: `PATH`, `HOME`, `TMPDIR`, `TERM`, `LANG`/`LC_ALL`, `USER`,
`PKG_CONFIG_PATH` (alsa-sys), `CARGO_HOME`/`RUSTUP_HOME`, the named `NIX_*` variables the Nix wrappers need and,
for the vulkan build only, `LIBCLANG_PATH` and `BINDGEN_EXTRA_CLANG_ARGS*`; then `buildEnv`. Everything else,
`RUSTC_WRAPPER`, `RUSTFLAGS`, `CC`, `AWS_LC_SYS_*`, `OPENSSL_*` included, is dropped. The exact list is fixed in
the pull request by what a real `just release-dry-run` needs, and a test keeps a stray variable of each kind out.

`NIX_*` is not allowed as a pattern. Nix's cc-wrapper and ld-wrapper add `NIX_CFLAGS_COMPILE`, `NIX_CFLAGS_LINK`,
`NIX_LDFLAGS` and the like to every compile and link, so a stray one does what a stray `CFLAGS` does. The allowlist
names each `NIX_*` variable the dry run needs (the wrappers' role and store variables), and the stray-variable test
includes `NIX_CFLAGS_COMPILE`. If the build turns out to need the dev shell's `NIX_CFLAGS_COMPILE` or `NIX_LDFLAGS`
(include and library paths of its inputs), the release takes them from the flake's own dev environment
(`nix print-dev-env`), not from the calling shell, and the pull request says so.

`buildEnv` adds:

- `AWS_LC_SYS_USE_SYSTEM=0`: aws-lc-sys otherwise links a system AWS-LC it finds through `OPENSSL_DIR` or
  pkg-config, and it looks by default. The same goes into `.cargo/config.toml` as
  `AWS_LC_SYS_USE_SYSTEM = { value = "0", force = true }` (dev and CI builds; plain `[env]` loses to a variable that
  is already set, `force` does not) and into `nix/earful.nix` `env`. The release sets it in `buildEnv` as well, so it
  does not depend on the config file.
- `WHISPER_DONT_GENERATE_BINDINGS=1` for baseline and v3, so libclang, clang and bindgen do not run there. The
  shipped bindings lack the Vulkan functions, so the vulkan build keeps bindgen. It has to be in `buildEnv` because
  the allowlist (like the denylist before it) drops every inherited `WHISPER_*`.
- `GGML_CCACHE=OFF` (ggml would use a `ccache` on `PATH`) and `GIT_CEILING_DIRECTORIES=<target dir>`, so ggml's
  `git rev-parse` stops at the build folder and records `unknown` instead of herdr-voice's commit.

The audit also suggested failing the build when whisper-rs-sys prints that it fell back to bundled bindings, or
when aws-lc-sys prints that it auto-detected a system AWS-LC. Cargo shows a dependency's `cargo:warning` lines only
with `-vv`, so `earfulBuild` reads each build script's saved output in the target folder instead and fails on
"Auto-detected system-installed AWS-LC" or "Unable to generate bindings". With `WHISPER_DONT_GENERATE_BINDINGS`
whisper-rs-sys copies its `src/bindings.rs` without printing anything, so for baseline and v3 the build also checks
that `OUT_DIR/bindings.rs` is byte for byte the crate's `src/bindings.rs`. After the build, `readelf -d` on the
binary must list no `libcrypto` or `libssl`.

### 2. Advisories outside RustSec are checked by a scheduled job
GHSA-xv35-xp83-5wrf (aws-lc-rs) exists only as a GitHub repository advisory, which cargo-deny cannot see. A script
lists `repos/aws/aws-lc-rs/security-advisories` and `repos/aws/aws-lc/security-advisories` and fails when one
affects a version in `modules/earful/Cargo.lock`. For aws/aws-lc, whose advisories name AWS-LC releases rather
than crates, the script maps aws-lc-sys's locked version to the AWS-LC tag it bundles through a table kept next to
the script, which the bump that changes it must update.

- *As a `deps-check` step:* `just check` would need the network and a GitHub token, and would fail offline and
  in forks. Rejected.
- *Chosen:* an `advisory-watch-verify` recipe (the repo's recipe names end in a verb; `advisory-watch` is the noun
  shared with the script, the workflow and the capability), run weekly by a workflow that opens or comments on an issue through
  `scripts/ci-issue.ts`, as the nightly model test does. It also runs on pull requests that change `Cargo.lock`, and
  it stays off `just check`. That pull-request job is not in `required`'s `needs:` (CONTRIBUTING, CI): it needs the
  network and the GitHub API, and a GitHub outage must not block a merge. A failed API call fails the job with the
  API's error, so it reads as an outage, not as a clean result; the scheduled run reports it like any failure.

### 3. The model is checked before every load
A dictation reaches the model file through `session::installed_model`, which calls `Models::checked`; `ready()` (behind
`State.needs`) uses `selected_path`. Both now go through one check, `Models::verified(entry)`: the size must match,
then the SHA-256 must match the catalogue, cached by file identity (device, inode, size, mtime and ctime with
nanoseconds). The voice activity model's check (`vad_verified`, today by size and mtime) moves to the same function.

Where the hash runs:

- `installed_model` is called inside `blocking` (a `spawn_blocking` task) when a dictation starts, so the load path
  hashes there, on a miss.
- `refresh_needs`, `ready` and `list` run on the runtime's threads (`dictation.status`, `config.set`, service start).
  They never hash: they read the cache only. A file not yet checked counts as installed by its size, as today, and
  the load path decides.
- So that the first dictation after a boot does not wait for the hash, the service starts a warm-up on a blocking
  thread at start and after a `config.set` that names a model, which checks the selected model and the voice
  activity model and then refreshes `needs`. An install seeds the cache from its own hash: the download's, taken
  as it arrived, under the identity the file has after its rename, or the hash of a file that was already installed.
- One hash per file at a time: a check takes a per-model lock, then looks at the cache again, so a warm-up and a
  dictation start share one pass over a large file.
- The hash is read from the file whose identity is taken (one `open`, then `fstat`), and kept only if the path still
  names that file afterwards. A read error is not cached as a mismatch: the file is not proven damaged.

The check is tied to the bytes loaded through the engine interface, so every backend inherits it: the resolver
returns each file as a `transcribe::CheckedFile` (its path and the identity that was hashed), carried in `Request`
and `preload`. Before every load (a first load, a reload after the file changed, the voice activity model) the
transcriber calls `CheckedFile::unchanged`, which stats the path and refuses the load (`TranscribeError::Load`,
outcome `error_model`) when the identity differs, without parsing the file; it checks again right after the load
and drops what it loaded on a mismatch. A model rewritten during a dictation is therefore never parsed unchecked,
however long the recording. Loaded contexts stay valid: their bytes are already in memory.

A file that failed its hash counts as not installed everywhere: the resolver refuses it (`error_model` on dictation,
whose message says the model is damaged or changed and to reinstall it), `needs` holds `model` (a mismatch found on
the load path is published at once, not at the next status), and `models.list` reports `installed: false`, so the mod shows it as not installed and offers
the install, which replaces it. The file is left where it is. The protocol does not change; `ModelEntry.installed`
already reads "installed and verified".

The cost is one hash of the model per file identity: about 1–3 s for `medium` on this machine, paid in the warm-up
or, if a dictation starts first, by that dictation. Tests check that a dictation hashes through `installed_model`
(not only `selected_path`), that a second dictation does not hash again, and that a same-size change is caught.

Reading the file into memory and loading it from the buffer would also close the same-user race between check and
load; it doubles peak memory for the load, and a same-user attacker can do worse. Not done.

### 4. Unsound whisper-rs functions are banned by clippy
`clippy.toml` `disallowed-methods` gains `WhisperContext::tokenize`, `FullParams::set_grammar` and `set_start_rule`,
`WhisperContextParameters::dtw_parameters`, `WhisperState::get_segment_unchecked`, `WhisperSegment::get_token_unchecked`
(where they exist in 0.16.0), `WhisperContext::token_to_str`, `token_to_str_lossy` and `token_to_bytes`,
`WhisperVadContext::segments_from_samples` and `segments_from_probabilities`, and `FullParams::set_abort_callback_safe`.
The one call of the last is wrapped in a function that fixes the closure type to `Box<dyn FnMut() -> bool>`, with an
inline `#[expect(clippy::disallowed_methods, reason = ...)]` (ADR 0002). The report's remediation also names the raw
`unsafe` setters (`set_abort_callback`, `set_*_callback` and their `user_data` setters); they are banned too, although
each already needs an `unsafe` block that review sees. The pull request lists the paths clippy actually resolves;
a path that does not exist is a clippy warning, which `lint-check` denies, so the list cannot rot silently.

### 5. The server refuses large or untyped first messages and evicts the oldest pending connection
- A first message over 4 KiB closes the connection with `CloseCode::Size` before it is parsed. The WebSocket limit
  stays 1 MiB, since tokio-tungstenite cannot change its config after the handshake; the check is on the received
  text's length.
- `hello` is parsed with `serde_json::from_str` into a typed `HelloRequest { jsonrpc, id, method, params }` with
  `deny_unknown_fields` at the top level, instead of a `Value`. `params` keeps `HelloParams` from `earful-proto`, so
  the schema does not change. A token longer than 64 characters is refused. What happens after a well-formed
  `hello` stays as it is: a valid token with a protocol version the service does not support still gets the
  version error reply before the close (`HelloFailure::Reply`), so clients can tell the person to update.
- The pending slots become a queue: when all 16 are taken, the oldest pending connection is closed and the new one
  takes its place. A real client completes its handshake and `hello` in milliseconds, so an attacker now needs a
  sustained flood rather than 16 idle sockets.
- `HELLO_TIMEOUT` falls from 2 s to 500 ms, measured from accept to a completed handshake and `hello`. The mod and
  the CLI send `hello` straight after the handshake; the service tests that a client that waits 100 ms before it
  sends `hello` is still accepted.

The audit's peer-UID check (`NETLINK_SOCK_DIAG`) and a Unix-socket transport are later steps, not part of this.

### 6. Names lose their control characters at the source
`text::sanitize` already strips control and bidi characters from dictated text. Device names are cleaned and cut to
200 characters in `audio/cpal_source.rs`, before they enter `Device`, the device list and errors; a device name
comes from the system, so it is cut, not refused. 200 is the `device` setting's own limit, so a saved name still
matches, and a saved name is cleaned the same way before it is compared. Client names and versions from `hello` are cleaned and cut to 64
characters before they become `Session.owner`. They are cut rather than refused (local-server R3 suggests
`config::check_text`, which refuses): refusing would lock out a client over its name, and the mod's name is fixed
and short, so nothing legitimate is lost. The CLI also
cleans every service string it prints in text mode (`owner`, `target_label`, `detail`), since it may talk to an older
or impostor service (decision 9).

### 7. Downloads can always be cancelled
- Each install's `Running` entry holds a `download::Cancel`: the cancel flag and the `ureq::Agent` of the attempt
  in progress (each attempt has its own, since a shutdown is final). `models.cancel` and `cancel_all` (service stop)
  set the flag and call `Agent::shutdown()`, which makes a blocked TLS handshake, response wait or read fail at
  once; a download that starts after the cancel is refused. Resolving and connecting are not interrupted by a
  shutdown, so the request is sent on a thread of its own, and the attempt stops waiting for it within 20 ms of a
  cancel; the thread left behind ends within `timeout_resolve` and `timeout_connect` (30 s each).
- The install thread holds a guard whose `Drop` removes the `running` entry and decrements `active`. When the thread
  ended without publishing how (a panic in ureq, rustls or Earful), it publishes `installed` if the install had
  committed, else deletes the partial file, publishes `failed` and refreshes `State.needs`. So a panic no longer
  leaves a model "downloading", a partial file behind, or the service unable to idle. A panic while the `running`
  lock is held poisons it; the map is changed only by single inserts and removes, so it is always consistent, and
  the lock is taken anyway, so one panic does not stop every later install.
- **Partial files:** a stopping service waits up to 2 s for its cancelled installs to end and delete their partial
  files, and a starting one deletes any `*.partial` left in the models folder (a crash, or a stop that took
  longer).
- **Stall watchdog:** an attempt that receives less than 64 KiB of the file in 60 s is shut down and counts as a
  cut transfer (retried, then failed). The watchdog is a thread beside the read: ureq keeps reading inside one
  `read` call while bytes arrive that are not the file (chunked trailers), so a check between reads would never
  run. `timeout_global` is not used: a large model on a slow link legitimately takes long.
- **The end of the body:** an attempt stops reading once it holds the file's size; the SHA-256 check decides
  whether it is the file, so the last chunk, trailers and the close are not waited for.
- **Retries:** an attempt that brought at least 1 MiB of the file does not count against the four attempts, so the
  budget limits attempts that get nowhere, not a long download over a link that drops now and then.
- **Key exchange:** the crypto provider offers only `X25519MLKEM768` and `X25519`. A TLS 1.3 handshake offering
  only X25519 (`openssl s_client -tls1_3 -groups X25519`, 2026-12-19) succeeded with `huggingface.co`,
  `us.aws.cdn.hf.co` and `cas-bridge.xethub.hf.co`, the hosts the pinned URLs reach. The pull request repeats the
  check with Earful's own client (a download through the restricted provider) before it lands. A server that offers
  neither fails at once, without retries, with "the server doesn't support modern key exchange (X25519MLKEM768 or
  X25519)". P-256 stays out: Hugging Face's hosts all negotiate X25519MLKEM768 today.
- **Allowed hosts:** `cdn-lfs*.huggingface.co` is removed from `is_hf_host`. None of `cdn-lfs`, `cdn-lfs-us-1` or
  `cdn-lfs-eu-1.huggingface.co` resolves any more (2026-12-19), the pinned URLs no longer redirect there, and the
  X25519 check could not cover it, so keeping it would only widen the allowlist (ADR 0005). Its test URL moves to
  the refused cases, and `add-voice-dictation`'s design drops it.

### 8. Clipboard: fewer helpers, a hint everywhere, local displays only
- `xclip` and `xsel` are removed. arboard's X11 backend is pure Rust and needs only the same `DISPLAY`, so they add
  no reach, only a copy without the history hint that outlives Earful. They do add availability in one case:
  arboard's X11 clipboard dies for the life of the process after a lost X connection or a synthetic `DestroyNotify`
  from any X client (text-out A1), and today `xclip` takes over then. Instead, Earful reconnects:
  - arboard keeps one global instance, and its `Drop` tears the global down only when it sees exactly three owners
    (the global, the serving thread and one handle). Once the serving thread has exited, a single handle never
    reaches that, so every `Clipboard::new()` returns the dead instance.
  - When a copy through arboard fails, Earful creates a second handle, drops it while it still holds the first (so
    that `Drop` sees three owners and resets the global), drops the first, and creates a fresh instance, which
    opens a new X connection. Then it tries the copy once more.
  - The retry limit is one reconnect per copy. A copy that still fails reports `clipboard_unavailable`, and the
    next copy tries again (the X server may be back by then).
  - This depends on arboard 3.7.0's private internals (`MIN_OWNERS`, the global, the `strong_count` test). Any
    change to how many owners exist turns the reset into a silent no-op. So:
    - `arboard` is pinned `=3.7.0` in `Cargo.toml`, as cpal is, so neither a lock refresh nor the update bot moves
      it;
    - a test against a real X server (Xvfb in the dev shell) sends the synthetic `DestroyNotify` and checks that
      the next copy works. It runs in `just check` (not ignored), so an arboard bump fails CI instead of shipping
      a reset that does nothing;
    - arboard's re-audit triggers in `supply-chain/config.toml` gain "any arboard bump: re-check the X11 reset";
    - all arboard access goes through the one handle held under `SystemClipboard`'s mutex. Any other live handle
      would make the count 4, and the reset would do nothing;
    - when the retry still fails, `detail` says so and that stopping the service (`earful service stop`) restores
      the clipboard, so the person has a way out even if the reset stops working. The pull request carries the upstream issue
    draft (text-out U1: check `event.window` and `server_generated()`, and reset the global when serving stops).
- `wl-copy` (used when arboard fails on Wayland) gets `--sensitive`. If it exits with an error straight away (a
  wl-copy older than 2.3.0, which does not know the flag), it is run once more without it. That retry carries no
  history hint; it is kept because those versions are still in some distributions, and without it Wayland on GNOME
  would have no clipboard.
- `result.copy` runs `text::sanitize` on the text, for both variants, as the sink and the fallback already do.
- `spawn_service` removes `WAYLAND_SOCKET` from the service's environment: the service never gets a socket passed
  that way, and wayland-client's handling of it is unsound in a threaded process (wayland-rs #950).
- Only a `DISPLAY` on this machine is used. Accepted: `:N` and `:N.S`; `unix:N`, `unix/:N` and an absolute socket
  path; and a loopback host, `localhost:N`, `127.0.0.1:N`, `[::1]:N` or `::1:N`, each also with a `tcp/` prefix and
  a `.S` screen. Loopback stays because `ssh -X` sets `localhost:N`, and that connection goes through the SSH
  tunnel, encrypted; the text reaches the person's own display, which is what they asked for. Any other host
  (`otherhost:0`, `10.0.0.2:0`, `tcp/otherhost:0`) is refused: the X protocol would carry the text there in
  cleartext. Earful then makes no X connection at all (arboard would fall back to X11 by itself), and the delivery
  reports `kept` with `clipboard_unavailable` and the detail "DISPLAY=otherhost:0 is on another host; Earful uses
  only a display on this machine". `result.copy` returns the same message with error `clipboard_unavailable`. Today
  such a setup works, so this is a change people can notice; the CHANGELOG names it.
  The machine's own host name (`myhost:0`) is refused too: it may resolve to a non-loopback address. Not done here:
  the audit's optional check against a squatted abstract socket for `:N` (text-out X1, U4); `:N` keeps using the
  socket the X library picks.
- The clipboard sink and the fallback now put the clipboard error into the outcome's `detail`, so a `kept` is not
  silent about why. A machine with neither a working X11 nor a Wayland clipboard (a bare console, a GNOME Wayland
  without `wl-copy`) keeps getting `kept` / `clipboard_unavailable`, as today, now with the reason in `detail`.

### 9. The CLI checks the lock before trusting `connection.json`
`connect_running` tries a shared, non-blocking `flock` on `earful.lock` first:

- It opens the file without `O_CREAT`, so a probe after a clean stop leaves no stray lock file behind (which would
  break `runtime_is_clear`). A missing lock file means no service.
- It releases the shared lock at once, by closing the file. `connect_or_start` polls `connect_running` every 25 ms,
  and a shared lock still held when a new service calls `try_lock` would make that service exit with `Held`. The
  window that remains (a probe between open and close) makes a starting service exit; `connect_or_start` then
  starts another, so it costs a retry, not a failure.
- If the probe gets the lock, no service holds it, so `connection.json` is stale: `connect_running` removes it and
  reports no service running, instead of connecting to whatever now listens on that port. It still never starts a
  service; the callers that start one today (`connect_or_start`) do so, and status-only commands report that none
  runs.
- If the probe shows a service but the connection is closed before `hello` is answered (a busy service, or one a
  flood keeps evicting the CLI from), `connect_running` tries again every 50 ms for 2 s, then fails with
  `service_unreachable` ("Earful is running but did not accept the connection"). A running service is never
  reported as not running. Mutual authentication in `hello` (the service proving it knows the token) is a protocol change
left for later.

### 10. The clipboard is cleared after a while, only while Earful owns it
Text Earful put on the clipboard is cleared after `clipboard_clear_s` (a new setting, default 300 s; 0 keeps it until
replaced), but only if Earful still owns the selection, so it never wipes what the person copied since. The timer
restarts at every copy, and a clear applies only to the text that started it: text A copied at 0 s and text B at
250 s means B is cleared at 550 s, not at 300 s. `config.set` accepts 0 to 86400 and refuses anything else with
`invalid_config`.

- **Generations under the lock:** each copy gets a generation number when it is made, under the same lock as the
  copy itself, and a clear takes the copy only under that lock and only if the generation is still its own. So a
  clear that comes due while a newer copy is being made (an X round trip, or a reconnect) waits for it and then
  does nothing.
- **One timer:** a single thread holds the newest pending clear and its deadline; a new copy replaces it, as only
  the newest copy's text can still be Earful's. No thread per copy sleeps for up to a day.
- **X11:** Earful keeps one `arboard::Clipboard`. Dropping it after the delay clears the selection only while
  Earful owns it, because the history hint is set (arboard `x11.rs`, `Drop`). The next copy creates a new one.
- **Wayland:** arboard ignores `wait_until` on Wayland, and its `clear()` clears even when another app owns the
  selection; wl-clipboard-rs serves in a thread Earful cannot stop. So with a delay set, Earful tries
  `wl-copy --foreground` first, also on compositors with data-control, and uses arboard only when `wl-copy` fails.
  Without `wl-copy`, data-control's copy is not cleared. The pull request carries draft issues for wl-clipboard-rs
  (a deadline or a cancel handle for the background copy) and arboard (honour `wait_until` on Wayland).
- **`wl-copy`:** with a delay set, it is run with `--foreground` and kept as a child; killing it after the delay ends
  its source, which the compositor drops only if it is still the selection. A `wl-copy` that has already been
  replaced has exited by itself. One that exits successfully within the first 300 ms after reading the text was
  replaced at once (`wl-copy` exits 0 when its selection is cancelled, wl-clipboard 2.3.0): the copy counts as done
  and the next command (without `--sensitive`) is not run, so it cannot overwrite the other app's copy. Only a
  failed exit tries the next one.
- **Ending with the service:** when the service exits (idle, `service.stop`, a signal), it kills the children it
  still holds, and one that a copy still in progress hands over later is killed at once, so the text goes with it
  rather than outliving it: the person chose a clear, and an exit before the delay should not keep the text longer.
  The children's process ids and start times are kept in `clipboard-served` in the runtime folder; a service that
  starts stops those a crashed one left (a matching start time, so a reused process id is never hit). It does so
  only once it holds the instance lock, and a service that never served leaves the file alone, so a second
  `earful serve` that loses the race does not stop the running service's children.
  `PR_SET_PDEATHSIG` would not do: it fires when the spawning thread exits, and tokio's blocking threads exit
  when idle. With `clipboard_clear_s = 0`, `wl-copy` runs in its usual background mode and is not kept, so the text
  stays until replaced, even after the service exits.

The setting is a new `Config` field, a protocol minor version (1.2.0), set with `earful config set`, `config.set` or
the mod's settings ("Clear copied text", with "Keep" for 0). Its description in the schema and in
`earful config set --help` says where it applies. The popup's Copy says when the text is cleared ("Copied ✓ · clears
in 5 min").

- **Older services:** a 1.1 service ignores the key in a patch and replies with its config, so a newer CLI would
  report a delay that was never set. The CLI lists keys a later minor added (`KEYS_SINCE`) and refuses them when the
  service's `hello` protocol lacks them; the mod lists them (`FIELDS_SINCE`) and shows the setting only then.
  `protocol-needs-check` now also reads fields inside a params object (`{ patch: { ... } }`, and a `patch` variable
  the file builds) and the CLI's `KEYS`, and accepts a field above `NEEDED_PROTOCOL` only when it is listed so.
- **Downgrade:** `config.toml` holds the key only when it differs from the default, since 0.1.0-rc.2 refuses a key
  it does not know; a person who set a delay of their own and then downgrades gets rc.2's error naming the key.
- *Alternative: a fixed delay.* Simpler and no protocol change, but text a person means to paste later would
  vanish with no way to keep it. Rejected.
- *Alternative: default 0 (off).* Changes nothing for anyone, but then the privacy gain reaches only people who
  find the setting. The owner chose a clear by default.
- *Alternative: 60 s.* The first choice. The clipboard matters most after an explicit Copy or a failed insert, and
  people often paste a minute or two later in another app; five minutes still stops dictated text being pasted
  somewhere much later and ends background `wl-copy` serving it for good. The review of #77 chose 300 s.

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
builds. So the upgrade lowers risk but is not urgent, and it is done last. It has a deadline: whisper.cpp 1.9.6 or
later by 2027-03-31 or before 0.2.0, whichever comes first.

Options:

- **A vendored copy in the repo** (`modules/earful/vendor/whisper-rs-sys`, `[patch.crates-io]` by path): the 0.15.0
  crate with whisper.cpp replaced by the v1.9.6 tag, checked byte for byte, and bindings regenerated. Reviewable in
  one place, no outside repository, but about 15–20 MB of C and C++ in the repo, and every bump is a large diff.
  The repo's own checks skip `modules/earful/vendor/`: fmt, lint, secrets and docs.
- **A fork on GitHub** referenced by git revision: a small diff here, but a second repository to secure and keep.

With either, cargo-vet treats the patched crate as first-party (a path patch as much as a git one), so
whisper-rs-sys leaves cargo-vet's coverage. Its tier 3 record (ADR 0020: the Rust code, the build script, and the
bundled sources matching the tag) then lives in the notes next to the patch, `modules/earful/vendor/README` for the
vendored copy, and `supply-chain/config.toml` keeps a note pointing there.
- **Waiting for whisper-rs** (Codeberg PR #284 bumps the bindings): no work, but no date.

The pull request first checks whether whisper-rs 0.16.0 compiles against the 1.9.6 bindings unchanged (the
`whisper_full_params` and `whisper_context_params` layouts are what matter). If it does, the vendored copy is the
plan, the files are added in their own commit so review can skip them, and the audit of the diff from 1.8.3 goes
into the vet notes. If whisper-rs itself needs changes, the patch grows into a fork of both crates, and the pull
request stops at a written plan for the owner instead. In that case the whisper.cpp requirement and task group 8
move into a change of their own, carrying the deadline, so that this change can be archived with every
requirement met.

### 13. Records
The supply-chain notes are corrected as the reports say:

- alsa's Mozilla audit chain;
- data-encoding (it decodes the WebSocket key too, not only encodes);
- wayland-client: W1 (#950);
- x11rb-protocol: about 31k of 142k lines compiled, `resource_manager` not compiled;
- aws-lc-sys's exemption note: system detection is on by default, not only redirected by `AWS_LC_SYS_*`;
- aws-lc-rs's exemption note: GHSA-xv35-xp83-5wrf, a repository-only advisory, fixed in the locked version;
- arboard: A1 (the X11 clipboard dies after a synthetic `DestroyNotify`); wl-clipboard-rs: W2 (a reader that never
  reads wedges the serving thread for text over 64 KiB);
- tier 1 notes for the `trusted` entries of tokio and serde_json (local-server condition 3), and for
  `[[trusted.rustls]]`: Mozilla and Bytecode Alliance trust ctz for rustls (ureq B-R2).

Outside `supply-chain/`: the `OPEN_TIMEOUT` comment (cpal's poll timeout, not an open deadline), and in
`add-voice-dictation`'s design the OSS-Fuzz claim (AWS-LC is fuzzed in AWS's own CI; BoringSSL is on OSS-Fuzz), the
FIPS wording (the FIPS branches are validated, not this build), the hello limit and pending connections (line 59:
2 s and "closed at once" become 500 ms and the eviction of decision 5) and the clipboard fallback (line 238: no
`xclip`/`xsel`). `docs/architecture.md` (lines 151 and 260) drops `xclip`/`xsel` likewise.

The signal-hook-registry exemption becomes a delta audit from 1.4.1 (which the Bytecode Alliance audited
`safe-to-deploy`) to 1.4.9. data-encoding has no audited base version to start a delta from, so it gets a full
audit of 2.11.1 (about 2.8k lines, 6 `unsafe` sites). Both are marked as AI-agent audits pending human review, and
go on the owner's audit review page. PR #61 edits the same files, so this lands on top of it.

## Risks / Trade-offs

- **The allowlist may miss a variable a build needs** on some machine. It shows as a failed build, not a bad
  binary; the dry run catches it on this machine and the release workflow's dry run on CI.
- **The model hash costs seconds** once per file. The warm-up pays it at service start; a dictation started in
  the first seconds after a boot waits for it.
- **Removing `xclip`/`xsel` loses a fallback.** After a lost X connection or a synthetic `DestroyNotify`, Earful
  now depends on reconnecting arboard (decision 8). If arboard's internals change in a bump, the reconnect may
  stop working; the Xvfb test catches that, and until it is fixed clipboard deliveries end `kept` with the reason
  in `detail`.
- **A remote `DISPLAY` no longer gets the clipboard.** Someone running Earful on one host with `DISPLAY` pointing at
  another loses the clipboard sink there (`kept`, `clipboard_unavailable`, and the detail). `ssh -X` still works.
- **Eviction lets a flood still slow clients down**, only no longer lock them out with a handful of idle sockets. A
  sustained flood of plain TCP connects can still evict the CLI before its `hello` is answered every time, so
  `earful finish` and `earful cancel` fail (with `service_unreachable` after 2 s of retries, never "not running");
  the mod's hotkey keeps working over its live connection. The real fix is a peer-UID check on accept (local-server
  R2(b), `NETLINK_SOCK_DIAG`), a later step.
- **The clipboard clear changes behaviour for everyone.** Text pasted more than 60 s after the dictation is gone
  where the clear works. It differs by backend: X11 and `wl-copy` clear, Wayland with data-control (KDE, wlroots
  compositors) does not, and the person cannot easily tell which they have. The setting's description and the
  CHANGELOG say so; 0 restores today's behaviour. The setting is not in the mod's settings yet.
- **Fuzzing on a schedule** finds bugs later than on every pull request, but costs no CI time per change.
