# Tasks

Depends on `add-repo-foundation` (workspace, dev shell, CI, schema tooling, release pipeline).

## 1. Protocol

- [x] 1.1 Define protocol 1.0.0 types in `earful-proto` (hello, dictation.*, events.*, result.*, config.*, models.*, service.stop, State, outcome codes); generate the schema; verify `just schema-check` is clean
- [x] 1.2 Generate the TS client from the schema and add a round-trip test against a fake server
- [x] 1.3 Device tests in protocol 1.0.0, before its first release (design 17): `devices.monitor {devices?}` → `{test_id}`, `devices.unmonitor`, `event.devices` (topic `devices`) with the test id and each device's levels, only to the asking connection; serialized, unlisted names never opened; ended by unmonitor, the connection closing, a dictation starting or 60 s; `busy` while dictating; no audio kept (ADR 0013). Test-mode scripts gain `devices` (named steady tones) and `open_delay_ms`; tested end to end (levels per device, only for the asking client, replaced, stopped, ended by a dictation, device fallback, a slow microphone) and in the engine (ended with its connection)

## 2. Service shell

- [x] 2.1 `earful serve`: single instance (flock), WebSocket on `127.0.0.1:0`, `connection.json` 0600 in a 0700 runtime folder, JSON-RPC one message per frame, `hello` with token, features and sinks, `Host` and `Origin` checks; test handshake, `protocol_too_old`, `protocol_too_new`, no token, wrong token, foreign origin and host, a second instance exiting
- [x] 2.2 CLI as a WebSocket client that starts the service only for commands that need it (spawn detached, retry 2 s), `earful service connect --json`, `earful service stop [--now]`, output and errors per ADR 0004 (text, TOON, `--json`), passing `cli-check`; `version --json` without starting; test the first-request scenario and two concurrent starts
- [x] 2.3 Event subscriptions (`state`, `level`, `result`, `models`); test 250 ms publication and that no state files are written
- [x] 2.4 Idle exit with connected clients (connections closed), replacing a connection file left by a crash; test both

## 3. Config and models

- [x] 3.1 `config.toml` (model, language, vocabulary, rules, limit) with validation, atomic writes, `busy` while active; test invalid values and the busy case
- [x] 3.2 Model catalogue with checksums; `models.install` with `.partial` + verify + progress; test a corrupted download
- [x] 3.3 Missing-model reporting in `State.needs`; test

## 4. Recording and transcription

- [x] 4.1 cpal capture to memory, 16 kHz resample, RMS levels at 10 Hz as `event.level`; test with a fake input stream
- [x] 4.2 whisper-rs transcription with vocabulary prompt and language; model warm across sessions; test with a short WAV fixture
- [x] 4.3 Silence detection (energy gate, Silero VAD with trimming, no-speech probability) → `no_speech`; test with silence, noise and speech fixtures
- [x] 4.4 Replacement rules (single pass, whole words, raw kept); test the cascading case

## 5. Sessions

- [x] 5.1 Session state machine with start/finish/cancel, `busy` naming the owner, finish/cancel from any client; test transitions
- [x] 5.2 Recording limit with 30 s warning state; test with a short limit
- [x] 5.3 Last result in `last.json` (0600), `result.last`, `result.copy`, `result.deliver`, clear; test permissions and `no_result`
- [x] 5.4 Failure handling: microphone errors → `error_mic`, inference errors → `error_model`; test that the mic is released
- [x] 5.5 Fixes from the rc.1 UX trial. ALSA `null` is neither listed nor opened, also as the default. The capture worker checks for a stop between blocks, so `finish` returns while audio arrives faster than it drains. A cancel while recording or while capture finishes ends the session at once; the next start or device test waits up to 5 s for the release, else fails saying the microphone is still being released. Input over 2 s ahead of the clock within 3 s of the first audio ends with `error_mic`; later it stops the recording and keeps it. The 1 s stall watch starts with the first audio; the first audio gets 8 s, else `error_mic` saying the microphone sent no audio, and `earful start` waits 15 s to report it (also after a pending release). `earful serve` waits at most 3 s for blocking tasks at exit. Test sources deliver a late first frame (script `first_audio_delay_ms`) and audio faster than real time; tests for a prompt cancel during `finish`, the device list without `null`, a late first frame and no audio at all

## 6. Sinks

