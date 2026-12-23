# Contributing to herdr-voice

This guide is for anyone who changes the herdr-voice mod, person or agent. The rules for the whole repo are in the
[root CONTRIBUTING.md](../../CONTRIBUTING.md); this file adds what only the mod needs and the code does not say.

## Where things are

| Path | What it holds |
|---|---|
| `mod/` | The mod as released: `main.js` (the inline mic), `popup.js` (last result and settings), `setup.js` (first-run setup), `uninstall-dialog.js` ("Voice: uninstall"), `mod.json`, `keys.json` (the suggested key), `icons/`. |
| `mod/lib/` | The parts that import nothing from herdr, so Node tests them (`tests/unit/`). `protocol.js` is generated. |
| `scripts/` | `protocol.ts`, which generates `mod/lib/protocol.js` from Earful's schema. |
| `tests/journeys/` | The user journeys; how to run them is in [their README](tests/journeys/README.md). |
| `docs/`, `preview.png` | The README's pictures and the gallery card, generated from the journeys by `just journey-run` ([which journey makes which](tests/journeys/README.md)); do not edit. |

To try the mod from a clone, copy `mod/` to `mods/herdr-voice/` in your Herdr home instead of unzipping a release
(the folder must be called `herdr-voice`), then run `herdr-app check` on it.

## How the mod talks to Earful

- **Only the public interface** (ADR 0003, ADR 0006): `earful version --json` to pick the binary (the one on PATH
  when its protocol fits, else `$XDG_DATA_HOME/earful/bin/current/earful`), `earful service connect --json` for
  `{url, token}`, then the protocol over herdr's `WebSocket`.
- **The protocol table is generated.** Earful's TypeScript client cannot run in a mod (herdr's WebSocket has
  `read()`, not events, and mods run plain JavaScript), so `mod/lib/rpc.js` is a small hand-written JSON-RPC client.
  Everything else it uses from the protocol comes from Earful's schema: run `just mod-protocol-gen` after
  `just schema-gen`, and `mod-protocol-check` fails when you forget.
- **The token** goes only to a `ws://127.0.0.1:<port>/` or `ws://[::1]:<port>/` URL.
- **No idle cost.** The mic connects on the first press and runs no program and no timer while idle; timers only
  end timed forms (the check mark, notes).
- **Every placed copy** of the mod gets each command; `lib/leader.js` lets one act.

## Rules

- The mod is JavaScript on gpui-kit: no DOM, HTML or CSS, no Node APIs and no `setTimeout`.
- The installed `herdr.d.ts` and `gpui-kit.d.ts` are the truth about the API. `just mod-check` writes
  `gpui-kit.d.ts` and `jsconfig.json` into `mod/` for your editor; git ignores them.
- Every mod change passes `herdr-app check` (`just mod-check`). `init()` returns early under `checking()`.
- Parts that do not need herdr go in `mod/lib/` and import nothing from `herdr` or `gpui-kit`, so they have Node
  tests.
- The mod uses Earful only through its published interface: the protocol schema and the generated TypeScript
  client (ADR 0003). `module-check` enforces it.

## Releases

The mod is released on its own with tags `herdr-voice-vX.Y.Z`, after the Earful release it pins (ADR 0003,
ADR 0016); the version is `version` in `mod/mod.json`. The release zip holds `mod/` with `RECIPE.md` and
`preview.png` from this folder and the root `LICENSE`. herdr.dev/mods installs the copy of a release in the root
`gallery/herdr-voice/`, written after each release. How: [Releases](../../CONTRIBUTING.md#releases) in the root
CONTRIBUTING.
