# Design

## Context

`docs/architecture.md` sets the shape: Earful is a UI-agnostic service reached through a local WebSocket and a
CLI (ADR 0009); herdr-voice is a mod that uses both. This design covers the decisions specific to this first
change. Constraints from herdr-app: mods run JavaScript with no DOM, Node or `setTimeout`; they can run programs
(`exec`, 30 s default), open TCP connections and WebSockets (not Unix sockets), show toasts, receive key and palette commands, and edit personal layouts.
Key bindings fire on press only. herdr-core has no non-submitting paste method; `hc send` and `terminal.send`
press Enter.

## Goals / Non-Goals

**Goals:** first dictation in under a minute after installing the mod; second and later dictations deliver
in about 2 s for 30 s of speech with `base` on a laptop CPU [TO MEASURE]; nothing ever submitted; zero cost while
idle; a protocol a second UI can use without changes.

**Non-Goals:** other platforms, other UIs, streaming, pause, cleanup, history, analytics (later changes).

## Decisions

### 1. One binary, CLI and service
`earful` is the CLI; `earful serve` is the service. CLI commands read `connection.json` and connect to the WebSocket;
if no service answers and the command needs one, they spawn `earful serve --detach` (output discarded) and retry
for up to 10 s (a service starts in under 2 s; the margin keeps a busy machine from reporting a failure while the
service still comes up), stopping at once when the service they spawned exits with an error; `--detach` makes the service call `setsid` first, so it has no controlling terminal. The
service takes `flock` on `earful.lock` in the runtime folder before it listens; a second instance exits at once.
Once listening on `127.0.0.1:0`, it writes `connection.json` (`{url, token, pid}`, 0600) atomically. Idle exit after
10 minutes with no session, closing any connections (ADR 0007). WebSocket server: `tokio-tungstenite`, which checks
`Host` and `Origin` in its handshake callback (ADR 0009). Messages are capped at 1 MiB (`max_message_size`), and
`hello` compares the token in constant time. Both ends (`server::ws_config`, which the CLI's client uses too) set
every tungstenite limit explicitly: messages and frames at 1 MiB in, a 128 KiB write buffer and at most 2 MiB
buffered out (`max_write_buffer_size`, which tungstenite leaves unbounded). Each message to a client is flushed
before the next, and the whole send of one message may take at most 10 s (`WRITE_TIMEOUT`): a client that has not
taken in all of a message 10 s after its send began is disconnected and its buffers freed. That includes a client
that reads, but too slowly (under about 100 KiB/s for a 1 MiB message; results are a few KiB, and the text and
outcome survive in `last.json` and the state for `result.last` and `dictation.status`), so a stuck or hostile
client holds at most the kernel's socket buffers and one message, never a growing queue (events it missed are
dropped by the hub's broadcast, which keeps only the newest).

Details of the service shell (tasks 2.1–2.4):

- **Runtime folder.** `$XDG_RUNTIME_DIR/earful`, created 0700 inside an existing `XDG_RUNTIME_DIR`. An existing
  folder must be a real folder owned by this user with mode 0700; anything else is refused (`runtime_dir_unsafe`),
  never repaired. When `XDG_RUNTIME_DIR` is unset or does not exist, commands fail with `no_runtime_dir`; Earful
  never creates it and has no fallback to `/tmp`.
- **Lock.** The lock file is removed on stop; a starter that locked a file just unlinked notices (inode check) and
  tries again. A new `earful serve` that finds the lock held by a service with a `connection.json` exits 0 at once
  (`{"running": true, "started": false}`): the service the caller wanted is running. Held without the file means
  starting or stopping, so it waits up to 2 s for the lock. The CLI also starts a new service while it waits, when
  the one it started exited and there is still no connection file. Together these close the window in which a
  stopping service has removed its file but still holds the lock.
- **Stop order.** On stop, idle exit or SIGTERM/SIGINT the service removes `connection.json`, closes every
  connection (close code 1001, waiting at most 1 s), then removes the lock and exits 0. A client that sees its
  connection close finds no connection file.
- **Handshake.** `Host` must be exactly one header with `127.0.0.1:<port>` (not `localhost`), against DNS
  rebinding. An `Origin` must match an entry of `clients.allowed_origins`, ignoring ASCII case; `null` is refused
  unless listed. A refused handshake gets HTTP 403.
- **Limits.** The handshake and `hello` must complete within 500 ms of accept, and the first message may be at most
  4 KiB (harden-dependency-use). At most 16 connections may be before `hello`; a 17th closes the oldest of them.
  Clients past `hello` have their own 64 slots (a 65th `hello` gets close code 1013), so
  sockets that never prove the token cannot push out clients that did. A connection before `hello` is dropped as
  soon as the service starts stopping.
- **`hello`.** A first message that is not a `hello` request with the right token closes the connection without a
  reply (close code 1008). With the right token but a protocol the service does not speak, the reply is
  `protocol_too_old` or `protocol_too_new`, then the connection closes. The token is checked before the
  protocol, so nobody learns the version without it. Versions are `MAJOR.MINOR[.PATCH]`; patch is not compared.
  A second `hello` on a connection is an invalid request (-32600). A request with `"id": null` is a request (JSON-RPC
  2.0) and gets a reply with a null id; only a missing `id` makes a notification.
- **Methods not built yet** (those whose engines come with later tasks) answer the standard -32601 with the message
  "`<method>` is not implemented in this Earful build yet". No protocol code fits "not in this build", and adding
  one would be a schema change; -32601 is what clients already handle for methods a service lacks. Until the sinks
  land, `hello` reports no `sinks`.
- **Events.** Each connection sends `event.state` at most every 250 ms: a change goes out at once when the last
  one is older, otherwise when 250 ms have passed, with the state as it is then. The gap counts from when the last
  one went out. One exception: when the service stops, the last state goes out at once, before the connection
  closes. Nothing is sent while nothing changes, and subscribing sends nothing until the next change (call
  `dictation.status` for the current state).
  Level, model and result events are dropped for a connection that falls 64 behind. `event.result` goes only to
  the connection the engine names.
- **Config.** `config.toml` is read once at start (`idle_exit_s`, `clients.allowed_origins`); a file that does not
  parse stops `earful serve` with an error naming it. Validation and `config.set` are task 3.1.
- **CLI.** `earful service stop` waits up to 1 s for the service to close; if a dictation keeps it running it
  says the service stops once that finishes. With no service running it succeeds and starts nothing, so the
  `--now` teardown is safe to repeat. `earful status` and the bare `earful` report `running: false` when no service
  answers (a stale connection file counts as not running) and never take the lock. A service that answers but
  refuses `hello` with `protocol_too_old` or `protocol_too_new` is reported as that error (exit 1, ADR 0010), never
  as "not running", and no second service is started.

### 2. Protocol types first
`earful-proto` defines every request, reply, event and outcome code as Rust types with `serde` and `schemars`.
`just schema-gen` writes `modules/earful/schema/earful.openrpc.json`; CI fails on drift. The CLI's `--json` output is the
same JSON as the protocol replies.

### 3. Session engine as a state machine
States `idle → recording → transcribing → delivering → idle`, plus `error`. Cancel is allowed in every active
state; a cancel during transcription drops the result when inference returns. The model loads on a blocking
thread as soon as recording starts, so a cold load overlaps with speech, and stays loaded until the service exits.

### 4. Audio capture with cpal, kept in memory
`cpal` (ALSA backend) records the default input as mono f32, resampled to 16 kHz with `rubato` when needed, into a
`Vec<f32>` (5 minutes ≈ 19 MB). Never written to disk. The capture callback also computes RMS per 100 ms window
for `event.level`.

### 5. Whisper through whisper-rs
whisper.cpp statically linked; vocabulary becomes the initial prompt; features `vulkan` and `cuda` for GPU builds.
The `vulkan` feature links `libvulkan.so.1` (whisper-rs 0.16), so a release tarball carries two binaries: `earful`
(CPU, the entry point) and `libexec/earful-vulkan`. Before loading a model, `earful serve` probes the loader with
`dlopen` and a device check in a child process; if both work it execs `earful-vulkan serve`, else it stays on CPU
and reports the backend in `hello`. This keeps ADR 0017's one download and optional loader. The same start-up choice picks between a baseline
and an x86-64-v3 CPU build on x86_64 (decision 18, "CPU level").
Silence: an energy gate before inference, then whisper's no-speech probability. Each kind of model runs on its own
worker thread, fed by the pipeline (13).

### 6. Models: fixed, checksummed catalogue
Compiled-in list (tiny, base, small, medium, plus `.en`) with Hugging Face URLs and SHA-256. Download over HTTPS
(`ureq` + `rustls`) to `.partial`, verify, rename into `$XDG_DATA_HOME/earful/models/`. Progress only as
`event.models` (no state files).

- **Source.** The official whisper.cpp GGML files, `huggingface.co/ggerganov/whisper.cpp/resolve/<commit>/ggml-<id>.bin`,
  pinned to one commit so a URL always names the same bytes. Sizes and SHA-256 are the Git LFS ids Hugging Face's
  API reports for that commit; `tiny`, `tiny.en`, `base` and `base.en` were also downloaded and hashed. A new
  commit or model is a code change.
- **TLS.** rustls with the aws-lc-rs provider cut to its TLS 1.3 suites, so nothing older is negotiated, and
  X25519MLKEM768 first (ADR 0005; `harden-dependency-use` leaves X25519 as the only other group); Mozilla's roots
  from `webpki-roots`. ureq over reqwest for its small tree.
- **Hosts.** Redirects are followed by hand (at most 5), and every URL, the first and each redirect, must be
  `https://` on the default port to `huggingface.co` or `*.hf.co`, with no user name (`harden-dependency-use`
  dropped `cdn-lfs*.huggingface.co`, which no longer resolves).
  As of 2026-12 the pinned URLs answer 302 to `us.aws.cdn.hf.co` (signed, short-lived), so each attempt starts
  again at `huggingface.co`. Plain HTTP to `127.0.0.1` exists only in `test-mode` builds, for the fixture server.
- **Proxies.** Downloads honour an HTTP CONNECT proxy from the environment, in ureq's order: the first of
  `ALL_PROXY`, `HTTPS_PROXY` and `HTTP_PROXY` (each before its lowercase form) that parses and is `http://` or
  `https://`, minus the hosts in `NO_PROXY` (`download::proxy_from`). `HTTP_PROXY` serves the HTTPS downloads too,
  unlike curl. This build has no SOCKS, and ureq itself would pick a SOCKS `ALL_PROXY` over an HTTP `HTTPS_PROXY`
  and then connect directly (only a `log::warn!` that nothing shows): Earful skips SOCKS proxies, and when only
  SOCKS proxies are set the download fails naming the variable, never going direct. Networks that allow the internet only through a proxy need it for the one-time model
  download, the only network use (ADR 0013), so it is kept rather than turned off. A proxy carries only the
  connection: TLS runs end to end to the model's host, so the proxy sees the host name but not the paths or contents, and
  every URL, the first and each redirect, is checked against the rules above before anything is sent. When a
  download uses a proxy (one was chosen and `NO_PROXY` does not exempt the model's host), the service logs `downloading <file> through the proxy <host>:<port>` on stderr, never
  the user name or password the variable may hold. Tests use a fake CONNECT proxy (`tests/fixture_proxy`), from
  the environment through the binary and with redirects in process.
- **Why aws-lc-rs.** ring has no X25519MLKEM768, which ADR 0005 asks for, and the Rust-only providers are young.
  aws-lc-rs and aws-lc-sys are maintained by AWS's cryptography team (`aws/aws-lc-rs`), are rustls's default
  provider, and are under ISC/Apache-2.0 with the OpenSSL-derived and MIT/BSD parts `deny.toml` allows. AWS-LC
  is a BoringSSL fork, fuzzed in AWS's own CI (libFuzzer and cryptofuzz; BoringSSL, its origin, is on OSS-Fuzz,
  AWS-LC is not), has parts formally verified (s2n-bignum, SAW proofs of its AES-GCM, SHA-2 and other
  primitives), and has FIPS 140-3 validated branches (AWS-LC-FIPS, built by aws-lc-fips-sys; not the aws-lc-sys
  build Earful uses). cargo-deny reports no open
  advisory. On x86_64 and aarch64 Linux it builds through `cc` from pregenerated sources, with no CMake and no
  bindgen (checked in the build output; the `cmake` crate is only its fallback builder, for FIPS and unusual
  targets). The cost is about 2 million lines of C and assembly, and extra compile time on clean and CI builds.
- **Install.** `models.install` returns at once; a thread per model downloads, hashing at the end. A cut transfer
  is tried four times in all (1, 2, 4 s apart). It resumes with `Range: bytes=N-` and `If-Range` set to the first
  response's ETag (or Last-Modified), so a changed file comes back whole (200) and starts again. A 206 must start at
  N and its `Content-Range` total, like a 200's `Content-Length`, must be the catalogue's size. A wrong start
  starts again; a wrong total fails. More bytes than the catalogue's size stop it (`failed`). A partial file left by
  an earlier run, whose source is unknown, is started again. A complete file whose SHA-256 differs is deleted. Any
  failure ends with `failed`, a `detail`, and no partial file.
- **Commit.** Once verified, the install waits until no dictation is active. Then, holding the lock of the
  installs in progress and the hub's state lock, it renames the file into place (0644) and selects the model.
  Installing an installed model first checks its SHA-256 (`verifying`): a match only selects it, a damaged file is
  deleted and downloaded again. Installing one that is downloading does nothing more. Listing and starts never hash a Whisper model (a few seconds for the large ones).
- **Voice activity model.** The catalogue also holds a companion: Silero VAD v6.2.0 (`ggml-org/whisper-vad` at
  `9ffd54a`, MIT, 885 kB, design 18), whose URL, SHA-256 and size are public constants in `models::catalogue`
  for the transcriber. Every Whisper install first fetches it the same way (`.partial`, SHA-256, rename) when it
  is missing or corrupt; it sends no progress of its own, and its failure fails the install. Being small, the
  file is hashed whenever its size or modification time changes, so a corrupt one counts as missing.
  `models.list` shows it last with `companion: true`; it cannot be selected. `models.install` of its id installs
  it alone; `models.remove` deletes it (not during a dictation). `Models::vad_path()` is what the transcriber
  loads. A usable model, for `State.needs` and the start check (`error_model`), is the selected Whisper model
  plus this file.
- **Progress.** `downloading` with `received_bytes`, at most every 250 ms, then `verifying` with every byte in,
  then `installed`, `cancelled` or `failed`. Installing an installed model starts with `verifying`; a file that
  does not match is deleted (once no dictation is active) and the install goes on with `downloading`, so a failed
  download leaves the model not installed. A file that cannot be read, or a damaged one that cannot be deleted,
  ends the install `failed` with that reason, and the file stays.
- **Cancel.** `models.cancel` stops an install up to its commit: `{cancelled: true}`, then state `cancelled` and
  the partial file deleted, nothing selected. After the commit it answers `{cancelled: false}` and the install ends
  `installed`, so the answer and the outcome always agree. `models.remove` only deletes. It is refused (`busy`)
  while the model downloads, and for the selected model while a dictation is active. Stopping the service cancels
  every install that has not committed. An install counts as activity, so the idle exit waits.
- **Installed** means the file is under its final name with the catalogue's size; only verified files get that
  name, so listing does not hash.
- **Needs.** `State.needs` holds `model` while the selected model, or the voice activity model, is missing or
  (for the latter) corrupt. It is recomputed at start,
  after `config.set`, install and remove, and at each `dictation.status`, so a file deleted by hand is noticed.

### 7. herdr-terminal sink through `hc connect` and a framed attach
Spawn `hc connect`, `hello {framed: true}`, `terminal.get` for the size, `terminal.attach` at that size with no
history, read the first paint for the latest `CSI ?2004h/l`, send the sanitised text as one DATA frame (wrapped in
`ESC[200~ … ESC[201~` when enabled), confirm with a following RPC round trip, CLOSE. Never FOCUS, RESIZE or CR.
Behind cargo feature `sink-herdr`, on in release builds. We ask upstream for `terminal.paste`; if it lands it
replaces this path.

As built (`crates/earful/src/sink/`):

- **Interface.** `Sink::check(target)` at start returns `target_not_found`, `sink_unavailable` (no `hc` to run)
  or invalid params (no target, or one that is not a terminal id and machine name); `Sink::deliver(text, opts)`
  always returns a `Delivery`, never an error. Sinks block on other processes with timeouts of a few seconds,
  so the session runs them on a blocking thread. `Sinks` lists this build's sinks for `hello` and answers
  `sink_unavailable` for the rest.
- **No `send` yet.** Protocol 1.0.0 has no "send" (decision 17), so `DeliverOptions` has no send flag:
  `add-send-immediately` adds it with its protocol field. Until then no code path can press Enter, and a
  fallback never could (it only copies).
- **Targets are ids.** `terminal` must be a herdr terminal id (`t`, a digit 1-9, then herdr's id symbols
  `0-9 b-z` without vowels and `l`; at most 16), never a name: herdr names are unique only among live terminals
  and are reused, so a name could reach another program. `machine` is 1-32 of `a-z 0-9 . _ -` starting with a
  letter or digit, and `machine/terminal` inside `terminal` is refused. `Target::is_valid` in earful-proto holds
  the rule, the schema states it (decision 17).
- **No core is started.** Every `hc` command starts a herdr-core when none runs, and a core started during a
  delivery could resume or replace the target's program under the same id. So before running `hc` the sink
  connects to the core's socket, found by herdr-core's rules: `HC_SOCKET`, else `socket` in
  `$XDG_CONFIG_HOME/herdr-core/config.toml`, else `<session>.sock` (`HC_SESSION` or `default`) in
  `$XDG_RUNTIME_DIR/herdr-core/`, in `/run/user/<uid>/herdr-core/`, or in the session's state folder. Nothing
  listening is `target_not_found` at start and `target_gone` (so the clipboard) at delivery. A core that stops
  between that check and `hc connect` would still be started again; the window is a few milliseconds.
- **Text.** Sanitising turns each carriage return (alone or before a newline) and U+2028 and U+2029 into a
  newline, and drops every other control character but newline and tab (C0, DEL, C1) and the bidirectional
  controls U+202A-U+202E and U+2066-U+2069. The 64 KiB limit counts the sanitised UTF-8. Typed (no bracketed
  paste) text also turns tabs into spaces, as a typed tab would complete in a shell. Text is never typed in
  pieces: one DATA frame.
- **Paste mode.** The last `CSI ? … 2004 h/l` (also inside combined modes such as `?1049;2004h`) in the first
  paint, what follows within 50 ms, and, read again right before the write, whatever else has arrived by then.
  A terminal that never set it counts as off. The first paint of herdr-core 0.1.23 resets modes (`?2004l`)
  before restoring them, so only the last one counts. A window remains: a program that turns bracketed paste
  off after that last read (a command that starts reading a line just then) gets the text typed with its line
  breaks, which act as Enter there. It is the time a frame takes through herdr-core; only herdr-core's
  `terminal.paste` (task 8.3) closes it.
- **Reasons.** No `hc`, no core, a terminal not found, finished or on an unknown machine, and a stream that
  closes before the write are `target_gone`; an attach refused for another reason, no first paint within 3 s,
  and a write that fails or blocks over 5 s (`hc` is killed) are `insert_failed`. Every one falls back to the
  clipboard (`fallback_copied`), or `kept` when that fails too. Once the text is written, a confirming
  `terminal.get` that fails or finds the terminal gone gives `inserted` with note `unconfirmed`, not a
  fallback: the text is most likely in the terminal, and copying would not take it back.
- **Bounded.** Every call and read has a deadline; writes go through a thread and fail after 5 s. While a call
  waits, at most 256 stream frames (1 MiB) are kept; the rest are dropped (only output after the write can
  pile up there, and the sink does not read it).
- **Remote terminals.** `{terminal: "t7", machine: "box"}` is herdr-core's address `box/t7`; the same steps run
  through the local core, and the text crosses herdr's link to that machine, which the person set up (ADR 0013).
- **`hc`.** `hc` from PATH with Earful's environment, so it reaches the core of the herdr session that started
  Earful, plus `HERDR_TELEMETRY=0` and `DO_NOT_TRACK=1`.
- **Clipboard.** `arboard` (Wayland data-control, else X11), kept for the service's life because a Linux
  clipboard is served by the program that set it; then `wl-copy` (Wayland) if installed, which serves from its
  own process; else `clipboard_unavailable`. (`harden-dependency-use` removed `xclip` / `xsel`, refuses an X11
  display on another host, and adds `wl-copy --sensitive` and a timed clear.) What `arboard` set is gone when
  the service exits (idle exit), unless a clipboard manager took it. Copied text is sanitised like inserted text.
  For ADR 0013, `arboard` copies carry `x-kde-passwordManagerHint` (`secret`), the common Linux sign for
  clipboard managers to keep a copy out of their history; `wl-copy` gets `--sensitive`, the same hint, where it
  knows it (wl-clipboard 2.3 and later), so only an older `wl-copy` copies without it. The clipboard stays on the machine either way.
- **Tests.** Unit tests use a fake clipboard and a fake terminal transport, and fake `hc` scripts for the
  write timeout and hello. `tests/herdr_sink.rs` runs isolated real herdr-cores (own `HC_SESSION`, `HOME` and
  XDG folders, cleared environment, under `/tmp` when the temp folder is too long for a socket path): a fake
  agent with and without bracketed paste (exact bytes, no CR, no SIGWINCH, same size), exactly 64 KiB as one
  paste and one byte more falling back, bash with and without bracketed paste (nothing runs), a killed
  terminal, unknown targets and names, no core running (none is started), and a second core joined as machine
  `box`. They need `hc` and a bash with readline; they skip without them, except in CI.

### 8. Configuration and last result
Earful is the only writer of `config.toml`; clients use `config.set`, which validates and writes atomically and is
refused while a dictation is active.

- **Validation**, with the error naming the setting as `field: message` (`invalid_config`'s `detail`, and the CLI
  message): `model` in the catalogue; `language` `auto` or an ISO 639-1 code Whisper knows; `vocabulary` at most
  100 terms of 1–80 characters; `rules` at most 100, `from` 1–80 and `to` 0–200 characters; `limit_s` 1–1800;
  `idle_exit_s` 1–86400; `device` 1–200 characters; `clients.allowed_origins` at most 32 `http(s)://host[:port]`
  origins (`http` or `https`, a DNS name of non-empty labels, an IPv4 address or a bracketed IPv6 address, and an
  optional port from 1 to 65535, nothing after it). Text holds no control characters. A key the file may not hold
  (`limit = 60`, `[client]`, `rules[0].too`) is an error naming it, so a typo is not lost. `config.set` patches stay
  lenient, as the protocol says clients may send fields a service does not know. A file that fails validation
  stops `earful serve` with that message.
- **Writing.** A temporary file in the same folder (0600, folder 0700), synced, renamed over `config.toml`, the
  folder synced.
- **Busy.** A dictation is active while `State.sessions` lists it; the session engine drives that, so the config
  and model code need no other hook. `busy` names the first session's owner and target label. `config.set`, the
  install's commit and removing the selected model check and act under the hub's state lock (`Hub::while_idle`), so
  no session can be added between the check and the write; the session engine adds its session and reads the
  config it starts with in one `Hub::update_state` (decision 19), so a dictation starts with the old settings or
  the new, never a mix.
- **Live.** The server, the installer and the session engine read the config from one store, so a change applies to
  the next dictation, the next handshake (`allowed_origins`) and the idle timer without a restart.
- **CLI.** `earful config set KEY=VALUE...`: a value is TOML when it parses as one, otherwise text.
  `--dry-run` reads the file, applies and validates the change, and writes nothing; it does not start the service. The last result (raw, final, target, outcome) lives in
`$XDG_RUNTIME_DIR/earful/last.json` (0600), so it survives idle exit and disappears at logout.

### 9. Mod ↔ Earful
The mod runs `earful service connect --json` with `exec` to get `{url, token}`, opens the WebSocket with
`WebSocket.connect(url)`, sends `hello` with the token and subscribes to `state` and `level` events. It reads them
in a loop of `socket.read()`, which waits without a timer. When the service exits it closes the connection; the mod
shows idle and connects again on the next press. Other actions use the same connection; setup and install use short
CLI commands. Before the first command it resolves the binary:
PATH first if `earful version --json` reports a protocol with the same major and at least the minor the mod needs, else
`$XDG_DATA_HOME/earful/bin/current/earful`, else setup.

### 10. One-click install from the mod
`modules/herdr-voice/mod/earful.lock.json` lists `{version, protocol, assets: {linux-x86_64: {url,
sha256}, linux-aarch64: …}}`. Setup downloads with `exec curl -fL` to a temp file, checks it with `sha256sum`,
unpacks it into `$XDG_DATA_HOME/earful/bin/<version>/`, runs `earful version --json` there to confirm, and only then
points the `bin/current` link at that folder (`docs/architecture.md`). Updates install the next version beside it
and move the link. No root, no PATH change.

When the copy in Earful's data folder is older than the lock's `version` (semver order, so 0.1.0-rc.1 < 0.1.0-rc.2
< 0.1.0), it is still used: its protocol fits, so nothing goes wrong, and an update must never stand between the
person and a dictation (ADR 0016, `add-earful-updates`). `resolveEarful` marks it `outdated`; the mic shows no badge.
Setup's Earful step counts as done and shows "Update Earful" beside it (U), and so do the settings, which is where
people who finished setup with an earlier release look. The update asks rather than running by itself, as an install
downloads and is one click everywhere else; doing it in the background, with a rollback, is `add-earful-updates`.
After the install, `earful service stop --json` asks the old service to stop once its dictations end, and the mod
connects again. It compares the version the service reports in `hello` with the installed one: while the old one
still serves, it says the new one takes over when the current dictation ends (or, when the stop failed, when the old
one next goes idle); once the new one answers, it says it was updated. A failed update leaves the old copy current
and offers Retry. A data copy newer than the lock (an older mod put back) is used as it is: its protocol already
fits, and going back could lose fixes and files the newer one wrote. An `earful` on PATH that fits is used whatever
its version; the mod never replaces it. The data folder is Earful's, so the mod cannot tell who installed its copy;
it only ever moves `current` forward and keeps the old folder, and whether the mod installed it is left to
`add-earful-updates` (`hello.install`).

### 11. The inline mic and its placement
A floating block over the layout's tab node, `"edge": "bottom", "align": "end"`. Idle: a 28 px mic. Active:
`× [meter] ■`. Width and bar heights animate with `.transition`; the spinner uses `svg(ring).spin(900)`. The meter
re-renders only on `event.level` (10 Hz while recording) and stops while `window()?.visible` is false.
mod.json uses `"place": "none"`. "Add the mic" reads `layout()`, adds the floating entry to the single tab node and
calls `layout.set`. herdr-app's built-in layouts reject structural edits and are restored at start, so on those the
mod runs `layout.clone {name, as: "<name>-mic"}` first, then `layout.set` on the copy. "Remove the mic" reverses it.

Copies and commands (decided for task 7.7): herdr delivers `<mod>.<command>` only to shown copies, and to every
one of them. So exactly one placed copy always exists: the visible mic, or, for "Skip, use the key", a hidden
zero-size copy (rendering nothing, notifying through `notify()`). Of the copies that run (two windows, a mic and
a popup), a single copy acts on each command: copies elect it through the mod's shared state with a lease the leader
renews while it runs, and the others ignore `toggle`, `cancel` and `popup`, so no command starts twice. Leadership
follows the work: while a dictation is under way, the copy that started it acts on its toggle and cancel; while
idle, the copy in the window that has the focus acts (herdr's `window().active`; among several there, the one
holding the leader lease, else the lowest id), else the leader. A dictation whose copy is gone (its lease ran out)
is finished, not dropped, by the next copy that acts, so its text is still delivered to its own target.

- *Rejected: editing `layouts/main.json` directly*: herdr-app restores built-in layouts and moves edits to
  `<name>-edited`.
- *Rejected: a bottom pane header*: a pane has one header, and the default layout uses it for `sheet-pane`.
- *Rejected: a docked bar*: rejected in review in favour of the inline mic.

### 12. Control sizes, states and notifications
Three sizes (minimal, small, expanded) and a notification form, one floating block whose width and content
animate through herdr-app's `.transition`. Messages show in the control, where the person is looking; `notify()` is
only the fallback when the control is not on screen. The control shows "Starting" until Earful reports `recording`,
which it does only once audio frames arrive; the model may still be loading then, and audio is kept meanwhile.

### 13. Pipeline-ready engine
The engine is built as stages (capture → segment → transcribe → replace → deliver) over bounded channels, passing
`{session_id, seq, payload}` messages, with sessions as a list in the protocol. This change runs one segment per
recording and one session at a time; later changes add pause marks, a processing queue and, possibly, chunked
transcription without touching the protocol (ADR 0015).

### 14. Microphone choice
Config `device = "system"` resolves the default at every start, so following the desktop's default needs nothing.
A named device falls back to the default when missing (note `device_fallback`). `devices.list` feeds the popup's
picker; a device test (`devices.monitor`, decision 17) gives a live level per device.

### 15. Practice dictation in setup
The last setup step runs a real dictation with sink `return`, so nothing is typed anywhere, and coaches each state
of the control as it appears. The person starts and finishes it with the real mic and the real key, so the practice
teaches what they will do later (owner feedback on rc.1). A flat level for 4 s opens the microphone picker.

### 16. Testing with test mode and real models
Unit tests and journeys use Earful's `test-mode` (ADR 0018): scripted transcription, no model. That cannot show a
model, audio or inference failure, so a separate suite in `modules/earful/tests/models/` runs the real backend
with real models on recorded speech (`just model-test`, tooling from `add-repo-foundation` design 2h):

- English and German fixtures, each with a word error rate limit per model; vocabulary hints; silence; a
  recording longer than one chunk.
- Failure modes: a missing, corrupt and wrong-checksum model; a download cut off and resumed; the microphone lost
  mid-recording (fake device); cancel during transcription; the service killed during transcription.
- The smallest model that shows each behaviour (`tiny`, `base`), checksummed and cached.
- Too slow for every pull request: CI runs it nightly, on pull requests touching the paths in
  `tests/models/PATHS`, and on demand; it is not part of `just check`.

### 17. Protocol 1.0.0 readings
Where `docs/architecture.md` §4 leaves room, protocol 1.0.0 (in `earful-proto`) reads it as follows:

- **Only what this change needs.** Session states are `starting`, `recording`, `transcribing` and `delivering`
  (the dictation-session spec); `paused`, `cleaning`, `Session.send`, `dictation.finish {send}`, outcomes `sent`
  and `kept_paused_timeout`, note `cleanup_skipped`, copy variant `original` and reasons `queue_full` and
  `timeout` arrive with their changes as minor versions, as their proposals say. `features` is empty in 1.0.0.
- **`result.clear`** is a method (the "Clear" scenario and task 5.3), although the architecture's table omits it.
- **`hello`** returns `{service_version, protocol, features, sinks, backend}`: `sinks` from the earful-service
  spec, `backend` (`cpu` or `vulkan`) from decision 5.
- **Errors** are JSON-RPC errors with a fixed number per code (1001–1011) and `data: ErrorData`, whose `code` names
  it: `protocol_too_old`, `protocol_too_new`, `busy` (with `owner` and `target_label`), `session_not_found`,
  `target_not_found`, `sink_unavailable`, `error_model` (start without a model), `no_result`,
  `clipboard_unavailable` (`result.copy`), `model_not_found`, `invalid_config`. Malformed messages use the standard
  JSON-RPC codes.
- **Outcomes** are `{id, code, reason?, detail?, notes, at}`; `reason` is one of `target_gone`, `insert_failed`,
  `too_large`, `clipboard_unavailable`; `detail` is human-readable (the device for `error_mic`) and never
  transcript text. Notes are `{code, reason?}`; besides the architecture's, note `unconfirmed` says a paste was written but herdr-core did not confirm it (decision 7). `Delivery` (from `result.deliver`) is `{code, reason?, notes}`.
  `Result` is called `DictationResult` in the schema: `{id, text, raw, sink, target?, outcome}`.
- **Targets.** `Target.terminal` is a herdr terminal id (pattern `^t[1-9][0-9bcdfghjkmnpqrstvwxyz]*$`, at most
  16) and `Target.machine` a machine name (`^[a-z0-9][a-z0-9._-]*$`, 1-32), both in the schema, so names and
  `machine/terminal` in `terminal` are refused (decision 7). These, and note `unconfirmed`, were added to 1.0.0
  before its first release, so the version stays 1.0.0.
- **Unknown values.** Every enum the service sends (session state, outcome code, reason, note code, need, model
  progress state, sink, backend, error code) decodes a value it does not know as `Unknown` in Rust, and the
  TypeScript client passes such values through; code that switches on them needs a default branch. This is what
  lets later changes add values as minor versions. `Unknown` is not part of the wire format or the schema. Enums
  only clients send (`Topic`, `CopyVariant`) stay strict, so the service refuses what it does not know. For the
  same reason `compat-check` counts a new enum value as minor, but any other new `anyOf`/`oneOf` variant in a
  reply or event as major.
- **Shapes.** Optional fields are left out, never sent as null, and the schema does not allow null for them;
  `State.last_outcome` is always sent, null before the first dictation; `Session.target_label` is always a string (a terminal, `clipboard` or the client).
  Times are RFC 3339 strings. `event.level` carries exactly 8 levels.
- **Config** is `{model, language, vocabulary, rules, limit_s, device, idle_exit_s, clients: {allowed_origins}}`;
  `config.set` takes `{patch}` with any of these. A patch has its own types, optional at every depth
  (`ClientsPatch`), so later settings are additions and a nested key can be changed alone.
- **Own type per method.** Each method's params and result is its own type (`DictationFinishParams`, not a shared
  `{id}`), so adding a field to one does not rename the others in generated clients.
