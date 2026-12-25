# Design

## Context

A mod cannot read its environment, so the mod runs `sh -c` to read the XDG folders. The journeys install the mod
by copying `modules/herdr-voice/mod/` into a sandbox's herdr home (`scripts/journeys/lib/herdr.ts`), write a lock
that points at a fixture server on `127.0.0.1` (`earful.serveRelease`), and need the mod to report what it shows
and hold its timed forms (`toShowInMod`, ADR 0021). Until now both hooks were turned on by `HERDR_JOURNEY_SANDBOX=1`
(add-voice-dictation design, the journey hooks and the install), which the fixture set.

## Decisions

### 1. The XDG folders, as Earful reads them

`sh` decides, so the mod passes it nothing: `$XDG_DATA_HOME` when it starts with `/`, else `$HOME/.local/share`
when `HOME` does, else nothing (`lib/earful.js`, `dataHome`, `configHome`). Earful's `paths.rs` makes the same
choice, so the mod installs Earful into the folder Earful uses, and uninstall deletes only those folders. The
uninstall dialog uses the same function instead of its own.

### 2. Exact lock URLs

`parseLock` builds the one URL each platform may have, `releaseUrl(version, key)`, the same as
`scripts/lib/release.ts` (`assetUrl`, `earfulTarball`), and compares for equality. With the version checked as
semver (no `/`, no build part), no dot segment, other host, port, user info, query or other release fits. curl
also gets `--path-as-is`, so it never rewrites the path, and `--max-filesize` of 200 MB (a tarball is about 30 MB).
curl refuses a larger `Content-Length` at once, which GitHub always sends; a server that sends none is stopped past
the limit only by curl 8.4 or newer, and the SHA-256 check refuses what an older curl let through.
`lock-check` already holds the repo's lock to the same URLs.

### 3. Journey hooks in a file the release checks

The hooks live in `mod/lib/journey.js`: `JOURNEY` (journey mode; the mic and the uninstall dialog still also need
their layout's `journey` prop) and `testRelease(url)` (a download besides Earful's releases). Shipped, they are
`false` and a function that returns `false`. A module's `tests/journeys/overlay/` is laid over the sandbox's copy
of its mod after the copy (`Mod.overlay`, found by `projects.ts`); herdr-voice's overlay turns journey mode on and
accepts `http://127.0.0.1:<port>/<file>`, one path segment. The release (`modPack`) refuses a mod whose
`lib/journey.js`, without comments, is not the shipped form, so a release cannot carry the overlay by mistake.

Considered: rewriting the lock's URLs through a fake `curl` on the sandbox's PATH. It needs a PATH folder in every
setup journey and a second program to keep in step with the installer's arguments, for the same result.

## Risks

- Journey mode is now on from a view's first frame instead of after an `sh` round trip; the journeys show whether a
  timed form depends on that delay.
