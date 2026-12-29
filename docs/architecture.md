# herdr-voice architecture

Status: agreed direction, 2026-12-14 (third review). Changes in `openspec/changes/` refine this; when they disagree, update
this document in the same change.

## 1. What we are building

Modules in one repo (ADR 0026), each in its own folder in `modules/`:

- **Earful**: a local dictation service. It records the microphone, transcribes with Whisper in a sandboxed worker
  process, optionally tidies the text, and delivers it to a target. It has no UI. Any app can use it.
- **herdr-voice**: the herdr-app mod. It is the first UI on top of Earful: an inline mic, a popup, setup, history
  and analytics views.
- **clerical**: a general checker for command-line tools, which we use on the `earful` CLI (ADR 0004).

Later UIs (native herdr-app, T3 Code, others) talk to the same Earful service through the same public interface.
When Earful has a second UI, it moves to its own repo.

```
 UIs (clients)                        Earful service (one per user)                      Outside world
 ─────────────                        ─────────────────────────────                      ─────────────
 earful CLI ─────────────────┐        ┌────────────────────────────────────────┐
 herdr-voice mod ────────────┼──ws───►│ JSON-RPC over WebSocket, 127.0.0.1     │
 browser UIs (T3 Code) ──────┘ +token ├────────────────────────────────────────┤
                                      │ session engine: 1 recording + a queue  │
                                      │  capture → segment → transcribe →       │──► microphone (cpal/ALSA)
                                      │  replace → [cleanup] → deliver [→ ⏎]    │
                                      ├──────────────┬──────────────┬──────────┤
                                      │ models       │ history/stats│ config   │──► Hugging Face (model download only)
                                      ├──────────────┴──────────────┴──────────┤
                                      │ sinks: return · clipboard · herdr-term │──► herdr-core (hc connect, framed)
                                      └───────────────────┬────────────────────┘
                                              socket pair │ jobs, model as a descriptor
                                      ┌───────────────────▼────────────────────┐
                                      │ earful-transcribe (sandboxed worker):  │──► CPU or GPU (Vulkan)
                                      │ transcribe.cpp, Whisper and Silero     │
                                      └────────────────────────────────────────┘
```

## 2. Principles

1. **The service knows no UI.** Every UI is a client of the documented protocol. The herdr-app mod gets no private
   hooks; if it needs something, it goes into the protocol for everyone.
2. **Local and private by default.** Audio never leaves the machine and is never stored. Text leaves the machine
   only through a remote cleanup provider the person turned on. No telemetry.
3. **Submit only when asked.** By default no sink presses Enter. Sending is an explicit choice the person makes
   (the "send" setting or finishing with send, `add-send-immediately`), recorded on the session at finish.
4. **The target is fixed at start.** Text goes where the dictation started; if it cannot, it goes to the
   clipboard and the person is told (ADR 0012). It is never typed into whatever has focus instead, so the person can switch panes, tabs or apps while it is processed.
5. **Nothing is lost silently.** Every way a dictation can end without delivery keeps the text and says why.
   Cancel is the only exception, because the person chose it.
6. **No idle cost.** The service starts when a client needs it and exits when idle. No client polls on a timer.
7. **One owner per piece of state.** The service owns sessions, config, models, history and stats. UIs render
   them and send requests.
8. **A versioned contract.** The protocol has its own semantic version, checked against the last release's schema.
   New methods, fields and events are minor additions; a rename or removal needs a new major version.
9. **Installs without root and without editing the person's files.** Layouts, keys and shells are changed only
   with an explicit click, and with a backup or a copy.
10. **Herdr-specific code stays at the edge.** Only the `herdr-terminal` sink and the mod know about herdr.
11. **The pipeline is staged.** Capture, segmenting, transcription, cleanup and delivery are separate stages joined
    by channels and keyed by session id, so a stage can be swapped (chunked transcription) or run alongside the next
    session without changing the protocol.

## 3. Key decisions

High-level decisions are recorded as ADRs in [`docs/adrs/`](adrs/), one file each; there is no hand-kept list.
`just adr-list` prints number, status, scope and title of every record, and `just adr-list <path>` only those that cover a
path. How and when we write them is ADR 0000. Decisions inside a single change live in that change's `design.md`.

Decisions kept inside their change: the model catalogue (`add-voice-dictation` design 6), the mic's place in the
layout (design 11), control sizes and states (design 12), what a pause means (`add-dictation-pause` design 1),
and the processing queue (`add-send-immediately` design 4). Chunked transcription is deferred; the pipeline in
ADR 0015 leaves room for it (`docs/research/chunked-transcription.md`).

