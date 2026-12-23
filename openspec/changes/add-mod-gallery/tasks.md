# Tasks

Sections 1 and 2 are one pull request; section 3 is the archive pull request.

## 1. The gallery folder

- [x] 1.1 `scripts/check/gallery.ts` (designs 1 to 3): failing tests first for the layout, a folder that is the
  release, no folder, a changed, missing and extra file (a `keys.json` in `mods/herdr-voice/`), an unpublished version, an unreadable
  `mod.json`, a checksum that differs, a 404 not retried, another HTTP error and a network failure retried and then
  failing with their error, and writing (it replaces the
  folder; an unpublished version changes nothing)
- [x] 1.2 `just gallery-verify` and `just gallery-gen`; CI's `gallery` job and its filter, in `required`; `actions-check`
  fails when `required` reads a job it does not need or needs one it never reads (test first)
- [x] 1.3 The folder runs no journeys and no local checks: tests first in `select.test.ts` and `quick.test.ts`

## 2. Latest and docs

- [x] 2.1 `undraftArgs` (design 4): a failing test first that a stable mod release is Latest and an Earful release
  or a pre-release is not
- [x] 2.2 CONTRIBUTING "Releases", the mod's CONTRIBUTING and `docs/architecture.md`

## 3. Archive

- [ ] 3.1 Archive the change
