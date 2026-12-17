# Contributing to herdr-voice

This guide is for anyone who changes the herdr-voice mod, person or agent. The rules for the whole repo (how a
change is made, commands, conventions) are in the [root CONTRIBUTING.md](../../CONTRIBUTING.md); this file adds
what only the mod needs.

## Where things are

| Path | What it holds |
|---|---|
| `mod/` | The mod as released: `main.js` (the inline mic), `popup.js` (last result and settings), `setup.js` (first-run setup in the popup), `mod.json` (`"place": "none"`, palette entries, `version`), `keys.json` (the suggested key), `icons/`. `earful.lock.json` arrives with setup (task 7.6). |
| `mod/lib/` | Plain-JavaScript parts that import nothing from herdr, so Node tests them: `control.js` (what the mic shows, from Earful's state and outcomes), `known.js` (every protocol value the mod names, looked up in the generated tables, so a renamed value fails on load), `earful.js` (finding the binary, connecting), `rpc.js` (the JSON-RPC client), `install.js` (the Earful install from the lock file), `placement.js` (the mic in a layout), `leader.js` (one copy acts on commands), `keys.js` (the toggle key), `practice.js` (the practice dictation) and `protocol.js` (generated, below). |
| `scripts/` | `protocol.ts` (generates `mod/lib/protocol.js` from Earful's schema) with its test. |
| `tests/unit/` | Node tests of `mod/lib/`. |
| `tests/journeys/` | User journeys as Playwright tests (ADR 0018): J1.1 `dictate.journey.ts`, J1.2 `setup.journey.ts`, J1.3 `paste.journey.ts`, J1.4 `problems.journey.ts`, J1.5 `limits.journey.ts`, the shared setup in `helpers.ts` and `fake-agent.mjs`, a stand-in agent with an input line. How to write and run journeys is in the [root CONTRIBUTING.md](../../CONTRIBUTING.md#user-journeys). |
| `docs/journeys/` | Storyboards and GIFs generated from the journeys by `just journey-run`; do not edit. |
| `docs/demo.gif` | The README demo, generated from `demo.journey.ts` by `just journey-run`; do not edit. |

## How the mod talks to Earful

- **Only the public interface** (ADR 0003, ADR 0006): `earful version --json` to pick the binary (the one on PATH
  when its protocol fits, else `$XDG_DATA_HOME/earful/bin/current/earful`, else the setup badge), `earful service
  connect --json` for `{url, token}`, then the protocol over herdr's `WebSocket` (design 9).
- **The protocol table is generated.** Earful's TypeScript client cannot run in a mod (herdr's WebSocket has
  `read()`, not events, and mods run plain JavaScript), so `mod/lib/rpc.js` is a small hand-written JSON-RPC client.
  The method names with their required params, the event topics, the error numbers and the enum values it uses
  come from `modules/earful/schema/earful.openrpc.json` through `just mod-protocol-gen`, and
  `just mod-protocol-check` (in `just check`) fails when `mod/lib/protocol.js` is stale. Run `just
  mod-protocol-gen` after `just schema-gen`. Only the JSON-RPC framing in `rpc.js` is written by hand.
- **Timeouts.** Opening the WebSocket, `hello`, the subscription, the first `dictation.status` and
  `dictation.start` each give up after 10 s (`cx.sleep`); the mic then closes the connection, returns to idle and
  says "Couldn't start Earful". The token goes only to a `ws://127.0.0.1:<port>/` or `ws://[::1]:<port>/` URL.
- **No idle cost.** The mic connects on the first press and keeps the connection while Earful runs; when the
  service exits the mic shows idle and connects again on the next press. It runs no program and no timer while
  idle; timers only end timed forms (the check mark, notes).

## Setup and placement

Setup (design 21) is the popup's first view until it has ended. The palette opens it with `mod.open`, which needs
no copy of the mod in the layout. It installs Earful from `mod/earful.lock.json` (there is none until the first
Earful release, task 8.1; setup then asks for an `earful` on PATH), picks a model, binds the key, places the mic
(or a hidden copy for "Skip, use the key") and runs a practice dictation. Every placed copy gets each command;
`lib/leader.js` lets one act.

## Journeys

The journeys float the mic over herdr's tab node with `props.journey` (placing it is task 7.7), and run Earful's
test-mode build (`just earful-test-mode-build`, which `journey-run` and `journey-check` run first) with a script
per path. In a journey the mic records what it shows in shared `journey.shown.herdr-voice` (the popup in
`journey.shown.herdr-voice/popup`) for `expect(herdr).toShowInMod(...)`, and holds its timed forms until the step
that asserted them ends, so screenshots do not depend on timing. The pulsing "Starting" mic and the "Transcribing"
spinner hold still in journeys too (a screenshot waits for a still window); a script's `open_delay_ms` keeps a
dictation starting, and `devices` gives named microphones at steady levels for the device test. This needs both `props.journey` and
`HERDR_JOURNEY_SANDBOX=1` in the window's environment, which only the journey fixture sets; otherwise neither
happens and `journey-release` is ignored.

## Commands

The mod's recipes live in `justfile` here and are imported by the root `justfile`. Run `just` from the repo
root.

- `just herdr-voice-test`: the Node tests of `mod/lib/` and `scripts/` (part of `just test`).
- `just mod-protocol-gen`: writes `mod/lib/protocol.js` from Earful's schema; `just mod-protocol-check` fails when
  it is stale.
- `just mod-check` (root `justfile`): `herdr-app check` on `mod/`, headless, with its files under `.dev/`; the
  release recipes are in the root `justfile` too.

## Rules

- The mod is JavaScript on gpui-kit: no DOM, HTML or CSS, no Node APIs and no `setTimeout`.
- The installed `herdr.d.ts` and `gpui-kit.d.ts` are the truth about the API.
- Every mod change passes `herdr-app check` (`just mod-check`). `init()` returns early under `checking()`.
- Parts that do not need herdr go in `mod/lib/` and import nothing from `herdr` or `gpui-kit`, so they have Node
  tests.
- The mod uses Earful only through its published interface: the protocol schema and the generated TypeScript
  client (ADR 0003). `module-check` enforces it.

## Releases

The mod is released on its own with tags `herdr-voice-vX.Y.Z`, after the Earful release it pins (ADR 0003,
ADR 0016); the version is `version` in `mod/mod.json`. The release zip holds `mod/` (without the files `herdr-app
check` writes) and `RECIPE.md` and `preview.png` from this folder and the root `LICENSE`. How: [Releases](../../CONTRIBUTING.md#releases)
in the root CONTRIBUTING.