- **Connection loss.** The TypeScript client reports a closed connection (`onClose`, `closed`) and does not
  reconnect: the port and token change at every start, so the caller fetches them again.
- **Device tests.** `devices.monitor {devices?}` → `{test_id}` tests input devices, for setup's "We can't hear you"
  (spec "Guided first dictation") and any client's microphone picker (decision 14): Earful opens them (every listed device
  when `devices` is left out, at most 8; an empty list is invalid params; a name it does not list is reported
  `not found` and never opened, as the audio backend would fall back to the default) and sends `event.devices`
  (topic `devices`, which the client subscribes to first) `{test_id, devices: [{name, levels, detail?}], ended}`
  ten times a second, only to the connection that asked. The id tells a replaced test's last events from the new
  test's; all of a test's events come before those of the test that replaces it. `levels` are eight, as in
  `event.level`; `detail` says why a device cannot be tested (`not found`, or the open error). One test runs at a
  time, calls are serialized (no device is opened by two tests) and a new call, from any client, replaces it. It
  ends on `devices.unmonitor` (`{}` → `{}`), when its connection closes, when a dictation starts (the start ends
  it before opening the microphone, and ignores a failure while closing it, so the engine is never left busy) or
  after 60 s, closing every device and leaving the engine's slot; the last event has `ended: true` and all levels
  0. Devices open one after another, so a dictation that starts during a test waits for the device being opened
  (follow-up: open them side by side). `event.state` does not show a running test. While a dictation is active it is refused with `busy`. Samples go only into the
  level meter and are dropped (ADR 0013): no audio is kept or sent. Added to 1.0.0 before its first release, so
  the version stays 1.0.0, like the targets and note `unconfirmed` above.
