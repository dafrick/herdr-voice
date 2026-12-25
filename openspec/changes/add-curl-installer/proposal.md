# Proposal

## Why

Installing the mod by hand takes four steps: find the release, download the zip, unzip it into a folder whose name
matters, and run `herdr-app check`. Most people stop at one of them. The owner decided on a one-line installer,
`curl -fsSL https://github.com/dafrick/herdr-voice/releases/latest/download/install.sh | sh`, published with each
mod release rather than served from `main`, and on a README that leads with it.

## What Changes

- **`install.sh`**, a POSIX shell script published as an asset of every herdr-voice release, with that release's
  version and its Earful version written in, and listed in its `SHA256SUMS`. `releases/latest` is always a mod
  release, since Earful releases are never marked Latest (`repo/mod-gallery`). It checks the platform and
  `herdr-app`, downloads that release's zip and `SHA256SUMS`, refuses a zip whose checksum differs, checks the build
  provenance when a recent `gh` is logged in, swaps the mod into Herdr's mods folder, runs `herdr-app check` and
  says what to do next. No root, no telemetry.
- **The release** writes `install.sh` from its template, `modules/herdr-voice/install.sh`, when it packs the mod,
  and refuses to publish without it or with one that differs from the template.
- **Checks**: `installer-check` runs shellcheck on the template and checks its placeholders (in `just check`);
  `installer-verify` checks that the latest release's `install.sh` is its tag's template with its version written
  in (the mod's release workflow, after publishing and in its nightly dry run).
- **The root README** gets a centred header with badges and links, a value headline, the demo, then Install: the
  line to give a coding agent, the curl line, requirements, the manual steps and NixOS. Also a short "What's new"
  and "Something wrong?".

## Capabilities

### New Capabilities

- `repo/curl-installer`: the release's `install.sh` and how it installs.

### Modified Capabilities

None.

## Impact

`modules/herdr-voice/install.sh` and its tests, `scripts/release.ts`, `scripts/lib/release.ts`, a new
`scripts/check/installer.ts`, the justfile, `herdr-voice-release.yml`, `ci.yml`'s `mod-release` filter, the dev shell
(shellcheck), the root README, the mod's README and change log, CONTRIBUTING "Releases". The first release that
carries `install.sh` is the next herdr-voice release; until then the README's curl line finds nothing.
