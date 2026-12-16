# Contributing to herdr-voice

This guide is for anyone who changes the herdr-voice mod, person or agent. The rules for the whole repo (how a
change is made, commands, conventions) are in the [root CONTRIBUTING.md](../../CONTRIBUTING.md); this file adds
what only the mod needs.

## Where things are

| Path | What it holds |
|---|---|
| `mod/` | The mod as released (`main.js`, `mod.json`, `keys.json`, `earful.lock.json`). For now a placeholder: `main.js` renders nothing and `mod.json` holds only the version. `earful.lock.json` comes with the first Earful release (`add-voice-dictation` task 8.1). |
| `tests/journeys/` | User journeys as Playwright tests (ADR 0018); how to write and run them is in the [root CONTRIBUTING.md](../../CONTRIBUTING.md#user-journeys). None yet. |
| `docs/journeys/` | Storyboards and GIFs generated from the journeys by `just journey-run`; do not edit. None yet. |

## Commands

The mod's recipes live in `justfile` here and are imported by the root `justfile`. Run `just` from the repo
root. There are none yet; `just mod-check` and the release recipes are in the root `justfile`.

## Rules

- The mod is JavaScript on gpui-kit: no DOM, HTML or CSS, no Node APIs and no `setTimeout`.
- The installed `herdr.d.ts` and `gpui-kit.d.ts` are the truth about the API.
- Every mod change passes `herdr-app check`; `just mod-check` (in `just check`) runs it headless.
- The mod uses Earful only through its published interface: the protocol schema and the generated TypeScript
  client (ADR 0003). `module-check` enforces it.

## Releases

The mod is released on its own with tags `herdr-voice-vX.Y.Z`, after the Earful release it pins (ADR 0003,
ADR 0016); the version is `version` in `mod/mod.json`. The release zip holds `mod/` (without the files `herdr-app
check` writes) and `RECIPE.md` and `preview.png` from this folder. How: [Releases](../../CONTRIBUTING.md#releases)
in the root CONTRIBUTING.