## 4. Interfaces

### 4.1 Protocol over a local WebSocket (for every client, ADR 0009)

- Listener: `ws://127.0.0.1:<port>`, the port picked by the OS at each start. No other address, no TLS.
- Discovery: `connection.json` (`{url, token, pid}`) in the runtime folder, folder 0700, file 0600, written once the
  listener is up and removed on stop. Clients that cannot read it run `earful service connect --json`.
- Access: the first message must be `hello` with the token (256 random bits, new at each start), or the service
  closes the connection. The handshake is refused when `Host` is not the loopback address and port, or when an
  `Origin` is present that the config does not allow (`clients.allowed_origins`, empty by default).
- Framing: JSON-RPC 2.0, one message per WebSocket text frame (UTF-8), max 1 MiB per message.
- Handshake: the first call is `hello {token, client: {name, version}, protocol}`. The reply is
  `{service_version, protocol, features: ["pause", "cleanup", "history", "stats", ...]}`. The service speaks only
  its own major version: a client that needs a newer protocol gets `protocol_too_old`, a client for an older major
  gets `protocol_too_new`, both naming the two versions (ADR 0010).
- Schema: `modules/earful/schema/earful.openrpc.json`, generated from `earful-proto`, protocol version `1.0.0`.

Methods (protocol 1.0.0; later changes add minor versions):

| Method | Params → result | Notes |
|---|---|---|
| `dictation.start` | `{sink, target?, limit_s?}` → `{id}` | `sink`: `return` \| `clipboard` \| `herdr-terminal`; `target` for herdr: `{terminal, machine?}`. Fails `busy` (with owner and target label) while a session is recording |
| `dictation.finish` | `{id, send?}` → `{}` | Stop recording, transcribe, deliver. `send` added by `add-send-immediately` |
| `dictation.cancel` | `{id}` → `{}` | Discard; no result kept |
| `devices.list` | `{}` → `[{name, default}]` | Input devices; config `device` is a name or `"system"` |
| `dictation.status` | `{}` → `State` | Same shape as `event.state` |
| `events.subscribe` | `{topics: ["state","level","result","models"]}` → `{}` | Then notifications `event.state`, `event.level`, `event.result`, `event.models` on this connection |
| `result.last` | `{}` → `Result \| null` | Text included; only to the client that asks |
| `result.deliver` | `{id?, sink, target?}` → `Delivery` | "Insert again" / "Insert from history" |
| `result.copy` | `{id?, variant: "final"\|"original"\|"raw"}` → `{}` | Through the service's clipboard |
| `result.clear` | `{}` → `{}` | Delete the kept result; later `result.*` calls fail with `no_result` |
| `service.stop` | `{now?}` → `{}` | Stop once active and queued sessions finish; `now` cancels them first |
| `config.get` / `config.set` | `{}` → `Config` / `{patch}` → `Config` | `set` refused with `busy` while a dictation is active |
| `models.list` / `models.install` / `models.remove` | catalogue entries, progress via `event.models` | Whisper and cleanup models |
| `history.list` / `.delete` / `.clear` | added by `add-dictation-history` | |
| `stats.query` / `stats.clear` | added by `add-dictation-analytics` | |

`State`: `{sessions: [Session], last_outcome: {code, notes, at, id} | null, needs: ["model"]?}` with
`Session = {id, state: "starting"|"recording"|"paused"|"transcribing"|"cleaning"|"delivering", owner (the client
name from `hello`, or `cli`), started_at, recorded_ms, limit_ms, target_label, device, send}`. No text. Idle is an
empty list. In the last 30 seconds before the limit, `recorded_ms` advances once a second, so clients count down
without a timer (`add-voice-dictation` design 19). A client that loses its connection during a session treats that session as lost (ADR 0007).

Outcome codes: `inserted`, `sent` (change 6), `returned`, `copied`, `fallback_copied`, `kept`, `kept_paused_timeout`
(change 2), `no_speech`, `cancelled`, `error_no_mic`, `error_mic`, `error_model`, `error_internal`. Notes (added
freely): `joined_lines`, `unconfirmed`, `mic_lost`, `device_fallback`, `gpu_fallback` (the GPU engine crashed and
Earful now runs on the CPU, `isolate-speech-engine`), `cleanup_skipped` (change 3). Errors and notes MAY carry a
`reason` with more detail (`busy` with `queue_full`, `cleanup_skipped` with `timeout`). `fallback_copied` and `kept`
always carry one: `target_gone`, `insert_failed`, `too_large` or `clipboard_unavailable`.