- **Models.** `models.install` returns at once; progress and the end (`installed`, `cancelled`, or `failed` with
  `detail`) come as `event.models`. `models.cancel {id}` → `{cancelled}` stops a download; `models.remove` only
  deletes, is refused with `busy` while the model downloads, and succeeds for a model that is not installed. `ModelEntry.companion` marks
  the voice activity model. All three were settled before 1.0.0 was released, so they are part of 1.0.0.
- **1.1.0.** Earful 0.1.0-rc.1 shipped protocol 1.0.0, so later changes bump it (ADR 0010). 1.1.0 promises the
  owner `event.result` before the `event.state` in which its dictation has ended, and corrects the descriptions of
  model install states and `models.cancel` for the check of an installed model. Clients ask in `hello` for what
  they need, not what they were built from (`NEEDED_PROTOCOL`: 1.0 for the CLI, the mod and the TypeScript client),
  so a newer CLI or mod still reaches a running rc.1 service (tested against the published binary); the mod
  accepts either order.

### 18. Engine readings (tasks 4.1–4.4, 9.0)
Where decisions 4, 5 and 16 leave room, the engine reads them as follows:

- **Sources.** Capture takes any `AudioSource`: the cpal microphone, or in tests and `test-mode` a WAV file or
  silence (paced in real time). The cpal callback only converts samples to f32 and mixes channels down to mono,
  into a lock-free ring buffer; a capture worker thread drains it every 10 ms, resamples to 16 kHz with rubato's
  FFT resampler and keeps the recording as 16-bit samples (5 minutes ≈ 9.6 MB, as `docs/architecture.md` §5
  says, rather than f32). The device's default config is used, whatever its format, rate and channels. The worker
  owns the open device, so it releases the microphone itself whenever it stops.
