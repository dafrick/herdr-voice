# 0016. Let the mod install a pinned, verified Earful; prefer a suitable one on PATH

- Status: Accepted
- Date: 2026-12-13
- Authors: @dafrick
- Scope: `modules/herdr-voice/**`
- Change: add-voice-dictation
- Supersedes: none
- Overrides: none
- Enforced by: `test`, review

## Summary

In the context of a herdr-app mod that needs a separately released service, facing people who expect a mod to
"just work" and others who manage their tools with Nix or Homebrew, we decided that the mod installs the Earful
release named in its lock file with one click, verified by SHA-256 and without root, and uses an `earful` on PATH
instead when its protocol fits, and not bundling Earful inside the mod nor requiring a package manager, to achieve
a seamless install that still respects independent installs, accepting a download step and the update logic that
comes with it.

## Context

herdr-app mods are folders of JavaScript and assets; bundling native binaries for every platform in each mod
release would be large and hard to verify. People should still be able to install Earful on its own (ADR 0006).
The mod can run `curl` and `sha256sum` through `exec` and write files in the person's folders. Updates must never
interrupt a dictation (`add-earful-updates`).

## Options considered

1. **Bundle Earful binaries in the mod**: no download, but heavy mod releases and per-platform packaging.
2. **Ask people to install Earful themselves**: no installer code, but a poor first run.
3. **One-click install of a pinned release, PATH copy wins if it fits**: smooth first run, no root, respects Nix
   and Homebrew users.

## Decision

- The mod MUST ship `earful.lock.json`: the Earful version, the protocol version it needs, and a URL and SHA-256 per
  platform.
- Setup offers "Install"; the mod downloads, verifies and installs the pinned release in Earful's data folder
  (`add-voice-dictation` design 10). It MUST NOT change PATH or need root.
- When an `earful` on PATH reports a protocol that fits, the mod SHOULD use it and install nothing.
- A copy the mod did not install MUST NOT be replaced.
- CI MUST refuse a lock file that names a release that does not exist or whose checksums differ.

## Consequences

- Mod updates can carry Earful updates; the swap waits until the service is idle (`add-earful-updates`).
- We maintain a small installer in JavaScript and must keep release asset names stable.

## Links

- ADR 0003, ADR 0006, `openspec/changes/add-earful-updates/`.