### 4.2 CLI (for people, scripts and agents)

`earful <noun> <verb> [--json]` maps one to one onto the methods: `earful start --sink herdr-terminal
--terminal t7`, `earful finish`, `earful cancel`, `earful status --json`, `earful last --json`, `earful models
install base`, `earful config set …`, `earful version --json` → `{version, protocol}`, `earful service connect --json` → `{url, token}`,
`earful service stop [--now]`. The CLI is a WebSocket client: if no service is running, commands that need one start `earful serve` detached and wait up to 10 s (it starts in under 2 s; the margin is for a busy machine), or until it exits with an error; commands
that only read report that it is not running (`earful last` reads `last.json` itself). Every command returns within
about 1 s; long work (model download) reports progress through events.

### 4.3 Events (no state files)

Live information goes only to connections that subscribed (`events.subscribe`):

- `event.state`: the `State` above, within 250 ms of a transition.
- `event.level`: `{id, levels: [8 floats 0..1]}` at 10 Hz while recording.
- `event.models`: download progress while a download runs.
- `event.result`: the result, with text, for the session's own client.

Earful publishes no state through files. The only text in the runtime folder is `last.json` (0600), which the
service reads to answer `result.*` requests and which disappears at logout.

### 4.4 Sinks (inside the service)

```rust
trait Sink {
    fn kind(&self) -> Sink;                                              // return | clipboard | herdr-terminal
    fn check(&self, target: Option<&Target>) -> Result<(), CheckError>;  // at start: target exists
    fn deliver(&self, text: &str, opts: &DeliverOptions) -> Delivery;    // {code, reason?, notes}; never fails
}
```

The session joins the final text into one line before any sink gets it, and keeps it so (note `joined_lines`);
every clipboard write joins lines too, as a paste into a terminal could otherwise submit.

- `return`: the text goes to the client in `event.result` / `earful last`. The client inserts it.
- `clipboard`: `arboard` (Wayland data-control, or X11 on a display of this machine), then `wl-copy
  --sensitive` if installed. Text is cleared after `clipboard_clear_s` (X11 and `wl-copy`).
- `herdr-terminal`: `hc connect`, framed `terminal.attach` at the current size, never FOCUS or RESIZE, always one
  line (line breaks joined into spaces), as a bracketed paste when the terminal's modes, read
  from this delivery's attach right before the write, have it on, otherwise typed,
  control characters removed; with `send`, a carriage return after the paste, 64 KiB limit. Cargo feature `sink-herdr`, on in release builds.

### 4.5 herdr-voice mod ↔ herdr-app and Earful

- Gets `{url, token}` from `earful service connect --json` through `exec`, opens a WebSocket with herdr-app's
  `WebSocket.connect`, sends `hello` and subscribes to `state` and `level` events. It reconnects the same way after
  the service exits. Other `exec` calls are short CLI commands (setup, install).
- Key and palette commands through `nextCommand()`; outcome messages in the control itself, `notify()` only when the control is not on screen; placement through `layout()` +
  `layout.set` (and `layout.clone` for built-in layouts).
- Ships `earful.lock.json`: the Earful version, protocol and SHA-256 per platform it installs.

### 4.6 Files on disk

| What | Where | Mode |
|---|---|---|
| Config | `$XDG_CONFIG_HOME/earful/config.toml` | 0600 |
| Models | `$XDG_DATA_HOME/earful/models/` (`ggml-<id>.bin`; `<file>.partial` while downloading) | 0644 |
| Last result | `$XDG_RUNTIME_DIR/earful/last.json` (gone at logout) | 0600 |
| History (opt-out) | `$XDG_DATA_HOME/earful/history/YYYY-MM-DD.jsonl` | 0600, folder 0700, encrypted (ADR 0005) |
| Stats (opt-out) | `$XDG_DATA_HOME/earful/stats.jsonl` | 0600, encrypted (ADR 0005) |
| Binary (mod install) | `$XDG_DATA_HOME/earful/bin/<version>/earful`, `bin/current` → link | 0755 |
| Runtime | `$XDG_RUNTIME_DIR/earful/` (`connection.json`, lock, `last.json`) | 0700 |

## 5. Inside the service

- **Process:** one instance per user, guarded by `flock` on `earful.lock`. Tokio runtime for the WebSocket server and timers;
  audio on cpal's callback thread into a lock-free ring buffer. A release service makes itself not dumpable, so no other
  process of the person's reaches its memory or token through `/proc`.