- **Levels.** Each `event.level` carries the levels of the last eight 100 ms windows of resampled audio, oldest
  first, so the meter scrolls and shows the last 0.8 s. A level is the window's RMS on a decibel scale from
  −60 dBFS (0) to 0 dBFS (1). Windows are counted in audio time, but events are at least 85 ms apart, so a backlog
  of audio never sends more than 12 a second; the newest series wins.
- **Device loss.** cpal errors that end the stream (device not available, stream invalidated) mark the device
  lost. Others (xruns, ALSA backend errors, route changes), which cpal survives, are counted, and the count is
  logged at the end. A device that delivers nothing for 1 s after its first audio also counts as lost: behind
  PipeWire or PulseAudio an unplugged USB mic often goes quiet rather than failing. Either way capture keeps what
  it has and reports it once, so the session finishes with `mic_lost`.
- **First audio and pace** (rc.1 trial). The 1 s watch starts with the first audio, as a Bluetooth headset
  switching profile, a source waking from suspend-on-idle or a loaded machine can take over a second to send it.
  The first audio gets 8 s (HFP and mSBC negotiation can be slow; too long only keeps `starting` longer, which
  the person can cancel), and `earful start` waits 15 s (a pending release, the first audio and the open), so it reports the
  failure itself. A device that sends
  none by then fails capture (`error_mic`, detail `<device> (it sent no audio)`). A device more than 2 s ahead of
  the clock since it opened, within 3 s of its first audio, fails capture too (`<device> (it isn't a working
  microphone)`): ALSA's `null` gets there within milliseconds, before it can fill the limit. Later, running ahead
  (a device whose real rate is not the one it reports) only stops the recording, as the limit does, so a long
  dictation is never lost to the check. `null` is not listed or opened, also as the default (then `error_no_mic`);
  a configured one falls back to the default.
- **Stopping capture.** The worker checks for a stop between every block it drains, so `finish` returns at once
  even when audio arrives faster than it drains. A cancel, while recording or while capture finishes, ends the
  session at once and leaves the device to close on a blocking thread, which `Inner.releasing` tracks. The next
  dictation (in `starting`) and device test wait for it up to 5 s; past that they fail, saying the microphone is
  still being released, rather than open it twice (ADR 0015: one microphone). As nothing opens the microphone
  while a release is pending, a release that never ends holds one thread, not one per cancel. A device test checks
  again under the session lock before it opens. At exit, `earful serve` waits at most 3 s for blocking tasks
  (`shutdown_timeout`), so a stuck release cannot keep it from stopping.
- **Failures and limits.** A capture error (the resampler) releases the device, sends a failure event and makes
  `finish` fail (`error_mic`). Samples dropped because the worker fell behind are counted and the count logged.
  Capture keeps at most the recording limit plus 5 s, whatever the session does, then reports that it is full.
- **Energy gate.** 30 ms frames; the floor is the 10th percentile of their RMS. A frame is sound above −50 dBFS
  and 10 dB above the floor; at least four sound frames (120 ms), three of them in a row (a syllable), or the
  recording is `no_speech` without running the model. The floor makes steady hiss, hum and fan noise silence; the
  run rule does the same for clicks, typing and knocks. Trade-off: speech passes down to about 5 dB SNR in steady
  noise (tested), because its loud syllables still stand 10 dB above that noise; speech quieter than the noise
  around it is lost, and noise that changes as fast as speech passes the gate. The gate is the cheap first stage:
  what it stops needs no model at all.