- [x] 6.1 Sink trait with `check` at start and `deliver`; `return` and `clipboard` sinks; test `target_not_found` and `clipboard_unavailable`; clipboard fallback for `target_gone`, `insert_failed` and `too_large`, never pressing Enter
- [x] 6.2 `herdr-terminal` sink behind `sink-herdr`: hc connect, framed attach at current size, bracketed-paste detection, sanitising, 64 KiB, plain typing with line breaks joined when bracketed paste is off; unit-test framing and sanitising
- [x] 6.3 Integration test against a real herdr-core: paste into a shell and into a fake agent; assert no CR and no resize; remote address case if available

## 7. herdr-voice mod

- [x] 7.1 Mod skeleton (`place: none`, palette entries, keys.json suggestion); binary resolution (PATH ≥ protocol, else data folder, else setup); connection through `earful service connect --json` and `WebSocket.connect`, reconnecting on the next press after the service exits; `herdr-app check` passes
- [x] 7.2 Inline mic: idle, recording (× meter ■), last-30-seconds countdown, transcribing spinner, check mark, badges (setup, kept, error), dimmed when no terminal; transitions; screenshots of each state
- [x] 7.3 Level meter from `event.level`, paused while the window is hidden; verify rate and idle silence
- [x] 7.4 Toggle via key, click and palette; start with sink `herdr-terminal` and `focused().terminal`; "Focus a terminal to dictate"; `busy` notification naming the other app
- [x] 7.5 Outcome notifications (none on success or cancel); popup with last result actions and settings (save disabled while active)
  - Readings in design 20. The protocol table the mod's own JSON-RPC client checks against is generated from the
    schema (`just mod-protocol-gen`, `mod-protocol-check`); `just mod-check` runs `herdr-app check`. The journeys
    show idle, dimmed, recording with the meter, the check mark, Discarded and the notes; Starting, Transcribing,
    the countdown, the badges and busy are covered by `tests/unit/control.test.ts` and shown in journeys J1.2,
    J1.4 and J1.5. Left for setup (7.6): the setup section of the popup, the `needs: model` badge (test mode
    reports `needs` from the models folder, so journeys would need a way to say a model is installed) and
    changing the toggle key in the popup (done in 7.10).
- [x] 7.6 Setup: one-click Earful install from `earful.lock.json` (curl, sha256sum, unpack, version check), update when too old, model pick and download progress
- [x] 7.7 Mic placement: "Add the mic" via `layout.set`; built-in layouts via `layout.clone` then `layout.set`; "Remove the mic"; verify on main and on a personal layout
  - 7.6 and 7.7: readings in design 21. Setup is in the popup (`setup.js`), opened from the palette with `mod.open`
    before anything is placed. Verified on a personal layout and on herdr-app's own "Herdr" (main) layout in
    journey J1.2 ("Herdr's own layout": the copy "Herdr + mic" is made and shown with the mic). Live levels per microphone in the "We
    can't hear you" list needed a protocol addition (a device test), so they came later, in 7.8. The key step changes
    keys.json only to add a free key; changing it later came in 7.10.
- [x] 7.8 Setup's "We can't hear you" with live levels per microphone (`devices.monitor`, task 1.3), picking one and
  starting the practice over; "The text looks wrong" offering the next larger model; Retry after a failed model
  download; Busy for the key in another pane while our dictation transcribes; Starting and Transcribing held still
  in journeys (design 20, 21)