- **Speech engine worker:** the speech engine (transcribe.cpp, ADR 0022) runs only in `earful-transcribe`, a child
  process the service starts, supervises, restarts and kills; the service links no engine. The worker is confined
  before it reads a model (no network, no other programs or processes, no writes but a GPU build's shader cache;
  with Landlock, reads only the models folder and, on a GPU build, what the driver needs; without Landlock, only
  catalogue models on the CPU), gets each checked model as an open file and the audio over a socket pair, and keeps the
  model warm across dictations. A crash or hang costs only the dictation it was running; a GPU crash falls back to the
  CPU. The service picks one of the builds installed with it (CPU, x86-64-v3, Vulkan) by the `backend` setting.
  How and why: `openspec/changes/isolate-speech-engine/design.md` until it is archived.
- **Session engine:** per session a state machine `starting → recording ⇄ paused → transcribing → cleaning →
  delivering → done`, with `cancel` from any state and errors ending the session with an outcome. `starting` lasts
  until the first audio frames arrive; clients tell people to speak only after that. One session may be capturing;
  change 1 also allows only one in total, change 6 lifts that to a queue (deliveries to the same target keep order).
- **Pipeline stages:** `capture` (cpal callback → ring buffer → 16 kHz mono frames) → `segment` (decides where audio
  is cut and marks silence; change 1 uses one segment for the whole recording, change 2 adds silence marks) →
  `transcribe` (a worker per model, fed segments in order) → `replace` → `cleanup` → `deliver`. Stages talk over
  bounded channels of `{session_id, seq, payload}`. Chunked transcription later replaces the `segment` stage and lets
  `transcribe` start before finish, with memory bounded to the open segment; nothing outside the engine changes.
- **Audio memory:** change 1 keeps the recording as 16-bit samples in memory (5 minutes ≈ 9.6 MB) and drops it after
  transcription. Audio is never written to disk.
- **Models stay warm** while the service runs and are dropped when it exits. The Whisper model is loaded during
  recording, so a cold start overlaps with speech.
- **Idle exit:** 10 minutes (configurable) with no active session, whether or not clients are connected; it closes
  their connections and waits for an open history unlock to end (ADR 0007).
- **Crash safety:** audio is memory-only, so a service crash loses that dictation. Clients see the connection close and
  report the session as lost (`error_internal`). A connection file left behind is replaced by the next service,
  which first takes the lock.
- **Binary choice for clients:** an `earful` on PATH wins when its protocol is new enough; otherwise the copy a
  client installed in `$XDG_DATA_HOME/earful/bin`; otherwise setup.

## 6. Repo layout

```
herdr-voice/                (the repo)
  README.md, CONTRIBUTING.md, AGENTS.md, CLAUDE.md   whole repo (ADR 0026)
  modules/                  every folder here is a module (ADR 0026)
   earful/                  module: Earful
    README.md, CONTRIBUTING.md, AGENTS.md, CLAUDE.md
    Cargo.toml              workspace
    crates/earful-proto/    protocol types, schema generation
    crates/earful/          engine, sinks, server, CLI → binary `earful`
    crates/earful-client/   Rust client (for native herdr-app and tests)
    crates/earful-engine-ipc/  the speech engine worker's protocol and the checks of its replies
    crates/earful-script/   test mode's script format, shared by the service and the test-mode engine worker
    crates/earful-transcribe/  the speech engine worker → binary `earful-transcribe`
    clients/ts/             @earful/client, generated from the schema
    schema/                 earful.openrpc.json (generated, checked in)
    tests/models/           real-model tests and speech fixtures (`add-voice-dictation` design 16)
   herdr-voice/             module: herdr-voice mod
    README.md, CONTRIBUTING.md, AGENTS.md, CLAUDE.md
    mod/                    main.js, mod.json, keys.json, earful.lock.json (released as folder herdr-voice/)
    tests/journeys/         user journeys as Playwright tests (ADR 0021)
   clerical/                module: clerical, a general CLI checker, standalone crate (ADR 0004)
    README.md, CONTRIBUTING.md, AGENTS.md, CLAUDE.md
  docs/                     this file, ADRs (docs/adrs/), research, install guides
  openspec/                 specs and changes for all modules (ADR 0001)
  scripts/check/            custom checks (ADR 0002)
  scripts/journeys/         journey runner: selection, step helper, herdr fixture, reporter (ADR 0021)
  flake.nix, justfile       the one environment and entry point, locally and in CI (ADR 0019)
  .devcontainer/            enters the Nix dev shell; nothing of its own
  .github/workflows/, .github/CODEOWNERS (the owner's paths only, ADR 0026)
```

