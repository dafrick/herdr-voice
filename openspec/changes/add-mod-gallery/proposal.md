# Proposal

## Why

herdr.dev/mods lists public repositories with the `herdr-mod` topic and installs a mod from the default branch's
HEAD, not from a release. Our `main` holds the mod as it is being changed, so a gallery user would get untested
work. The owner decided that the gallery gets only published releases, from a folder of its own. On GitHub, the
release marked Latest is whichever came last, often Earful's, while people come for the mod.

## What Changes

- **`gallery/herdr-voice/`**: `RECIPE.md` and `preview.png` (the card), the mod's `keys.json` beside them, where
  the gallery and installers read it, and `mods/herdr-voice/` (the rest of the release zip), exactly a published
  release.
- **`just gallery-gen <version>`** writes it from the published release zip, checked against its SHA256SUMS.
- **`just gallery-verify`**, CI's `gallery` job when the folder changes: fails when the release its `mod.json`
  names is not published, or the folder differs from it.
- **Latest:** publishing marks a stable herdr-voice release Latest, and an Earful release or a pre-release never.
- **CONTRIBUTING "Releases"**: the gallery pull request follows the mod release.

## Capabilities

### New Capabilities

- `repo/mod-gallery`: the gallery folder and which release is Latest.

### Modified Capabilities

None.

## Impact

`scripts/check/gallery.ts`, `scripts/release.ts`, the justfile, `ci.yml`, the journey selector and quick-check's
rules (the folder runs no journeys and no local checks), CONTRIBUTING, the mod's CONTRIBUTING and
`docs/architecture.md`. No folder is written yet: the first comes after the next release, so the card carries the
title and pictures of add-gallery-pictures.
