# Tasks

Section 1 is one pull request; section 2 is the archive pull request.

## 1. The install and the journey hooks

- [x] 1.1 Failing tests first: the XDG folders with real `sh` (relative, empty, no `HOME`), the exact lock URLs
  (dot segments, other hosts, files, releases), curl's `--path-as-is` and `--max-filesize`, the shipped and the
  journeys' `journey.js`, the release's check, the journey project's overlay
- [x] 1.2 `dataHome`, `configHome`, `releaseUrl`, `parseLock`, the curl arguments; `lib/journey.js` and the views
  that read it (design 1 to 3)
- [x] 1.3 The fixture's overlay and no `HERDR_JOURNEY_SANDBOX`; `modPack`'s check; the journeys README, RECIPE.md and
  the change log

## 2. Archive

- [ ] 2.1 Archive the change
