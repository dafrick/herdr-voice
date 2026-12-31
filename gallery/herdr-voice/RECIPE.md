# herdr-voice: security-minded local dictation for Herdr on Linux

Talk to your coding agent instead of typing. herdr-voice adds voice dictation to Herdr App, and everything runs on
your own machine. Linux first (64-bit Intel/AMD and ARM).

![The herdr-voice mic, ringed in red, at the bottom right of the terminal area while you speak](https://raw.githubusercontent.com/dafrick/herdr-voice/main/modules/herdr-voice/docs/layout.png)

A small mic button floats at the bottom right of Herdr's terminal area. You click it, or press Ctrl+Space in a
terminal, and speak. The button grows into × / a level meter / ■ while it records; when you finish, your words are
typed into the input box of the terminal you started in, and not sent. Speech is turned into text on your machine by
Earful, a separate local service (https://github.com/dafrick/herdr-voice).

## What you see

A single control, 32 px high, a rounded card in Herdr's raised surface color, at the bottom right of the terminal
area (see the picture above). It floats over the terminals and never moves them. Its width animates (200 ms, ease-out) to fit what it shows:

- **Mic (idle):** 40 px wide, a 18 px mic icon in the foreground color. Dimmed to 45% opacity when no terminal is
  focused. A 7 px dot at the icon's top right can show: accent (Earful needs setup), working color (a result was
  kept), blocked color (the last attempt failed).
- **Recording:** 200 px wide: a 26 px square × button (muted), a meter of 8 bars (4 px wide, 4 px gap, 3 to 16 px
  high, foreground color, rounded 2 px), and a 26 px ■ button in the theme's blocked color (the stop color). In the last 30 seconds
  before the limit, a countdown ("29s", 14 px medium, working color) sits between the meter and ■ and the control
  grows 32 px.
- **Starting / Transcribing:** 110 to 200 px: a pulsing mic (while starting) or a spinning ring in the accent color
  (while transcribing, 900 ms a turn) and the word "Starting" or "Transcribing" in the muted color, 14 px. Hovering
  shows a × to cancel.
- **Done:** an 18 px check mark in the done color for about 2 s, or "Discarded" (muted, with a × icon) for about
  1.5 s.
- **Notes:** one line of 14 px text with a dot in the theme's status color (error: blocked, warning: working, drawn as a warning icon instead of a
  dot, info: accent) and at most one small action button ("Insert", "Show", "Change", "Set up", "Choose microphone"). Notes
  last about 6 s and are as wide as their text.
- **Popup:** an overlay with the last result (Copy, Copy without replacements, Insert again, Clear) and settings
  (microphone, toggle key, model, language, vocabulary, replacement rules `from = to`, recording limit, Save). The
  toggle key's "Change" offers only free keys and writes `keys.json` at once, locked while a dictation is active.
  Model and language are lists (every model with its download size, which downloads one not yet installed;
  languages by name). Buttons say on themselves that they worked ("Copied ✓", "Saved ✓"); Save is off while
  nothing is unsaved, and closing with unsaved settings asks "Save changes?" (Save, Discard, Keep editing).

Use only the theme's tokens (foreground, muted, accent, working, blocked, done, raised, hover) so it follows light
and dark.

## How it behaves

- **Start:** a left click on the mic, Ctrl+Space, or the palette entry "Voice: start/stop dictation". It starts with the focused terminal as the target. With no terminal focused it says "Focus a terminal to dictate" and starts
  nothing. If another dictation is running (here or from another app) it says "Busy · in <pane>" or
  "Busy · <app>".
- **Finish:** click ■, or press Ctrl+Space again (in the same pane; from another pane it says "Busy · in <pane>"
  and keeps recording). The text goes to the pane the dictation started in. Never send Enter.
- **Cancel:** click ×, or the palette entry "Voice: cancel". Nothing is typed or kept.
- **Result:** success and cancel never raise a Herdr notification. Failures show a note on the control. With the
  mic removed, the control still appears at its spot while a dictation runs and for its note, then goes away. If
  the pane closed or the paste failed, the text is put on the clipboard ("Copied to clipboard", with Insert to
  paste it into the focused terminal); if that fails too it is kept in the popup ("Couldn't copy · text kept",
  Show). Line breaks are joined into one line ("Joined into one line") so nothing is submitted by accident.