ADRs and OpenSpec live only at the root; each module has its own user, contributor and agent documents. A module
uses another only through its published interface (ADR 0026).

## 7. Versioning and releases

- Earful: semver tags `earful-v0.1.0`; one tarball per Linux architecture (x86_64, aarch64), each with SHA-256.
  Each holds CPU builds (the baseline and, on x86_64, x86-64-v3) and a Vulkan build; `earful` uses the Vulkan one
  when the Vulkan loader and a device start, else the best CPU one (ADR 0023; `add-repo-foundation` design 5). Also a Nix package, and `cargo binstall` metadata.
- herdr-voice mod: tags `herdr-voice-v0.1.0`; the mod folder plus `RECIPE.md`, `preview.png` and `LICENSE`, marked Latest
  when stable. herdr.dev/mods installs `gallery/herdr-voice/`, a copy of the published release (`just gallery-gen`).
  Its `earful.lock.json` names the Earful release it was tested with.
- **Updates.** A PATH-installed Earful is updated by its package manager. The mod-installed copy is updated when the
  mod is: a new `earful.lock.json` makes the mod fetch and verify the new release into a versioned folder, switch a
  `current` link, and ask the running service to stop once idle (`earful service stop`), so no dictation is
  interrupted. Config, history and stats carry a format version and migrate forward on first start, keeping a
  backup. Models are never updated silently. Details in `add-earful-updates`.
- Protocol: its own semantic version, independent of Earful's and checked by `compat-check`. A breaking change
  needs a new major version and ships as one release of Earful and the mod together; the service never speaks an
  older major. On a mismatch the mod upgrades: if its own pinned Earful fits, it stops the running service once
  idle and starts its own; if the service is newer than the mod, the popup says "Update herdr-voice" (ADR 0010).

## 7a. Platforms and dependencies

| | Linux (first) | macOS (next) | Windows (later) |
|---|---|---|---|
| CPU | x86_64, aarch64 | Apple Silicon | x86_64 |
| Baseline | glibc 2.35 (built on Ubuntu 22.04) | macOS 13 | Windows 10 |
| Audio | ALSA (`libasound.so.2`); PipeWire and PulseAudio reach it through their ALSA plugins | CoreAudio; microphone permission | WASAPI |
| GPU | Vulkan loader (`libvulkan.so.1`), already required by herdr-app; CPU fallback | Metal | Vulkan or CPU |
| Clipboard sink | Wayland data-control or local X11 through `arboard`, else `wl-copy` | system | system |
| Install | `curl` and `sha256sum` (mod one-click), Nix, `cargo binstall` | same; Homebrew later | PowerShell, later |

herdr-app already guarantees a desktop session, a Vulkan driver and `curl` on Linux. Earful adds nothing to install by
hand: `libasound.so.2` ships on every desktop distribution we target. `[TO VERIFY]` that the Vulkan backend can be
loaded at run time, so a machine without a Vulkan loader (Earful without herdr) still starts on CPU.

## 8. Order of changes

0. `add-repo-foundation`: workspace, Nix dev shell, CI, schema tooling, release pipeline.
1. `add-voice-dictation`: Earful service (sessions, transcription, sinks, surfaces) and the herdr-voice mod.
2. `add-dictation-pause`: quiet means paused; audio keeps flowing; speech resumes.
3. `add-transcript-cleanup`
4. `add-dictation-history` (shows the original-vs-cleaned diff when change 3 is in)
5. `add-dictation-analytics`
6. `add-send-immediately`: finish with send, process in the background, start the next dictation meanwhile.
7. `add-earful-updates`: updating the mod-installed service and migrating its files.

2–7 depend on 1 and not on each other. Deferred: chunked transcription (a `segment` stage swap, see ADR 0015).

## 9. Open questions

- Settled: any client may finish or cancel any session; the herdr-voice key finishes only a recording it started in
  the focused pane. Pressed anywhere else while something is recording, it shows "Busy" with × to cancel and changes
  nothing.

- Settled: a connected client does not keep the service alive past the idle timeout (ADR 0007, ADR 0009).
- Upstream asks: a non-submitting `terminal.paste` in herdr-core (would simplify the herdr sink), and a slot in
  herdr-app's built-in layout that a mod can fill (would remove the layout copy).
- macOS: microphone permission is granted to the `earful` binary; check how that behaves when started by a GUI app.
