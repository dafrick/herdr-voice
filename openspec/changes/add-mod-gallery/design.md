# Design

## 1. The folder

The gallery reads a folder with `RECIPE.md`, `preview.png` and `mods/<name>/mod.json`, and optionally `keys.json`.
`gallery/herdr-voice/` is that folder for herdr-voice. The release zip holds the mod folder, `RECIPE.md`,
`preview.png` and `LICENSE` at one level; the folder keeps `RECIPE.md` and `preview.png` at its top and puts every
other file, the licence included, in `mods/herdr-voice/`, so an install carries the licence as the zip does. The
mod's `keys.json` goes to the top, beside `RECIPE.md`: herdr.dev/mods reads it there (`hasKeys`), and herdr-app's
instructions for installing a mod merge that file into the person's keys, asking before replacing a key they use.
0.1.0 and 0.1.1 kept it in `mods/herdr-voice/`, and the gallery showed no keys. Setup still binds the key for
anyone who unzips the release by hand, and leaves it alone when an install already bound it.

The gallery shows `preview.png` only when it is a plain static PNG of sane size; it showed no picture for 0.1.0 to
0.1.2, whose `preview.png` was an animated PNG (add-gallery-pictures design 5).

## 2. Only through a release

The folder follows the mod release as the mod's lock follows the Earful release: after `herdr-voice-vX.Y.Z` is
published, `just gallery-gen X.Y.Z` downloads `herdr-voice-X.Y.Z.zip` and `SHA256SUMS`, refuses a zip whose
checksum differs, and replaces the folder (written beside it first, so a failure changes nothing). The change is
its own pull request, unless that pull request also changes the `gallery` check (as #147 did).

## 3. The check

`just gallery-verify` reads the version from `gallery/herdr-voice/mods/herdr-voice/mod.json`, downloads that
release as `gallery-gen` does, and names each file that is missing, extra or different. It goes online, so it is
a CI job of its own (`gallery`, on a change to the folder or the check), which `required` waits for, like
`earful-lock`. Only a 404 means a release is not published; another HTTP error or a network failure is tried three
times in all, with a growing wait, then fails with that error, locally and in CI. With no folder it passes with a note:
there is none before the first release after this change. The folder runs no journeys and no local checks: it is a
copy of files that were checked when they were released.

## 4. Latest

`gh release create` makes a draft, and `gh release edit --draft=false` publishes it. GitHub marks the newest
release Latest unless told otherwise, and an Earful release is published before the mod release that pins it, or
alone. Publishing therefore passes `--latest` for a stable herdr-voice release and `--latest=false` for every other
release.