- **Right click** on the mic opens the popup at the microphone setting. The palette also has "Voice: settings",
  which opens setup until it has ended (done or skipped), then the last result and the settings. "Voice: setup"
  always opens setup. Herdr runs a mod's own commands only in a copy that runs, so the mod keeps an empty window that
  answers them until setup has ended (from setup's first opening) and in a layout said "Not here" to, where
  start/stop and the settings open the settings with "This layout has no mic" and "Add the mic". Where nothing of the
  mod runs (a fresh install before setup has opened, a layout that never had a copy of the mod), herdr reports an
  unknown command for every entry but "Voice: setup".
- **Uninstall:** "Voice: uninstall" asks once, "Also delete Earful, its speech models and its log?" (No by default), then
  removes what setup and the settings made, each only if it is still the mod's: `herdr-voice.*` lines in `keys.json`,
  the layout copies (`<layout>-herdr-voice`, and older versions' `<layout>-mic`/`<layout>-key`, recognised by the
  mic's float or the copy's title) with their `layouts.<name>` options in `settings.json`, the float in the person's
  own layouts, and the Earful service if setup installed it; on yes also `~/.local/share/earful/` and
  `~/.config/earful/`, never an `earful` on PATH (whose models and settings are those folders too, which the dialog says). It edits a file only if unchanged since read, shows what it removed
  and left, and deletes the mod's folder when its dialog closes.
- **Idle cost:** none. No timers and no connection while idle; the mod connects to Earful on the first press and
  again on the next press after the service exits.
- **Setup:** with no usable Earful or no speech model, the mic shows the accent dot and a press opens setup, a
  460 x 560 dialog of five steps, only the first unfinished one active, Enter runs its main button: (1) dictation
  service, saying why (a separate local service turns speech into text on this machine; no audio leaves it): use
  the `earful` on PATH if its protocol fits, else "Install" (download the release named in the mod's
  `earful.lock.json`, check SHA-256 with `sha256sum`, unpack into `~/.local/share/earful/`, no root, PATH untouched;
  a failed download or check installs nothing); (2) speech model: suggest `base`, download with progress; (3) toggle
  key: a list of the free keys among `ctrl-space` (suggested), `ctrl-alt-space`, `alt-shift-space` and `f8`; the pick
  goes into the person's `keys.json` `global` section as one new line, never replacing a binding; (4) the mic: "Add the mic"
  places a floating block `herdr-voice-mic` bottom right over the terminal area (on Herdr's own layout, in a copy
  named "Herdr + mic"; the original is untouched), or "Skip, use the key" (copy "Herdr + key", the mod hidden in it
  answers the key and shows a dictation's progress where the mic would be); the popup's "Remove the mic" leaves
  the hidden copy, and "Add the mic" brings it back; a layout switched to after setup without a copy gets the
  hidden copy (in its file; on Herdr's "Terminals" and "Herdr 98" in the "+ key" copy, written once; never on
  "Herdr", whose kept, empty window takes the key and dictates, showing the progress as herdr notifications), and
  the hidden copy says once why there is no mic, with "Add the mic" and "Not here" after a switch and "Settings"
  after Remove or Skip; (5)
  practice: setup steps aside by the mic and the person dictates once with the real mic or key; setup shows what it
  heard and types nothing; after 4 s of silence it lists the microphones. Setup ends with Done. The wording of each
  step is in the herdr-app-ui spec ("Guided first dictation", "A clear end to setup"). While setup is open the key
  never types into a terminal.

## Built from

- A Herdr mod folder `mods/herdr-voice/`: `mod.json` (`"place": "none"`, `version`, seven palette entries, an
  overlay dialog), `main.js` (a `View` that is the mic, or the popup when `props.view == "popup"` or opened as an
  overlay), `popup.js`, `setup.js` (the five setup steps), `uninstall-dialog.js`, `lib/*.js` (plain
  JavaScript: `control.js` the state of the control, `earful.js` finding and reaching Earful, `rpc.js` a JSON-RPC
  client, `install.js` the Earful installer, `keys.js`, `placement.js`, `manifest.js` what setup made, `uninstall.js`, `palette.js`, `result.js`, `practice.js`, `leader.js` which copy of the
  mod acts when there are several, `protocol.js` and `known.js` the protocol's names), `icons/*.svg` (mic, mic-off, stop, cancel, check, ring,
  warning, arrow-down), and `keys.json`: `{"global": {"ctrl-space": "herdr-voice.toggle"}}`.
- Commands: `herdr-voice.toggle`, `herdr-voice.cancel`, `herdr-voice.popup`, `herdr-voice.act` (the shown
  message's button, "Voice: press the message's button"), `herdr-voice.not-here` ("Voice: no mic spot in this
  layout"), `herdr-voice.uninstall` ("Voice: uninstall"); "Voice: start/stop dictation" is `herdr-voice.toggle` and
  "Voice: setup" is `mod.open`, which works before any copy of the mod is placed (palette titles start with "Voice: ";
  words: voice, dictate, speech, mic, setup).
- Herdr functions: `focused()`, `notify()`, `openOverlay()`, `exec()`, `theme()`, `props()`, `nextCommand()`,
  `WebSocket` from `websocket`, and gpui-kit's `div`, `svg`, `h_flex`, `View`.
- **It runs programs, writes files and uses the network.** Through `exec` it runs:
  - `earful version --json`, `earful service connect --json` (which starts the Earful background service if none
    runs) and `earful service stop` (setup, before it swaps in a new Earful);
  - `sh -c` to read `XDG_DATA_HOME` and `XDG_CONFIG_HOME` from the environment (a relative value is ignored, as the
    XDG spec says), and `uname -m`;
  - to install Earful in setup: `curl` (HTTPS only, at most 200 MiB, exactly the pinned release's tarball URL in
    `earful.lock.json`, from this project's GitHub release), `sha256sum` (the download must match the pinned checksum or nothing is installed),
    `tar`, `mktemp`, `mkdir`, `mv`, `ln`, `rm` and `diff`.
  It writes under `~/.local/share/earful/` (the install) and edits the person's `keys.json` (setup's key step and the
  popup's toggle key setting, which moves the toggle's entry to the picked key) and layouts (setup's mic step, and
  after setup the mic's spot in a layout switched to: the person's own layout file, or a new
  `layouts/<name>-herdr-voice.json` copy of herdr's Terminals or Herdr 98, each written only if unchanged since read),
  and, for "Voice: uninstall", deletes what it made (`rm`, and `sh -c 'sleep 1; rm -rf -- "$1"'` for its own folder). It opens a WebSocket to `ws://127.0.0.1:<port>/` only (Earful's token goes to loopback URLs
  and nowhere else). Earful, not the mod, reads the microphone and writes its own settings and models.
  Network use, all of it: (1) the download of the Earful release pinned in `earful.lock.json` (setup's install, or
  "Update Earful"), from this project's GitHub release, checked against its pinned SHA-256; (2) the speech models the person picks (in setup's
  model step or the settings), with a small voice activity model alongside the first, which Earful downloads over
  HTTPS from Hugging Face (`huggingface.co`, files pinned to one commit, each checked against its pinned SHA-256);
  (3) the WebSocket to Earful on `127.0.0.1`, which never leaves the machine. Nothing else; audio is never sent.
- **Earful** (https://github.com/dafrick/herdr-voice, release tarball `earful-<version>-linux-<arch>.tar.gz`) does
  the recording and speech to text with OpenAI's Whisper models. Dictation does not work without it. The mod uses an
  `earful` on PATH when its protocol is compatible (protocol 1), else one in `~/.local/share/earful/bin/current/`.
- Protocol: JSON-RPC 2.0 over that WebSocket: `hello` with the token first, then `events.subscribe` (state, level,
  result), `dictation.start` with sink `herdr-terminal` and the focused terminal as target, `dictation.finish`,
  `dictation.cancel`, `dictation.status`, `result.last`, `result.deliver`, `result.copy`, `result.clear`, `config.get`, `config.set`,
  `devices.list`, `models.list`.

## Watch out

- The mod needs Earful and a Whisper model, or pressing the key opens setup. The Earful install needs a release
  pinned in `earful.lock.json`. Without one the install step says to put `earful` on PATH.
  A build that skips this seems broken. Earful: Linux x86_64 or aarch64, glibc 2.35+, ALSA. On NixOS the release
  tarball cannot find `libasound.so.2`; there Earful comes from the repo's Nix package, on PATH
  (`nix profile install`, which builds it from source in a few minutes).
- `mod.json` has `"place": "none"`: the mic is in no layout until setup places it with `layout.set`. Never edit a
  built-in layout in place; make a copy first.
- Mods have no `setTimeout`; use `cx.sleep` for timers. Herdr's `WebSocket` has `read()`, not events, so the mod
  reads from it; keep the level meter to at most 12 redraws a second and pause it while the window is hidden.
- Never submit the text; never type into a terminal other than the one the dictation started in.
- The recording limit is 300 s by default (Earful's `limit_s`). If Earful stops during a recording the mic says
  "Dictation lost · Earful stopped".
- No recording is stored; do not add audio storage. The only network access is the Earful release from GitHub
  and the speech models the person picks from Hugging Face, both checked against pinned SHA-256s, plus the
  localhost WebSocket to Earful; add no other remote call.

## Done when

- `herdr-app check` passes on the mod folder.
- With a terminal focused, Ctrl+Space turns the mic into × / meter / ■; the meter's bars move with your voice and
  rest at 3 px in silence.
- Pressing Ctrl+Space again types your words into that terminal's input box, shows a check mark for about 2 s, and
  sends nothing.
- × discards: "Discarded", nothing typed.
- With no terminal focused the mic is dimmed and a press says "Focus a terminal to dictate".
- Closing the pane before finishing leaves the text on the clipboard with an Insert button.
- With no Earful the mic shows the accent dot and a press opens setup.
- Setup's practice step types nothing into any terminal and shows what you said.
