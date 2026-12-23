# Proposal

## Why

Talking to coding agents is faster than typing long prompts, but herdr-app has no voice input. The only
herdr-app dictation mod (Theyisuskill/herdr-voice) depends on Voxtype, Python, systemd and Wayland tools,
polls every second, and rewrites other programs' config. We want local Whisper dictation on Linux that installs
in one click from herdr, never submits for the person, and whose engine other apps (a native herdr-app
integration, T3 Code) can reuse.

## What Changes

- **Earful**, a new local dictation service (Rust, one `earful` binary): records the microphone, transcribes
  with Whisper on the machine, and delivers the text through a sink the client picks: `return`, `clipboard` or
  `herdr-terminal`. It starts on demand, serves all of a user's clients, and exits when idle. Clients reach it
  through a JSON-RPC protocol over a local WebSocket, or a matching CLI. It knows nothing about any UI.
- **herdr-voice**, a new herdr-app mod and the first Earful client: an inline mic at the bottom of the terminal
  area in three animated sizes (minimal, small, expanded) plus a notification form, a "Starting" state so the
  person knows when to speak, Ctrl+Space (configurable), microphone choice (system default by default), a result
  and settings popup, and first-run setup that installs Earful, a model and the mic's place in the layout with one
  click each, then ends with a guided practice dictation.
- Text reaches herdr terminals as a bracketed paste through herdr-core's documented API, never followed by
  Enter; where bracketed paste is off, line breaks are joined into spaces. If the text cannot be inserted (pane closed, insert failed, too large), it goes to the clipboard and the control says so; it is never typed elsewhere.
- Releases: Earful tarballs for Linux x86_64 and aarch64 (plus Vulkan), a Nix package; the mod as a shareable
  herdr mod with a lock file pinning the Earful release it installs.

Depends on `add-repo-foundation`. Out of scope: macOS and Windows builds, hold-to-talk on a key or the mic (the
owner prefers a toggle: press to start, press again to finish), streaming text while speaking, chunked transcription, voice commands, Herdr TUI, and UIs other than the herdr-app mod.
Follow-ups: `add-dictation-pause`, `add-transcript-cleanup`, `add-dictation-history`,
`add-dictation-analytics`, `add-send-immediately`, `add-earful-updates`. Deferred: chunked transcription (`add-chunked-transcription`, not
scheduled); the pipeline is staged so it can be added later (ADR 0015).

## Capabilities

### New Capabilities

- `earful-service`: lifecycle (on demand, one per user, idle exit), local WebSocket and CLI interfaces, the
  versioned contract, and standalone use without herdr.
- `dictation-session`: one dictation from start to finish across all clients: start, finish, cancel, the limit,
  states, level publishing, the last result, failure handling.
- `speech-transcription`: local Whisper transcription: models, language, vocabulary, replacement rules, privacy.
- `text-delivery`: sinks (`return`, `clipboard`, `herdr-terminal`) and the herdr rules: fixed target, never
  submitted, bracketed paste, sanitising, size limit, missing target.
- `herdr-app-ui`: the herdr-voice mod: the inline mic's sizes and states, level meter, key and palette,
  notifications in the control, microphone choice, popup, setup with a practice dictation, one-click Earful
  install and mic placement.

### Modified Capabilities

None.

## Impact

- New code: `modules/earful/crates/earful-proto`, `modules/earful/crates/earful`, `modules/earful/crates/earful-client`,
  `modules/earful/clients/ts`, `modules/herdr-voice/mod/`.
- Depends on herdr-app's mod API (`exec`, `WebSocket.connect`, `focused()`, `notify()`, `nextCommand`, `layout()`,
  `layout.set`, `layout.clone`), herdr-core's API through `hc connect` (protocol generation 1), ALSA (provided by
  PipeWire and PulseAudio), whisper.cpp.
- Writes only to Earful's own folders (config, data, runtime) and, after the person's click, the herdr-app mod
  folder and a layout. See `docs/architecture.md`.