- **Voice activity.** What passes the gate goes to Silero VAD, run by whisper.cpp's own VAD (whisper-rs 0.16
  `WhisperVadContext`, so no new crate and no ONNX runtime; ADR 0014). It gives a speech probability per 32 ms frame.
  Speech is a run of frames at or above 0.35 that has one at or above 0.5 (Silero's hysteresis) and lasts at least 192
  ms (a short "yes"). No such run is `no_speech`, decided without loading Whisper. Otherwise Whisper hears only the
  span from 1 s before the first run to 0.5 s after the last: leading and trailing noise, where Whisper invents most
  words, is cut, while pauses between words stay. A shorter lead-in (200 ms) made `tiny` mishear the first words of
  speech in noise more often. The model is `ggml-silero-v6.2.0.bin` (MIT, 885 kB, from `ggml-org/whisper-vad` pinned
  to a commit, SHA-256 checked), kept loaded with the Whisper model, on one CPU thread: about 4 s for a 5-minute
  recording, read in 30 s chunks so a cancel stops it between chunks. whisper.cpp restarts the model's state with each
  chunk, so each chunk rereads the last 512 ms of the one before and drops those probabilities: a word across the
  boundary is neither split nor lost (tested). It is looked for next to the Whisper model, which is the models folder
  `Models` installs it into with every Whisper model (decision 6's companion; `WhisperTranscriber::with_vad_model`
  takes `Models::vad_path()` instead). Its file, URL, SHA-256 and size come from the catalogue;
  `tests/models/models.json` repeats them for `just model-test`, and a unit test keeps the two the same. A usable
  model is Whisper and VAD, so a missing VAD file fails the request as a model load error (`error_model`) naming it,
  never a silent fall back to the gate alone. The gate alone decides only when a request asks for no VAD model
  (`Vad::Off`), which only a test build does, for a catalogue without a VAD entry (`ModelFiles.vad` is `None`); a
  release build refuses such a start with `error_model`, and a test checks that `Catalogue::builtin` never resolves
  without its VAD file. Its size is checked on load: a truncated or other file fails the same way, saying to install a
  model again, and the next request tries afresh, so the reinstall (which `Models` triggers for a missing or corrupt
  companion, checking its SHA-256) repairs it. The service reports the companion's state through `Models`
  (`models.list` `installed`, `State.needs`); `WhisperTranscriber::vad_status` gives the same from the transcriber's
  side. Measured with synthetic signals and the LibriVox fixture (`tests/models/`): silence, hiss and 50 Hz hum stay
  below 0.07; noise bursts, fast typing and door knocks, which all pass the gate, stay below 0.26; speech reaches 1.0
  also at 5 dB and 0 dB SNR in white noise. Recorded noise (task 9.0a, `fixtures/SOURCES.md`), which all passes the
  gate: fast typing peaks at 0.38 and a room with a fan at 0.03, while a cough (0.64) and a lip smack (0.70) pass 0.5
  but are shorter than 192 ms, so all are `no_speech`; a longer cough or a laugh is the nearest miss. Not covered:
  music, a TV or other people talking (which is speech, and is transcribed), whispered speech, and words shorter
  than 192 ms on their own, which are lost.
- **No-speech probability.** A segment is dropped when its no-speech probability is above 0.6 and its mean token
  log probability below −1 (OpenAI's rule, which whisper.cpp also applies per window), or when its text is only
  an annotation (`[BLANK_AUDIO]`, `(music)`, `*…*`) or punctuation. No text left is `no_speech`. This is the
  last stage and a weak one: whisper.cpp 1.8 reads that probability after the language and task tokens, not at
  the start token, so it stays near 0 even for noise (with `tiny`, noise bursts became "Thank you." before the
  VAD stage), and it only catches what the VAD let through.
- **Whisper.** One worker thread owns the context and its state and keeps the last model loaded; jobs run in
  order. A panic in a job is caught, the model dropped and loaded again by the next request; a worker that dies
  anyway is replaced. Each request carries a cancel token, checked through whisper's abort callback, so a cancel
  (or dropping the transcriber) stops inference within a step and returns "cancelled". whisper.cpp 1.8 polls the
  callback after each encoder and decoder step, not inside the encoder's graph, so a cancel waits for the running
  step: at most one encoder pass, with tiny about 0.1-0.3 s on an idle 8-core machine but seconds on a loaded one
  (tested: the callback stops a 5-minute recording at its first step; the time is only logged). Larger models on
  the CPU take longer per pass. whisper-rs 0.16's `set_abort_callback_safe` reads its stored box back as the
  closure's own type, so it is sound only with a `Box<dyn FnMut() -> bool>` closure, which is what Earful passes; it
  also never frees it. Each inference that reaches Whisper leaks three allocations (two boxes and the closure) and
  one count each of two `Arc`s, so the transcriber's shared state is never freed: an estimated 60–80 bytes per
  dictation, one per inference, nothing for recordings the gate or VAD ends. Its `set_language` and
  `set_initial_prompt` leak too: each copies its string into a `CString` it never frees. Built per request, that
  was the language (one 32-byte allocation) and the whole vocabulary prompt (up to 100 terms of 80 characters:
  about 8 KiB in ASCII, up to 32 KiB in other scripts) per dictation that reaches Whisper. The worker therefore
  builds the decoding settings once per language and vocabulary and clones them for each request (a clone copies
  the pointers; nothing frees what they point to), so these leak once per change of language or vocabulary
  (or a replaced worker), not per dictation; `param_builds` counts the builds and the model test checks the reuse. The VAD model comes with the request
  (`Vad::File` with `Models::vad_path()` from the session, `Vad::Off` in test builds for a catalogue without one),
  else from the transcriber (`Vad::Own`). Greedy decoding with `best_of` 5 for temperature fallback, up to 8
  threads, no context carried between windows, non-speech tokens
  suppressed. English-only models always get `en`. whisper.cpp's logging is routed away, since it can print
  transcript fragments. Tuning (beam search, audio context) waits for the model tests.
- **Vocabulary prompt.** The terms, with control characters (NUL included) turned into spaces, blanks and repeats
  dropped, at most 100 of 80 characters, joined as `term, term, term.`.
- **Replacement rules.** One left-to-right pass; at each word start the longest `from` wins, the earlier rule
  among equally long ones. Letters match ignoring case (per character, so `ß` does not match `SS`), any
  whitespace matches any whitespace, and `'`, `’` and `ʼ` match each other. Letters, digits and `_` are word
  characters, and so is an apostrophe between two of them (`code's` is one word; a quote mark is not part of
  one). A rule that starts or ends with punctuation needs no word boundary on that side. Replaced text is not
  searched again.
- **Test scripts** (9.0). A JSON *test script* names the audio (`silence` or a WAV file, and what happens at its
  end: silence, stop or a lost microphone; or several named `devices`, each a steady tone at a level, for device
  tests and the device fallback), how long the microphone takes to open (`open_delay_ms`, so `starting` can be
  shown) and the transcription results in order (text, no speech or error, each with a delay that a cancel cuts
  short). The format is versioned and part of Earful's published interface; it is documented on `Script` in
  `crates/earful/src/transcribe/script.rs`, and Earful's CONTRIBUTING.md points there. How `earful serve` is given a script, and its refusal in release builds, belong to the
  service.
- **CPU level.** On x86_64 a ggml built for the x86-64 baseline is about ten times slower than one built for
  x86-64-v3 (AVX2, FMA, F16C): `tiny` on 4 s of speech takes 10.6 s against 1.1 s on 8 cores. Development and CI
  builds use x86-64-v3 (`GGML_*` in the root `.cargo/config.toml`). Release tarballs carry both a baseline and a
  v3 build, and the entry point picks one at start from the CPU's features, as it picks the Vulkan build
  (decision 5). So there is still one download (ADR 0017), and a CPU without AVX2 never crashes on an illegal
  instruction. The release build passes `GGML_AVX2=OFF` and the others for the baseline variant, since `[env]`
  does not override variables already set (task 8.5).
- **Real-model tests.** `tests/models/` is a Cargo test target of the `earful` crate, skipped unless
  `EARFUL_MODEL_TEST=1`. The models (`tiny`, `base` and the Silero VAD) are downloaded once per process into a file
  of their own and renamed into the cache. Fixtures are CC0 or public-domain recordings (`fixtures/SOURCES.md`):
  LibriVox speech in English and German, with the poem's text as the reference for the word error rate, and
  recorded noise; the measured rates are next to their limits in `accuracy.rs`. The service's tests run each
  outcome once scripted and once with Whisper on the same recorded audio, and require the same outcome code, notes
  and result (ADR 0018); they need the `test-mode` feature, which `just model-test` turns on.
- **Damaged models.** A damaged model of the right size counts as installed until `models.install` checks it
  (decision 6), so a dictation with it ends `error_model`, or, damaged in the weights, still loads and hears
  badly: whisper.cpp has no checksum. The worker reloads a model whose file changed (device, inode and change
  and modification times, not only the path, taken before the load), so a reinstall, which renames a new file
  over it, takes effect at the next dictation; a failed load is reported once for that file only.

### 19. Session readings (tasks 5.1–5.4, 9.0)
Where decisions 3, 8, 13 and 16 leave room, the session engine (`crates/earful/src/session/`) reads them as
follows:

- **One task per session.** `dictation.start` checks, registers the session as `starting` and returns its id at
  once; a task then opens the microphone, records, transcribes, applies the rules and delivers, each stage on a
  blocking thread, and ends with one state change that removes the session and sets `last_outcome`. Clients reach
  the task through a command channel (finish, cancel), so a stage swap (chunking, a queue) does not touch the
  server. The engine owns `active` and the hub's `sessions`; config's `busy` (task 3.1) reads the latter.
- **Start checks, in order.** A `limit_s` outside 1–1800 is invalid params, and the config's limit is clamped to
  that range, so a recording never keeps more than 30 minutes of audio (about 58 MB of i16, decision 4's memory
  cap; task 3.1 validates the same range); the config is read at every start, so a change applies to the next
  dictation; a session already active is `busy` (owner = the
  `hello` client name, `target_label` = the terminal, `machine/terminal`, `clipboard`, or the client for
  `return`); the sink and target (`sink_unavailable`, `target_not_found`, invalid params without a target); no
  installed model is `error_model`. Nothing records when a check fails. Microphone errors come after the reply:
  the session ends at once with `error_no_mic`, or `error_mic` with the device name as `detail`, and what the
  device did when that helps (it sent no audio, it isn't a working microphone, it is still being released).
- **States.** `starting` until the capture's first audio, then `recording`; the model's preload starts with the
  session, so loading overlaps with speech. `finish` from any client sets `transcribing` before the capture is
  stopped; the microphone is released before transcription runs. `delivering` while the sink runs. A finish while
  transcribing changes nothing; a cancel while delivering is too late and changes nothing, and both calls succeed
  (the protocol reply is `{}`); `earful cancel` waits for the session to end and says when it was too late.
  A session id that is not active (ended, or never started) is `session_not_found`.
- **Limit and countdown.** The engine checks the recorded time every 50 ms and finishes at the limit, as a manual
  finish would; capture's own cap (limit + 5 s, `Full`) is a backstop that finishes too. In the last 30 seconds
  `Session.recorded_ms` in `event.state` advances once a second (whole seconds), so a client shows the remaining
  `limit_ms − recorded_ms` without a timer; before that it changes only with the state, and
  `dictation.status` returns the live value.
- **Outcomes.** Cancel (also `service.stop --now`) → `cancelled`, nothing kept; no speech → `no_speech`;
  transcription errors → `error_model` with the error as `detail` (never transcript text); a capture failure
  during recording → `error_mic` with the device; a lost microphone finishes the session with note `mic_lost`; a
  named device missing → note `device_fallback`. Delivered outcomes are the sink's `Delivery` with these notes.
- **Last result.** Every dictation that produced text (any delivered outcome, `kept` included) replaces
  `last.json`: the `DictationResult`, written 0600 to a temporary file, synced and renamed, before `event.result`
  goes to the owning connection and the session ends. A connection sends the results already published before
  each `event.state`, also when the service stops, so the owner always gets the result before the state that ends
  its session, even when it sees both at once (tested). Cancelled, no-speech and failed dictations leave the
  previous result. `result.copy`, `result.deliver` and `result.clear` work on it; an `id` other than its own is
  `no_result`. `result.deliver` with the dictation's own sink and no target uses its original target; it does not
  change `last.json`. `earful last` reads the file directly when no service runs, so it never starts one.
- **Stopping.** `service.stop --now` and SIGTERM, SIGINT or SIGHUP cancel the active session and wait up to 2 s
  for it to end before connections close; a session task that is dropped anyway (the runtime going) cancels its
  transcription, so inference stops at its next step instead of holding up the exit. A connection that closes
  because the service stops first sends its pending `event.state` and the `event.result` already published for
  it, so clients see the `cancelled` outcome, and `service.stop` waiting for a `return` dictation still hands the
  text over.
- **Model.** A start needs a usable model: the selected Whisper model and, when the catalogue has one, the voice
  activity model installed (`Models::selected_path`, `Models::vad_path`; the same rule as `needs: model`),
  else `error_model`. The model is found on a blocking thread before the state lock (file checks, and the voice
  activity model's hash once per change); the session is then added and its config read in one
  `Hub::update_state`, which only compares the model setting with the one the file was found for (a change in
  between is `error_model`, start again), the lock `config.set`
  checks and writes under (decision 8, "Busy"), so a dictation never starts with a mix of old and new settings.
  Test mode's scripted transcriber needs no model, so any selected model counts; `needs` still reflects the
  models folder.
- **Sinks.** The engine uses `sink::Sinks` (decision 7): the start check and every delivery run on a blocking
  thread; `hello` reports `Sinks::available()`; `result.copy` uses the same clipboard. A sink that is missing or fails outright
  at delivery ends the dictation `error_internal` with the sink named in `detail`, and the text is kept as the last
  result, as for every ending without delivery (ADR 0012). A panic in code that holds the text (a sink
  delivering, the clipboard) is caught and logged only as "sink X panicked", never with its message, which could
  hold the text (ADR 0013).
- **Test mode.** `earful serve --test-script <file>` exists only with the `test-mode` feature; without it clap
  rejects the flag (exit 2). The script also gives a microphone that is missing or fails to open, and a clipboard
  that writes a file or is unavailable (documented on `Script` in `crates/earful/src/transcribe/script.rs`). `just release-features-check`
  runs `cargo tree` on the release feature sets and fails when `test-mode` or `hound` is in one.

### 20. Mod readings (tasks 7.1–7.5, 10.1, 10.3)
Where decisions 9, 11 and 12 leave room, the mod (`modules/herdr-voice/mod/`) reads them as follows:

- **Client.** Earful's TypeScript client cannot run in a mod: herdr's `WebSocket` is read with `read()` in a loop,
  not events, and mods are plain JavaScript. The mod has its own small JSON-RPC client (`mod/lib/rpc.js`); the
  tables it checks calls against (method names and required params, event topics, error numbers, enum values) are
  generated from the schema into `mod/lib/protocol.js` (`just mod-protocol-gen`), and `mod-protocol-check` fails
  when they are stale. Only the JSON-RPC framing is hand-written.
- **Binary.** At start the mic runs `earful version --json` on PATH, then on
  `$XDG_DATA_HOME/earful/bin/current/earful` (the folder comes from `sh -c`, since a mod cannot read its
  environment); the first whose protocol has our major and at least our minor wins. None is the setup badge
  (`install`), only unfitting ones `update`; clicking the mic then opens the popup's setup section, a placeholder
  until task 7.6. A `protocol_too_old` or `protocol_too_new` from `hello` does the same, with the message naming
  the versions (ADR 0010; updating is `add-earful-updates`).
- **Values from the schema.** Every outcome code, note, reason, session state, sink, error code, event and topic
  the mod names is looked up in the generated tables when `mod/lib/known.js` loads, so one renamed in the schema
  fails the mod's tests and `herdr-app check`.
- **Timeouts.** Opening the WebSocket, `hello`, the subscription, the first status and `dictation.start` each give
  up after 10 s: the mic closes the connection, returns to idle and says "Couldn't start Earful" (also for any
  other failure to start). The URL from `earful service connect` must be `ws://127.0.0.1:<port>/` or
  `ws://[::1]:<port>/` before the token is sent.
- **Connection.** Opened on the first press (key, click, palette, or the popup), kept while the service runs; the
  mic subscribes to `state`, `level` and `result`. When it closes, a dictation of ours is shown as lost ("Dictation
  lost · Earful stopped") and the mic returns to idle; the next press connects again. Nothing runs while idle.
  The popup opens its own connection while it is open.
- **Toggle.** Start uses sink `herdr-terminal` and `focused().terminal` (split into `machine` and `terminal` for
  `machine/tN`). While our dictation records, the key or palette in another terminal shows "Busy · in
  <pane>" (spec: "Busy · in A") and changes nothing; in its own terminal, or a click on ■, it finishes. A key press
  while still starting cancels, in any terminal (nothing was said yet). While transcribing, a press in its own
  terminal does nothing, and in another one shows "Busy · in <pane>" (the canvas: "Only transcribing? Busy too");
  × on that Busy only closes it, since the text already spoken is kept. Someone else's session (from `event.state`, or a `busy` reply) shows "Busy · in
  <pane>" from its `target_label`, or "Busy · <label or owner>" when that is no terminal; × cancels it.
- **Control.** One floating block, 32 px high: minimal 40 px (mic, check, crossed-out mic, with a 7 px badge dot: setup in
  the accent colour, kept in the warning colour, error in the error colour); small (110–200 px, an icon and a word: "Starting"
  with a pulsing mic, "Transcribing" with a spinning ring, "Discarded", "Busy · in <pane>"; × appears on hover
  while starting or transcribing); expanded (200 px: × · eight bars · ■, plus the remaining seconds in the warning colour in the
  last 30 s); a note (a warning icon or a coloured dot, one line, at most one action button; a click anywhere on it
  runs the action). Width animates over 200 ms with
  `.transition("width")`; widths are estimated from the text length. The meter's eight 4 px bars are the eight
  levels of each `event.level` (the last 0.8 s, design 18), 3–16 px high, with a 90 ms height transition; it redraws at
  most 12 times a second (a level that comes too soon gets one trailing redraw) and not while `window().visible`
  is false.
- **Timed forms.** The check mark stays 2 s, "Discarded" 1.5 s, busy 4 s, notes 6 s and 2 s more while hovered,
  each ended by one `cx.timer.after`. A start or a new outcome replaces the form shown.
- **Outcome messages.** `inserted` → check mark; `cancelled` → "Discarded"; `no_speech` → "Didn't hear anything"
  (a note rather than "Discarded", since the person should know why nothing came); `fallback_copied` → the
  warning "Copied to clipboard" with Insert into the focused terminal, whatever the reason (ADR 0012: the reason is
  shown on request, with the last result in the popup); `kept` →
  "Couldn't copy · text kept" with Show and the kept badge; `error_no_mic` → the crossed-out mic, whose click shows
  "No microphone found" with "Choose microphone"; `error_mic` → "Couldn't use <device>" with "Choose microphone";
  `error_model` → "Couldn't transcribe" with Show; anything unknown → "Dictation failed" with Show. A successful
  insert shows the check mark, except: note `device_fallback` shows "Using <device>" with Change (spec "Picked
  device missing"; the device is the session's), and `joined_lines` the info note "Joined into one line" with no
  action (spec "Lines joined"). Other notes (`mic_lost`, `unconfirmed`) show nothing more than the
  check mark, as the spec has a successful insert notify nothing else. "Show", "Choose microphone" and "Change"
  open the popup.
- **Notifications.** Messages show in the control. A copy with `props.hidden` ("Skip, use the key", "Remove the
  mic") draws the control while it has something to say and nothing otherwise (decision 22), so `notify()` is not
  used.
- **Popup.** `openOverlay({kind: "popup"})` of the same mod with `props.view = "popup"` (380 × 560): the last
  result (with why it was not inserted, for a fallback or a kept result; Copy, Copy without replacements, Insert
  again to its first target, Clear), then microphone (a list of "System default" and `devices.list`, each with
  live bars from a device test while the list is open, as in setup's "We can't hear you"; a pick is saved at
  once), model (the installed ones), language, the toggle key as `keys.json` binds it, vocabulary (one term per line), replacement rules (`from = to` per line) and the recording
  limit, and Save. Save sits in a footer that stays at the bottom while the settings above it scroll; beside it,
  on their own lines, the last message ("Saved · …", "Copied to clipboard", an error) and, while a dictation is
  active, the lock note. The journey record lists exactly those lines (`lib/footer.js`). While any
  session is active Save is disabled and says "Settings apply once the dictation ends". A right-click on the mic,
  "Choose microphone" and "Change" open it with the microphone list open.
- **Toggle key** (spec "Change the key"). Shown even when Earful's settings cannot be loaded, since it needs only
  keys.json. "Change" (K) lists the keys setup offers that nothing in herdr's keys uses; ↑/↓ and Enter, or a
  click, pick one, and opening it closes the microphone list. While a dictation is active it is disabled ("The
  toggle key can change once the dictation ends"), since the press that finishes it would otherwise go to the
  terminal. A toggle bound outside `global` or to more than one key gets no list, only why. Keys are compared as
  herdr reads them (gpui's `Keystroke::parse`: modifiers in any order and case, `super`/`win` as `cmd`), so
  `alt-ctrl-space` is in use when `ctrl-alt-space` is offered. The pick is written at
  once, like the microphone, with setup's key-step code (`lib/keys.js`): the toggle's entry in the `global` section
  of keys.json is renamed in place, so its old key goes back to the terminal and the rest of the file stays as the
  person wrote it; with none, the binding is added as setup adds it. A key the file already uses, even one herdr did
  not load, is never replaced, and a toggle bound outside `global` or twice is left for the person to change in
  keys.json. When another edit got in first, herdr refuses the write; the edit is computed again from the new file
  once, and then the popup says "keys.json changed meanwhile; try again" with Try again. Errors are plain words,
  never the parser's or herdr's text. If herdr has not reloaded keys.json within 2 s, the popup says so rather than
  reporting the new key. Keys are spelled as setup spells them ("Ctrl+Space").
- **Microphone list** (task 7.9). Opening it starts the test; closing it (Esc closes only the list), picking a
  device, "Set up…" or closing the popup stops it. A pick is saved at once, as in setup ("Saved · applies to the
  next dictation"), so a person who opened the popup only to choose a microphone does not lose the choice; the
  other settings wait for Save. During a dictation no test starts ("Levels show once the dictation ends"); after
  the test has ended (60 s, or a dictation started) "Listen again" (L) starts a new one. Only events with the
  current test's `test_id` count. ↑/↓ (starting on the current device) and Enter pick, as in setup. Popups in
  two windows each have their own connection, so opening the second list takes the test from the first, whose
  bars then stop with "Listen again" (decision 17: a new test replaces the running one); that is intended.
- **Journeys.** The mic is floated over the tab node by the journey layout with `props.journey`. With that prop
  and `HERDR_JOURNEY_SANDBOX=1` (set only by the journey fixture; the mod reads it once with `sh -c`), it records
  its shown words in shared state and holds its timed forms until released, so screenshots are deterministic;
  `journey-release` does nothing otherwise. The popup records its words the same way. In journeys the pulsing
  "Starting" mic and the "Transcribing" spinner hold still too, since a screenshot waits for a still window; Earful's
  script `open_delay_ms` keeps a dictation `starting` long enough to be seen. Earful runs in test mode with a synthetic tone, so the meter stands still; a stand-in agent
  (`tests/journeys/fake-agent.mjs`) shows its input line and what Enter would have sent.
- **Model needs.** `State.needs` (`model`) is not shown yet: test mode reports it from the models folder, where
  journeys have no model, and the model step is setup's (task 7.6). A start without a model gets `error_model`,
  shown as "No speech model installed" with "Set up".

### 21. Setup and placement readings (tasks 7.6, 7.7)
Where decisions 10, 11 and 15 leave room, setup reads them as follows:

- **Where.** Setup is the popup's first view (`setup.js`): five steps in order, each a done line with a check mark
  or, for the first step not done, its text and buttons: "Install the dictation service" (or "Update Earful"),
  "Pick a speech model", "Choose the toggle key", "Add the mic", "Try it". The palette entry "Voice: set up and
  settings" opens it with `mod.open`, which needs no copy of the mod in the layout, so setup can
  start before the mic is placed; the mic opens it from its setup badge. After setup has ended (shared
  `herdr-voice.setup-done`) the palette entry opens the last result and settings, whose "Mic" row has "Remove the
  mic" or "Set up…", and whose header has "Run setup again" (S), which clears `herdr-voice.setup-done` and shows
  setup, so the palette opens setup again until it ends. Enter runs the active step's main button, S its Skip, the arrow keys move through a list.
- **Install.** The lock file is read from the mod's folder; its URLs must be Earful's GitHub releases (journeys
  also allow `http://127.0.0.1:<port>/`, and only with `HERDR_JOURNEY_SANDBOX=1`). `uname -m` picks the asset;
  each install works in a new folder of its own (`mktemp -d bin/.install-XXXXXX`), so a crashed run's leftovers are
  never reused and two installs at once never meet. `curl -fsSL --proto =https --proto-redir =https` downloads
  into it ("The download failed"), `sha256sum` checks it ("The download failed verification; nothing was
  installed"), `tar -tvzf` lists it and anything but plain files and folders with relative paths inside the
  archive (a link, `/…`, `..`) is refused, `tar --strip-components=1` unpacks it, and its `earful version --json`
  must report the lock's version and a fitting protocol. It then moves to `bin/<version>/` (a folder already there
  is used only if `diff -r` finds it equal to this checked copy, else it is moved aside; two runs that meet there
  both end with the release in place), and `bin/current`
  is switched with one rename of a new link. Only then is anything deleted: the work folder, with a broken
  folder moved aside. An update installs beside the old version, which stays, and asks the old copy's service
  to stop once idle.
- **Model.** The catalogue comes from `models.list`; the suggested model is `base`. "Download <id>" calls
  `models.install`, which brings the voice activity model with it; `event.models` shows "Downloading <id> ·
  N%". The step is done when `State.needs` no longer has `model`; until then the mic shows the setup badge.
- **Key.** Done when a key runs `herdr-voice.toggle`. Else a list of the free keys the popup also offers, Ctrl+Space
  first and marked suggested (owner feedback on rc.1), moved through with the arrows or a click, and "Use <key>";
  when Ctrl+Space is taken setup says so ("Ctrl+Space is already in use", without the action id that holds it) and
  it is not listed. The choice is added to the `global` section of keys.json as one new line
  (or a new `global` section), keeping the person's formatting, with `writeTextFile` (only if the file did not
  change meanwhile). An entry the file already has for that key, even one herdr did not load, is never replaced:
  setup says so instead.
- **Mic.** The mic floats over the layout's tab node (`content.tab`) at the bottom right (`herdr-voice-mic`). On
  a personal layout "Add the mic" edits it with `layout.set`; on a built-in one (main, terminals, win98) setup
  says why and "Make my copy with the mic" runs `layout.clone {name, as: "<name>-mic"}` (titled "Herdr + mic"),
  then `layout.set` on the copy, but only once herdr shows the copy: if the switch does not come within 2 s, setup
  stops and changes nothing. "Skip, use the key" places a hidden copy (`props.hidden`), which draws nothing at
  rest and the control while it has something to say (design 24). A float is a structural edit, which herdr-app refuses on its own layouts, so on a
  built-in layout even the hidden copy needs a copy of the layout: it is named `<name>-key`, titled "Herdr + key",
  since it shows no mic. Setup run again on one of our copies edits it in place and retitles it ("+ mic" or
  "+ key"). "Remove the mic" leaves the hidden copy (design 24).
- **Leader** (design 11). Every placed copy gets each command and one acts (`lib/leader.js`): a dictation's own
  copy while it is under way (shared `herdr-voice.owner`), else the copy whose window has the focus
  (`window().active`, recorded in shared `herdr-voice.copies` at once when it changes, from render and at every
  claim; among several there, the one holding the leader lease, else the lowest copy id), else the leader (shared
  `herdr-voice.leader`). An orphan (a dictation this mod started whose owner lease ran out) is adopted and
  finished by the copy that acts on the next toggle; another app's dictation stays "Busy". The
  leases last 15 s, and each copy renews its own on a 5 s heartbeat while it runs, so a long dictation keeps its
  copy and a copy that is gone loses its leases within 15 s; a copy that closes gives them up at once. The start
  target is always the acting copy's `focused().terminal`. While any setup view is open (the dialog or
  its window), it holds shared `herdr-voice.practice` (`{until, armed, by, window}`: 15 s, renewed on the popup's
  heartbeat, released by its owner when it closes; `nextHold` and `releaseHold` in `lib/practice.js`). One view owns
  it: a fresh hold of another view is left alone, except that the window takes it over from a dialog, so two open
  views never rewrite it in turn. A hand-off ("Try it", "Back to setup") writes the hold for the view it opens before
  opening it and closing itself, so the key is never free in between (review of #45). Held and armed (the window
  waits for the key or the mic), the acting copy's toggle and click start and finish a practice dictation instead
  (below); held but not armed (the dialog, the window before it has loaded, while the microphones are listed, after
  the transcript), they do nothing, so nothing is typed into the terminal under setup. In the dialog at the practice
  step, the toggle key does what "Try it" does.
- **Practice.** "Try it" closes the setup dialog and opens setup again as a `window` overlay (no dimming, the
  mic stays clickable, the window takes the keyboard for its own Enter, S, W and arrows; Ctrl+Space is a global key
  and still reaches the mic), 340 x 270 px at the bottom right of herdr's window, just above where "Add the mic"
  puts the mic, with an arrow down to it. herdr tells a mod neither where a floating block is nor how to anchor an
  overlay to one, so the spot is worked out from the window's size (`window.viewport_size()`): a mic the person
  dragged elsewhere is not followed. With the key only (no mic shown) the window is centred. The acting mic copy
  (design 11) runs the practice dictation: sink `return`, no target, finished by the key or ■ from any pane, and it
  writes the session id to shared `herdr-voice.practice-session`; setup follows that session on its own connection
  (`event.state`, `event.level`, `event.result` reach every subscriber; the id may arrive before or after the
  session's events, so setup also picks the session up from a level or from its outcome, `pickUp`), so the mic
  shows Starting, the live bars,
  Transcribing and the check mark exactly as in a dictation, and setup shows "I heard: “…”" and "That's it", then
  Done, which ends setup and closes the window. With the key only, setup draws the live bars itself. Esc, Skip
  and Done cancel a practice dictation still running and clear `herdr-voice.practice-session`; one setup cancels
  (silence, Esc, Skip) leaves the mic quiet, while × on the mic still shows "Discarded". Should an earlier step need
  doing again while the window is open (the mic removed, Earful or the model gone), the window says which and offers
  "Back to setup", which reopens the dialog at that step. The step
  coaches each state ("Press Ctrl+Space or click the mic, then read aloud:", "Starting… wait for the bars before
  you speak", "Speak now…", "Transcribing…"). If every level stays at the floor (0.05) for 4 s, it cancels the practice dictation, says
  "We can't hear you. Speak and watch which bars move, then pick that microphone: click it, or use ↑/↓ and
  Enter." and lists "System default (<default>)" and
  `devices.list`, each with eight live bars from a device test (`devices.monitor`, decision 17) once the practice
  has ended (only events with that test's `test_id` count, so a replaced test's late `ended` stops nothing); a device that hears something has its bars in the done colour, one that cannot be tested says why.
  The arrow keys move through the list and Enter ("Use <device>") sets `device` (`system` for the default), ends
  the test and starts the practice over ("Microphone: <device>."); the toggle key waits meanwhile. A pick made
  before the cancelled practice has ended is used once it has. The test ends by itself after 60 s: the bars then
  stand still at the floor and "Listen again" restarts it; it also ends when the popup closes. Skip ends setup too
  and forgets the list, so a practice that ends afterwards never starts a test; the row then says "Practice
  skipped", without a check mark.
- **Larger model.** After the transcript, "The text looks wrong" (W) offers the next model up: the smallest larger
  one of the same kind (English-only or not) in `models.list`, "A larger model, <id> (<size>), understands speech
  better than <now> but is slower. Download it and try again?", with "Download <id>" and "Keep <now>" (K, which
  ends setup). The download (`models.install`, which selects it) shows its progress with Cancel (C,
  `models.cancel`); a failed one says so ("Couldn't download the larger model <id>. … Retry, or keep <now>.") with
  Retry; then the practice starts over ("Now try again with the larger model."). Without a larger model the button is not shown. Whether the text is poor is the
  person's call: setup cannot know what they read aloud as said, so it never judges the transcript itself.
- **The end.** Once every step is done or the practice was skipped, setup says "You're set. Press <key> in a
  terminal to dictate." and its main button is "Done" (Enter), which closes it; after "I heard" Done closes it at
  once.
- **Owner feedback on rc.1** (task 7.11). The palette entries and titles start with "Voice", the mod's name, so
  "set up voice" finds setup; the command ids stay. The Earful step says why it is there: "Earful, a separate local
  service, turns your speech into text on this machine. No audio leaves it." The key step lets the person pick
  the key (the popup's list of free keys, `lib/keys.js`). The practice moved from inside the
  setup dialog to the real mic and key (above), and setup ends with Done.
- **Model download fails.** A failed `event.models` ends the progress and the model step says "Dictation
  unavailable: the speech model <id> couldn't be downloaded." and what to do from the cause: "The download server
  refused it. Try again later or pick another model." when the server answered with an error or a file that is not
  the catalogue's, else "Check your connection and retry." The detail (an HTTP status) goes to the log only. The
  model list stays; its button is "Retry" for the failed model and "Download <id>" for another.

### 22. Owner acceptance of rc.1 (tasks 7.12–7.15)
- **Mic removed.** herdr delivers the toggle only to placed copies, so removing the mic outright left no copy and
  the key did nothing. "Remove the mic" now places the hidden copy instead, as "Skip, use the key" does: in place on
  a personal layout, and on our copy of a built-in layout in place too, retitled "+ key" (it no longer switches back
  to the built-in layout, which takes no copy). The hidden copy draws the control whenever it shows anything but
  the resting mic (starting, recording, transcribing, the check mark, "Discarded", busy, notes), so the float grows
  from nothing to the control at the mic's spot and back. Setup's practice is the exception: on a "+ key" copy
  setup shows the bars itself and says how the practice ended, so the hidden copy draws neither. The crossed-out mic is a resting form, so a hidden copy
  shows "No microphone found" as a note instead. The popup's "Mic" row offers "Remove the mic" while the mic shows
  and "Add the mic" otherwise (setup's placement code, `lib/placement.js`). A copy's name suffix (`-mic`,
  `-key`) only marks it as ours; after Remove or Add its title says what it holds ("+ key", "+ mic") while the
  name stays, and `isCopy` and setup's re-run go by "ours", not by the suffix.
- **Text size.** The control's words, note actions and countdown are 14 px (were 12; the owner asked for a bit
  bigger, and 13 was a small step), with `textWidth` estimating widths at 14 px. The 32 px height, the 18 px icons
  and the 26 px buttons stay: in light and dark screenshots 14 px sits beside them without clipping or crowding.
  J1.6 has a dark-theme path (the fixture's `appearance`) with "Transcribing" and a note. The small size grew to
  200 px at most so "Busy · in <pane>" keeps room; a longer pane name is cut with "…", never the × that closes it.
- **Unsaved changes.** The model, language, vocabulary, rules and limit wait for Save; the microphone and the key
  are saved at once and never count. The popup compares the fields with the settings Earful last returned. Its
  close button asks "Save changes?" in the footer (Save, Discard, Keep editing; Enter saves, D discards). herdr
  closes a popup on Esc, a click beside it or a second `mod.open` whatever the mod does (herdr-app 0.1.21), so
  then `close()` opens the popup again, as a modal dialog, with the unsaved values and the same question. Closed
  while it asks (Esc again), it comes back without asking: that is "Keep editing". D and Enter answer only while
  the popup itself has the keyboard (asking focuses it), never while a text field has it. The palette entry closes
  only a popup it opened; on one the mod opened again it opens a second popup, so that one is left as it is.
- **A download under way.** Closing while a model the popup started is downloading asks "Stop downloading <id>?"
  (Stop download, Keep editing), the same way, and the reopened popup keeps showing the progress. Leaving the
  popup on purpose (Save, Discard, Stop download) cancels the download with `models.cancel`, so a model never
  switches with nothing on screen; with settings unsaved too, "Save changes?" says "Downloading <id> stops too".
- **Button feedback.** Copy, Copy without replacements, Insert again and Save change their own label for 1.5 s
  ("Copied ✓", "Inserted ✓", "Saved ✓"). Save is disabled while nothing is unsaved, and the popup stays open after
  it. What takes effect at once says so in the footer instead, since Save stays off: a microphone ("Saved · applies
  to the next dictation"), a key, and Remove or Add the mic ("Mic removed ✓ · the key still dictates", "Mic added
  ✓" for 3 s; rc.2 trial). Otherwise the footer holds errors and the lock note. Enter in the recording limit saves;
  the text areas keep Enter for new lines. Errors are plain words, never the protocol's, serde's or herdr's text;
  the raw text goes to the log.
- **Model list.** Every model of `models.list` except the voice activity model, with its download size and
  "installed". An installed pick waits for Save; one not installed is downloaded at once with `models.install`
  (which verifies and selects it), showing "Downloading <id> · N%" in the model row with "Cancel download"
  (`models.cancel`, as setup's Cancel), and the list stays shut until it ends. During a dictation nothing is
  downloaded: `models.install` selects the model, and the schema promises no `busy` for it, so the popup checks
  the lock itself ("The model can change once the dictation ends"). A recording limit that is not a number of
  seconds above 0 is an error on Save, as a bad rule is, never a silent no-op. The keys: M opens the model list, G
  the language list (↑/↓ and Enter), C copies (cancels the download while one runs, as setup's C does), I inserts
  again, Enter saves (S is "Run setup again"), R removes and A adds the mic, so journeys and keyboard users reach
  them; Save and "Run setup again" show their keys as the lists do. "Run setup again" with unsaved settings or a
  download under way asks first, as closing does, and Save, Discard or Stop download then go on into setup.
- **Earful stopped.** Stopped with SIGTERM, Earful cancels the dictation (outcome `cancelled`, no reason) and then
  closes the connections, so the mic showed "Discarded". Now "Discarded" shows at once only for a cancel this copy
  asked for (× or a press while starting). Another cancel waits 800 ms: if the connection closes meanwhile, the
  control says "Dictation lost · Earful stopped", as for a crash; if not, it was a cancel from elsewhere (another
  app, the CLI) and shows "Discarded". A new press within the wait drops it.
- **Earful not running in setup.** Setup that cannot reach an installed Earful (it stopped, or never started) shows
  the Earful step as "Start the dictation service" with "Start Earful", and its window names that step, not the
  model's: the models are unknown without a connection.
- **Language list.** "Auto-detect", then the common languages, then the rest of Earful's list by name, A to Z.
  `lib/settings.js` holds the codes and names: the protocol gives no list (only "an ISO 639-1 code"), and the mod
  may not read Earful's source (ADR 0003), so the list is Whisper's languages that have such a code, and a code
  Earful refuses comes back as `config.set`'s error.

### 23. UX trial of rc.1, the mod (task 7.16)

A first-time user's trial of rc.1 (herdr-app 0.1.21) found these; the fixes and why:

- **"Voice: start or finish" before setup.** herdr-app 0.1.21 delivers `herdr-voice.<command>` only to copies of
  the mod that run; before setup (`"place": "none"`) or in a layout without the mic there is none, and the palette
  showed `unknown command "herdr-voice.toggle"`. Only `mod.open` works without a copy, and it takes no argument but
  `name`, while the palette drops a second entry with the same command and arguments. So "Voice: start or finish"
  is now `mod.open`: the popup it opens has no section and decides (`lib/palette.js`): setup until setup has
  ended (also with the mic placed and only the practice left, so the entry finishes setup); then, with a copy of
  the mic in the shown layout (shown or hidden), it closes at once and runs `herdr-voice.toggle`, which that copy
  takes; else the settings, saying the layout has no mic, with "Add the mic".
  The settings entry becomes "Voice: settings" (`herdr-voice.popup`, the centred dialog `mod.open` used to open).
  During setup's practice the mic takes it, as it takes the key. "Voice: settings" chosen again while the result
  and settings popup is open closes it (a lease, `herdr-voice.popup-open`, renewed on the popup's heartbeat, so
  one a crash left behind runs out; setup and its practice window hold none).
  Left: in any layout without a copy of the mod (before setup, or a layout the mic was never added to),
  "Voice: settings" and "Voice: cancel" still meet herdr's error, as no copy runs; "Voice: start or finish" opens
  setup or the settings with "Add the mic" there, and the README sends people to it. A real fix needs herdr-app to let
  `mod.open` pass props, or deliver a mod's commands without a copy.
- **Adding the mic when our copy exists.** herdr refuses `layout.clone` onto an existing name with a toast, not
  an error, so `placeMic` never reached its fallback and waited for a switch that did not come. It now looks in
  `layouts()` first and switches to our copy when it is there (rc.1's "Remove the mic" left `main-mic` without
  the mic), then edits it and sets its title.
- **Insert again after the pane closed.** `result.deliver` without a target goes to the dictation's own pane (ADR
  0012). When Earful answers `target_not_found`, the popup delivers to the focused terminal instead, or says
  "Focus a terminal, then Insert again" (`lib/result.js`).
- **`mic_lost` with `no_speech`.** "Lost the microphone" with "Choose microphone", as for `error_mic`: the person
  did nothing wrong. With text delivered, the check mark stays (the text is there).
- **Earful unreachable in the popup (#47).** What closed the connection in #47 is not known yet: Earful's write
  timeout (10 s, `server.rs`), its idle exit, or the mod are all possible. Whatever the cause, the popup now lets a
  dropped client go (`PickerConnection` hears `onClose`) and says "Couldn't reach Earful" with Retry rather than
  failing the next action. A connection that had worked for 5 s or more (`RECONNECT_AFTER_MS`) is made again by
  itself after a drop; one that drops sooner is left to Retry, so an Earful that dies at once is not started over
  and over. An action (Copy, Insert again, Clear, Save) the closed connection failed runs once more on a new one
  (`withReconnect`), except that Insert again runs once more only when its request was never sent: one sent may
  have pasted before the close, so the popup says so and the person looks before inserting again. One pressed
  during a reconnect waits for it, and the footer says "Connecting to Earful…". The first calls have the same 10 s timeout as
  connecting (`loadSettings`). Unsaved settings stay through a reconnect. Setup connects again the same way when
  its connection drops (Earful's idle exit; with setup left open that starts Earful again every idle period, which
  setup needs), and shows "Start the dictation service" only when that fails.
- **Back-to-back dictations stay as they are.** The trial found two dictations in a row glued together. A space
  needs to know what is left of the cursor, and neither the mod nor Earful's sink does: the person may have sent
  the first text (Enter) or typed after it, and a space then starts the next prompt, or keeps a shell command out of
  history (`HISTCONTROL=ignorespace`). A missing space is fixed by hand; a wrong one is worse (review of #51), so
  none is added until the sink can read the cell before the cursor.
- **NixOS.** A missing `libasound.so.2` on NixOS (`/etc/NIXOS`) gets the README's Nix install line, since no
  package puts the library where the release looks.

### 24. The mic's slot in every layout (task 7.18)

The owner's rc.2 trial on real hardware: in a layout without the mic, Ctrl+Space showed nothing at all (no
Starting, Recording, Transcribing, result or error), after skipping the mic in setup, after "Remove the mic", and
after switching to a layout without it.

- **A layout without any copy (the switch).** herdr delivers `herdr-voice.toggle` only to copies that run, so in
  a layout without a copy of the mod nothing answers the key (design 23). Nothing in the mod reacted to a switch.
- **Skipped and removed: what the journeys missed.** Both leave the hidden copy, which draws the control while it
  has something to say. The journeys passed, but they could not have failed: the mic recorded what it would show
  for `toShowInMod` before it decided whether to draw, so "Starting" or a note passed while nothing was drawn;
  setup's "Skip, use the key" checked only the text that arrived; the removed paths checked a drawn control only
  while recording. The mic now records `nothing` when it draws nothing, and every check of the slot asserts both
  the words and a float with a size (`expectSlot`). We could not reproduce the hardware failure itself: in the
  pinned sandbox (herdr-app 0.1.21, X11 under Weston, lavapipe) the hidden copy draws every state, measured by
  its float's bounds, on our copy of a built-in layout and on a personal one, with and without the journey prop
  (so with real timers and animations), after a dictation with the mic, and after `app.restart`. One difference
  stays untested: the sandbox window never has the focus (`window().active` is false), so the journeys never run
  the leader's focused-window branch (`lib/leader.js`); its unit tests do. The new journeys would show the
  hardware failure if it came back in the sandbox.
- **Choice: a slot follows the layout shown** (`keepSlot`, `lib/placement.js`). After setup, a layout herdr
  switches to that has neither the mic nor its hidden copy gets the hidden copy:
  - **A layout the person owns:** one invisible float goes into its file; nothing else changes. herdr reloads the
    shown layout's file when it changes. Our copy someone took the mic out of is left so, however herdr came to it.
  - **herdr's "Terminals" and "Herdr 98"**, which take no structural edit: herdr shows our copy instead, the first
    of "<name>-mic" and "<name>-key" that has a copy of the mic, as the person left it. When neither exists,
    "<name>-key" ("Terminals + key") is written with the hidden copy, then switched to. A copy is never written
    again, so "Add the mic" on it (in place: the title becomes "+ mic") and any other edit stay (review of #64).
    Our copy that someone took the mic out of is left alone, and herdr's layout with it.
  - **herdr's "Herdr" (`main`)** is never left for a copy. herdr's "next layout" goes through `main` first, then
    the rest A–Z, so a jump from `main` to "main-key" skipped every layout sorting between them (review of #64).
    Nothing on "Herdr" can draw at the mic's spot without a layout edit, so the keeper opens the **toast mic**
    there instead: the mod as a window herdr keeps with that layout (`key`, `keep: true`) and opens again whenever
    it shows, even after a restart. It draws nothing, so it has no size and takes no clicks; it is a copy of the
    mic without the mic (main.js `ToastMic`, the mic's own dictation code), so it takes the toggle key, which herdr
    gives only to a copy that runs, and dictates. What a copy without the mic would draw it posts as herdr
    notifications (`notify`), one at a time, each closed (`closeOverlay`) when the next comes (control.js
    `toastFor`): "Starting", "Recording" ("Press the key again to finish") and "Transcribing", whose click cancels;
    then "Inserted", "Discarded" or the note, whose click is the note's button ("Voice: press the message's
    button"). It says once "This layout has no mic · the key still dictates" with "Add the mic", and "Inserted"
    adds "This layout has no mic · click to add it" ("Voice: settings", which offers "Add the mic"; never the
    palette's start, which would dictate). A cancel or a note's click names its notification
    (`herdr-voice.toast:<token>:<click>`), and acts only while that one shows; each notification lasts its form's
    time or the recording's limit and a little more, so one a crashed copy left can't cancel a later dictation. A
    cancel before Earful answered the start is kept and sent with the session's id, and the control says
    "Cancelling" meanwhile, never "Recording". "Voice: start or finish" passes the toggle on to it only on
    "Herdr", in the focused herdr window (lib/palette.js `herdrWindowStarts`). Its limits, all herdr's toast:
    no level meter and no countdown (a notification has no bars, and one posted each second would flicker); one
    action, so the switched notice has no "Not here" (the palette has it) and Recording's click cancels, while the
    key finishes; and the notifications show where herdr puts its toasts, not at the mic's spot. "Herdr" needs
    "Add the mic" (its "Herdr + mic" copy) for the mic itself. herdr keeps a window with the layout shown when it
    handles the open, which a quick switch can make another one: the toast mic closes itself for good on any
    layout but "Herdr". Closed by a switch, it opens the keeper as the mic does.
  - **"Not here"** (`leaveOut`): the switched notice's second button, also the palette's "Voice: no mic spot in
    this layout". The hidden copy leaves the person's layout file, our copy of herdr's layout gives way to herdr's
    own, and on "Herdr" the toast mic closes for good. The layout is remembered (shared `herdr-voice.no-slot`)
    until "Add the mic" there.
  - **Files.** A layout file is only written by name, and only if its text is still what was read (herdr's
    `writeTextFile` with the expected text): a layout changed meanwhile is left as it is. Nothing is written or
    switched once herdr shows another layout (a second, quick switch). "<name>-key" is written whole before the
    switch to it, because the switch closes the keeper.
  - **Who runs it.** herdr closes the old layout's copies before it names the new layout (`switch_layout`), and a
    closing copy gets 250 ms; in the sandbox that was sometimes too short to see the new name. So the closing mic
    opens a "keeper": the mod as an empty window overlay. herdr closes a layout's windows before its copies, so
    one opened while the copies close outlives the switch (only the next switch closes it). It waits up to a
    second for the new name, places the slot if needed and closes itself. A close for any other reason (Add,
    Remove, Not here, a quit, a reload) sees no new name and changes nothing. It opens on those too: the closing
    copy still sees the old name during a switch (logged in the sandbox), so it cannot tell a switch from a change
    of its own layout, and skipping it after our own changes lost real switches soon after them (review of #64).
    It draws nothing, so it has no size.
  - *Rejected: the slot as a kept window on every layout* (review of #64): no layout file is touched, and herdr
    brings it back with its layout and after a restart (tried in the sandbox). But a window is placed by its
    top-left corner at absolute pixels and kept on screen by only 48 px; a mod can read neither the window's size
    nor the terminal area's, nor anchor a window to a corner, so it cannot sit at the bottom right, nor stay there
    as the control grows or the window is resized; and a window takes every press on its area. An upstream
    herdr-app change would make it the better design: a window anchored to a corner (`anchor: "bottom-right"`
    with an offset) that follows resizes, or the window's or terminal area's size readable by mods. On "Herdr" it
    needs no place, as it draws nothing: hence the toast mic.
  - *Rejected: the hidden copy in every layout at setup*: changes layouts the person is not using, and misses
    those made later. *Rejected: the key bound to `mod.open`*: works without a copy, but opens and closes a dialog
    on every press and moves the keyboard. *Rejected: placing it from `close()` itself*: too little time (above).
  - Left: a layout herdr starts on that never had a copy of the mod (before this version, or chosen while none ran)
    has no slot until "Add the mic" or a switch to it from a layout with the mic; "Voice: start or finish" there
    offers it (design 23).
- **The one-time notice.** A hidden copy placed for a reason carries it (`props.notice`: `skipped`, `removed`,
  `switched`) and says it once per layout and reason (shared `herdr-voice.notices`), as a 10 s note at the slot,
  once setup has ended and nothing else has the person's attention (no popup or setup, no dictation, no other
  note; checked at start and on the heartbeat). Dictating there after setup first counts as told; setup's
  practice does not, since the notice also says how to get the mic back. The button is the action
  the person most likely wants:
  - switched: "This layout has no mic · the key still dictates" with **Add the mic**, which adds it to the layout
    shown (in place on our copy): the mic was lost by a switch, not by a choice;
  - removed: "Mic removed · the key still dictates" with **Settings**: they just took it out, so adding it straight
    back would undo it; the settings have "Add the mic";
  - skipped: "No mic · the key dictates" with **Settings**, for the same reason ("No mic: the key dictates" is
    setup's own line for that step).
  The switched notice also has **Not here** (above): the spot was added without asking.
- **Buttons by key.** The mic's notes had no keyboard path. "Voice: press the message's button"
  (`herdr-voice.act`) runs the button of the note shown, as a click does, for every note; with none shown it says
  "No message with a button". "Voice: no mic spot in this layout" is "Not here" by key.

## Risks / Trade-offs

- [The attach path is meant for viewers] → Attach at the current size, never FOCUS or RESIZE, integration test per
  herdr-core release, push upstream for `terminal.paste`.
- [A background service holds a model in RAM (≈ 200 MB for `base`)] → Idle exit after 10 minutes, configurable.
- [Layout copy stops following herdr-app's built-in layout updates] → Explained before the click; upstream ask for
  a mod slot. "Remove the mic" keeps the copy (as "+ key"), since the key needs a placed copy (decision 22).
- [The floating mic can cover agent text at its default spot] → Draggable; check common agents with screenshots.
- [Wayland without data-control (GNOME) breaks the clipboard sink] → Outcome `kept` with reason `clipboard_unavailable`, text in the popup; the clipboard fallback (ADR 0012) cannot help there either.
- [ALSA default differs from the desktop's microphone] → Use the PipeWire/Pulse ALSA default; the device setting
  and the practice dictation catch it

## Migration Plan

New project. Rollback: remove the mod folder, the layout copy if made, `$XDG_DATA_HOME/earful/`,
`$XDG_CONFIG_HOME/earful/`.

## Open Questions

- Default key Ctrl+Space: free in herdr-app's defaults, but fcitx uses it to switch input methods and shells and
  Emacs use it as set-mark (the terminal receives NUL). Setup detects a taken key in `keys.json` and asks for
  another; fcitx conflicts are only documented, since the mod cannot see them.