- [x] 7.9 Live levels in the popup's microphone picker (spec "Choosing a microphone": "The popup SHALL list the input devices with a live level to test each"), with the device test of task 1.3
- [x] 7.10 The last J1 board gaps: change the toggle key in the popup (spec "Change the key", "Key locked while
  active"), with setup's key step: free keys only, the
  toggle's keys.json entry moved in place; journey J1.5 "Change the key". With it, J1.2 "Earful too old" and the
  last wording from comparing the J1 boards: the install row says "Install the dictation service" once, a taken key
  says "is already in use" without the action id, the popup spells keys as setup does, and Save stays visible
- [x] 7.11 Owner feedback on rc.1 (design 21, "Owner feedback on rc.1"): the palette entries and titles start with
  "Voice" ("Voice: start or finish", "Voice: cancel", "Voice: set up and settings"; the popup's title "Voice"); the
  Earful step says why it is needed (local speech to text, no audio leaves the machine); the key step is a picker of
  the free keys the popup offers (`keyPicks`, `writeToggleKey`), Ctrl+Space suggested; "Try it" steps aside into a
  window by the mic and practises with the real mic and key (the mic runs the practice dictation with sink `return`,
  setup follows it and shows "I heard: “…”"; key only: the key alone, with the bars in setup); a "Done" button closes
  setup at its end; "Run setup again" (S) at the top of the settings reaches setup after it has ended
- [x] 7.12 Owner acceptance of rc.1, the mic: with the mic removed (or skipped), the control still appears at its
  spot while it has something to say and disappears after (spec "Notifications in the control", "Mic not in the
  layout"); "Remove the mic" leaves the hidden copy, so the key keeps working, and works on a built-in layout's
  copy; the popup offers "Add the mic" whenever the mic is not shown; journeys: remove and add again on a personal
  layout and on the copy of a built-in one, and dictating with the mic removed
- [x] 7.13 Owner acceptance of rc.1, text size: the control's words, notes, actions and countdown at 14 px, judged in
  journey screenshots in light and dark themes (J1.6 "Words in the dark theme")
- [x] 7.14 Owner acceptance of rc.1, the popup: "Save changes?" (Save, Discard, Keep editing) when it closes with
  unsaved settings; Save disabled while nothing is unsaved; "Copied ✓", "Inserted ✓" and "Saved ✓" on the buttons;
  a model list with every size, which downloads a model that is not installed as setup does, with Cancel, not
  during a dictation, and asks before closing on a download under way; a language list by name; the microphone's
  "Change" opens a list (done in 7.9); "Run setup again" asks the same and then goes on into setup
- [x] 7.15 Owner acceptance of rc.1, Earful stopped mid-dictation (`pkill earful`): the control says "Dictation lost ·
  Earful stopped", not "Discarded" (spec "Service stops during a dictation"); journey J1.4 "Service stopped while
  recording"
  - 7.12–7.15: readings in design 22; journey J1.6 "Settings and the mic" (`settings.journey.ts`), and J1.3
    "Mic not on screen" now shows the control instead of a herdr notification. The model row was the one that
    cycled through values on a click; the microphone row already opened a list. On rc.1, "Remove the mic" took
    the mic out entirely, so no copy was left to answer the key.
- [x] 7.16 Mod fixes from the UX trial of rc.1 (design 23): "Voice: start or finish" opens setup before setup and
  passes the toggle on to the mic otherwise (`mod.open`; "Voice: settings" opens the settings); "Add the mic"
  switches to our copy when it exists (a stale `main-mic` from rc.1); "Insert again" after the pane closed goes to
  the focused terminal; `mic_lost` with `no_speech` says "Lost the microphone"; "Couldn't reach Earful" has Retry,
  the popup's first calls time out, a dropped connection is noticed and made again (#47), and setup connects once
  more after Earful's idle exit (only after a connection that worked a while; an action the drop failed runs once
  more); back-to-back dictations stay without a space (design 23); NixOS
  gets the Nix install line; journeys for each, and for "Start the dictation service". A service that starts
  slowly (a busy machine) is waited for: the CLI waits up to 10 s for a service it started instead of 2 s, and stops
  at once when that service exits with an error; setup says why a start failed, once (test script
  `start_delay_ms`)
- [x] 7.17 Setup and the settings offer to update the copy in Earful's data folder when the lock pins a newer
  release (reviews of #57, finding 2, and #58): it keeps serving dictation until then (no badge; setup's Earful
  step done, "Update Earful" beside it); versions in semver order with pre-releases; the old service asked to stop
  once idle (`service stop --json`), and while it still serves, or did not stop, the mod says so; a failed update
  offers Retry and leaves the old copy; a newer data copy and any fitting PATH copy are kept (design 10); journeys
  J1.2 "Earful older than the pinned release" and J1.7 "Earful out of date" (from the settings, and offline)
- [x] 7.18 The mic's slot in every layout, from the rc.2 hardware trial (design 24): a layout switched to after
  setup without the mic gets the hidden copy (in its file on the person's own layout, "Terminals + key" on herdr's
  Terminals and Herdr 98, or our copy that has the mic; on "Herdr" the toast mic, which dictates with herdr notifications); the
  hidden copy says once why the mic is not there ("This layout has no mic · the key still dictates" with "Add the
  mic" and "Not here"; "Mic removed · the key still dictates" and "No mic · the key dictates" with "Settings");
  "Voice: press the message's button" and "Voice: no mic spot in this layout" by key; the mic records for journeys
  only what it draws, and journey J1.8 "Without the mic" (removed, your own layout, Terminals, Herdr, Not here,
  every layout in turn) and J1.2 "Skip, use the key" check that every state of a dictation is drawn at the spot
- [x] 7.19 The popup's connection dropped under load (#47): herdr-app's WebSocket closes a connection once 8
  messages wait unread, which the microphone list's live levels (10 a second) reach when the machine is busy. The
  popup, setup and the mic connect again by themselves, after a wait that grows with each drop; the microphone list
  stays open and its test starts again; an action the drop failed tries again on a new connection, Insert again,
  Save and a model download only when never sent; an action's failure stays on screen; a key press or × during the
  mic's reconnect still finishes or cancels (by the CLI when no connection can be had), and a start sent before the
  drop is adopted; a status that does not answer is not a stop; the mod and Earful log how each connection ended
  (specs "Earful unreachable", "Connection drops while Earful keeps running during a dictation");
  `just journey-stress-run` reproduces it

## 8. Release

- [ ] 8.1 First Earful release through the foundation pipeline; fill `earful.lock.json`; verify the mod installs it on a clean user account
- [x] 8.2 README install and usage for both pieces, `RECIPE.md`, `preview.png`
- [ ] 8.2a Verify a fresh agent can follow the READMEs and `RECIPE.md` after the first release (lock file and tarball exist): install Earful from the tarball, add the mod from herdr.dev/mods (confirm the site finds the mod under `modules/herdr-voice/`), run setup on a clean user account
  - 2026-12-17, fresh agent on a headless NixOS box: the docs' fixes (published releases, the zip install, NixOS
    and herdr-app routes, `earful start` failing on a broken mic, `earful devices list`) are in. Installing the mod
    zip and `herdr-app check`, and Earful with Nix, now work as written there. Still open: herdr.dev/mods does not
    list the mod (`herdr.dev/mods/dafrick/herdr-voice` serves the home page), so the READMEs no longer send people
    there; setup and a dictation need a desktop with a microphone on a clean account.
- [x] 8.3 File the herdr-core `terminal.paste` request and the herdr-app mod-slot request
  - Not filed as new issues; the owner commented on the existing ones: https://github.com/herdrdev/herdr-core/issues/215#issuecomment-7786632275 and https://github.com/herdrdev/herdr-app/issues/1660#issuecomment-7786632852
- [x] 8.4 cargo-vet records for Earful's dependencies before the first release (ADR 0005), replacing the "audit before the first release" exemptions in `modules/earful/supply-chain/` (and clerical's toon-format): imported audits (Zcash and Ariel OS added), trust where justified, our own audits, or a narrowed exemption whose notes say what was and wasn't reviewed. Audited or trusted: tokio-tungstenite, tungstenite, getrandom (0.2 and 0.4), toon-format, rubato and its DSP crates except rustfft, ringbuf, hound (safe-to-run; test-mode only), ureq-proto, utf8-zero, rustls-webpki, sha2 and its RustCrypto dependencies, tempfile, fastrand, once_cell, zeroize, cc, find-msvc-tools, arboard, wl-clipboard-rs and most of the Linux clipboard stack. The remaining critical exemptions are task 8.6.
  - Own audits are AI-agent audits; their notes start with "AI-agent audit (not a human attestation; human review pending)" until a person reviews them (modules/earful/supply-chain/README.md, section 4). Trust notes say which entries are our own decisions (the rust-lang trusted publishers for cc-rs, libc and hashbrown; cuviper, mbrubeck and rust-lang-owner for crates the imported sets don't trust them for).
  - Still exempt with narrowed notes, not critical for 8.6: futures-util (imported deltas, no root), rustfft, x11rb, x11rb-protocol, wayland-backend, petgraph, nom, fixedbitset, quick-xml (compile time only), itertools (build only).

- [x] 8.5 CPU variants on x86_64 (design 18, "CPU level"): build a baseline variant with `GGML_AVX=OFF GGML_AVX2=OFF GGML_FMA=OFF GGML_F16C=OFF GGML_BMI2=OFF` beside the x86-64-v3 one in the same tarball; the entry point picks one from the CPU's features before loading a model, together with the Vulkan choice of design 5; test that it picks the baseline on a CPU without AVX2 and v3 on one with it
  - add-repo-foundation PR 1e: `earful-release-build baseline|v3`, the choice in `crates/earful/src/variant.rs` (unit tests with fake hosts: baseline without AVX2, v3 with it; integration tests with fake builds). Reopened after review; the release smoke test's `cpu_features` checks now pass (baseline without SSE3/AVX2, v3 with AVX2, FMA, F16C).
- [x] 8.6 Owner decision before the first Earful release: the critical crates cpal, alsa, alsa-sys, whisper-rs, whisper-rs-sys, aws-lc-rs, aws-lc-sys and ureq are still cargo-vet exemptions (due diligence recorded in their notes; aws-lc in design 6). Acceptable resolutions per crate: our own audit, an imported audit, or an exemption the owner accepts under ADR 0005 as documented due diligence. Decide whether the first release may ship with documented exemptions; record the decision (and for accepted exemptions, add "Accepted by @handle on <date>" to the notes)
  - Owner decision 2026-12-16: ship with documented exemptions; listed in the release notes.

## 9. Test mode and real-model tests

- [x] 9.0 Earful `test-mode` build feature (ADR 0018): audio from a WAV file or silence, scripted transcription (text, no speech, error) with delays, script format documented on `Script` in Earful's `script.rs` (Earful's `CONTRIBUTING.md` points there); off in release builds (`just release-features-check` in `just check`, and each release build runs the same `cargo tree` check for its variant before it builds, in `scripts/release.ts`); scripted and real input reach the same outcomes for text, no speech, error, a lost microphone and a cancel during transcription (`tests/models/service.rs`, with the real-model suite)
- [x] 9.0a Real-model tests in `modules/earful/tests/models/` per design 16: English and German fixtures with word error rate limits for `tiny` and `base`, vocabulary hints, silence, real recorded noise fixtures (public domain: typing, a cough, a lip smack, a room with a fan), a recording longer than one chunk, missing/corrupt/wrong-checksum model, a cut and resumed download, microphone lost mid-recording (fake device), cancel during transcription, service killed during transcription; `PATHS` narrowed to the audio, transcription, model and session code (design 18, "Real-model tests")
- [x] 9.0b A check that the mod and the CLI use only what their `NEEDED_PROTOCOL` has: generate the mod's tables and the methods the CLI calls from the schema of the newest release with that minor (for 1.0, `earful-v0.1.0-rc.1`'s `earful.openrpc.json`) and fail on anything they use that it lacks. Until then `modules/earful/CONTRIBUTING.md` ("Changing the protocol", step 4) asks for it by hand; 1.1.0 added no method, field or value, so 1.0 is safe so far

