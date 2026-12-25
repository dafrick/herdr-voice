# Proposal

## Why

A security review of the mod found three weak spots in how it installs Earful and how its test hooks are switched:

- It used `XDG_DATA_HOME` and `XDG_CONFIG_HOME` as they were, also when relative. The XDG spec says to ignore a
  relative value, and Earful does, so the mod could install Earful where Earful never looks, relative to whatever
  folder herdr runs in.
- It accepted any lock URL that started with Earful's release prefix. Dot segments (`../`) pass such a test and
  curl removes them, so a lock could point anywhere on github.com. The download also had no size limit.
- The shipped mod read `HERDR_JOURNEY_SANDBOX` from its environment (with an `sh -c` on every machine), and with
  it accepted a plain-HTTP lock URL on loopback and changed how it behaves. A test switch that anyone's environment
  can set does not belong in the released mod.

## What Changes

- A relative or empty `XDG_DATA_HOME` or `XDG_CONFIG_HOME` is ignored: the mod uses `$HOME/.local/share` or
  `$HOME/.config`, and nothing when `HOME` is not absolute either.
- Each URL in `earful.lock.json` must be exactly the locked version's tarball for its platform on Earful's GitHub
  releases. curl gets `--path-as-is` and `--max-filesize` (200 MB).
- The mod's journey hooks move into `mod/lib/journey.js`, shipped turned off. The journeys lay their own copy over
  the sandbox's mod (an overlay folder per module), and the release refuses a mod whose `journey.js` is not the
  shipped form. The mod no longer reads `HERDR_JOURNEY_SANDBOX`, and the journey fixture no longer sets it.

## Capabilities

### New Capabilities

- `herdr-voice/install-safety`: what the mod's install trusts: the XDG folders, the lock's URLs, the download's
  size, and no environment switch for test hooks.

### Modified Capabilities

None.

## Impact

`modules/herdr-voice/mod/` (`lib/install.js`, `lib/earful.js`, `lib/journey.js`, the views that read journey
mode), its unit tests, `tests/journeys/overlay/`, the journey fixture (`scripts/journeys/lib/herdr.ts`,
`projects.ts`, `playwright.config.ts`), `scripts/release.ts`, the mod's `RECIPE.md` and change log. It reaches
people with the next mod release.