## 10. Journeys (ADR 0018)

- [x] 10.1 Journey J1.1 "Dictate into an agent" as Playwright tests in `modules/herdr-voice/tests/journeys/`; regenerate its storyboard
- [x] 10.2 Journey J1.2 "Install, first run and practice"; paths: PATH Earful reused, download and checksum failure, model pick, practice heard and not heard
- [x] 10.3 Journey J1.3 "When it can't paste as is"; paths: pasted, no speech, pane closed with "Copied to clipboard", no clipboard with "Couldn't copy · text kept", line breaks joined
  - 10.1 and 10.3: `modules/herdr-voice/tests/journeys/` (`dictate.journey.ts`: by key, by click, from the
    palette, cancel, no terminal focused; `paste.journey.ts`), storyboards in `modules/herdr-voice/docs/journeys/`.
    The `herdr` fixture now takes `journeyOptions` (floating blocks, Earful's test-mode build on PATH with the
    sandbox's own XDG folders), merges a mod's `keys.json`, and the `earful` fixture starts `earful serve
    --test-script` per path (`just earful-test-mode-build`).
- [x] 10.4 Journey J1.4 "Microphone, model and service problems"
- [x] 10.5 Journey J1.5 "Time limit, key in another pane, settings"
  - 10.2, 10.4, 10.5: `setup.journey.ts` (Earful on PATH with practice heard, download and model pick, checksum
    failure, practice not heard), `problems.journey.ts` (no microphone, microphone fails, no model, transcription
    fails, service dies while recording), `limits.journey.ts` (time limit, key in another pane, settings locked
    while recording). Earful's test mode gained a script model catalogue and `EARFUL_TEST_SCRIPT` for services the
    CLI starts; the fixture serves a release made of the test-mode build on a local server.

- [x] 10.6 The J1 paths the boards show that were not yet tests: J1.1 cold start (Starting), × while transcribing,
  switching panes while transcribing; J1.2 Ctrl+Space taken, model download fails, practice not heard with live
  levels and another microphone, text looks wrong, skip the practice, setup from the mic's badge; J1.3 the mic not
  on screen (a herdr notification); J1.4 picked microphone missing, microphone unplugged while recording; J1.5 ×
  on Busy, the key in another pane while transcribing
- [x] 10.7 J1.2 and J1.1 for task 7.11: the palette paths use the "Voice: …" names; the practice paths start and
  finish with the key and with the mic (click and ■) while setup waits in its window, check the mic's real states and
  "I heard", and end with Done; "Skip, use the key" practises with the key alone; Ctrl+Space taken picks F8 from
  the list; "Run setup again" from the settings; storyboards regenerated

## 11. End-to-end check

- [ ] 11.1 On a clean Linux account: install the mod from its folder, run setup, dictate into Claude Code, cancel one, dictate into a pane that closes, and confirm each outcome matches the specs
