# Design

## 1. A release asset, not a file on `main`

`releases/latest/download/install.sh` resolves to the newest stable mod release, because only a stable herdr-voice
release is marked Latest (`undraftArgs`). The script there is the one reviewed and tagged with that release, its
version is written in, and its checksum is in the same `SHA256SUMS`, so it never installs a zip from another release
and never runs code that only exists on `main`. `mod-pack` writes `dist/herdr-voice/install.sh` from
`modules/herdr-voice/install.sh`, replacing `@VERSION@` with the mod's version and `@EARFUL_VERSION@` with the
version in `earful.lock.json` (for the NixOS note). Each placeholder is on exactly one line; a template without them
is refused, and the template itself, run directly, stops and says to use a release's. The workflow attests the
script with the zip.

## 2. What the script does

1. Everything is in a function called on the last line, so a cut-off download runs nothing.
2. It stops unless `uname -s` is Linux and `uname -m` is x86_64 or aarch64 (the platforms Earful is released for).
3. It stops unless `herdr-app` is on PATH, naming https://herdr.dev/download. `HERDR_APP_HOME` does not lift this:
   the script needs `herdr-app` for its check, and a Herdr outside PATH can be put on it for the one command. It
   chooses only where the mod goes: `${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/herdr-voice`. A relative
   `HERDR_APP_HOME`, or no absolute `HOME` without it, is refused before anything is downloaded.
4. It downloads `herdr-voice-<version>.zip` and `SHA256SUMS` from that release's download URL into a temporary
   folder (`mktemp -d`, removed by a trap on exit and signals), with curl limited to HTTPS and TLS 1.2 or newer.
5. It compares the zip's SHA-256 (`sha256sum`, or `shasum -a 256`) with its line in `SHA256SUMS` and stops on a
   difference or a missing line.
6. When `gh` 2.49 or newer is on PATH and logged in to github.com, it runs `gh attestation verify --hostname
   github.com` on the zip and says so. A failure stops the install ("could not verify the build provenance": gh's
   exit code does not tell a failed verification from no network or a rate limit), and the message names
   `HERDR_VOICE_SKIP_PROVENANCE=1`, which skips the check and says so. Otherwise it says the check was skipped and
   why. It is never required. The check covers the zip only: someone who can replace release assets can replace the
   script too, so the README's read-first steps show `gh attestation verify install.sh`.
7. It unpacks the zip (`unzip`, or `python3 -m zipfile`) into a folder made by `mktemp -d` in the Herdr home, next to
   `mods/`, so the swap is a rename on one filesystem, and runs `herdr-app check` on it there. A failed check leaves
   an existing install as it was.
8. The swap: an existing `mods/herdr-voice` is renamed into that folder as `previous`, the new one renamed into place,
   and the folder, with the old install in it, removed. HUP, INT and TERM are ignored during the two renames, and a
   flag marks the swap done. If it is not done when the script exits, the old install goes back into place when that
   is free; otherwise it stays in that folder, which is not removed, and the script prints where. Nothing outside the
   script's own folders is ever removed.
9. It prints the next steps (restart Herdr, run "Voice: setup") and, when `/etc/NIXOS` exists, the README's NixOS
   note with the Earful version written in.

No sudo, no other network use, nothing sent anywhere.

## 3. Testing the script

`HERDR_VOICE_INSTALL_BASE` replaces the release's download URL, for tests only: the script says it is in use, and
allows plain http only on 127.0.0.1 or localhost, with no user part in the URL. The tests
(`modules/herdr-voice/scripts/install.test.ts`) render the template, serve a zip and `SHA256SUMS` from a local HTTP
server, and run `sh` with a PATH of only the tools the script may use, a fake `herdr-app` and, in one case, a fake
`gh`: a good install, a checksum mismatch refused with nothing written, a reinstall over an existing folder, a
failing `herdr-app check` that keeps the old install, a `mv` that fails (the old install goes back, or is kept and
named), signals between the renames, the default HTTPS URL (a fake `curl`), no `herdr-app`, not Linux, an unset
`HOME` or relative `HERDR_APP_HOME`, and no stray files left in the Herdr home or the temporary folder.

## 4. Checking the published script

`release-publish herdr-voice` refuses a release whose `dist/herdr-voice/` lacks `install.sh`, or holds one that is
not the template with the version written in. `installer-check` (offline, in `just check`) runs `shellcheck -s sh`
on the template and checks its placeholders; shellcheck joins the dev shell. `installer-verify` (online) follows
`releases/latest/download/install.sh`, reads the tag it lands on, and checks the script against that tag's template
(`git show <tag>:modules/herdr-voice/install.sh`) and against the release's `SHA256SUMS`. A release from before the
installer (no template at its tag, no asset) is a note. The release workflow runs it in its nightly dry run, and after
publishing as `installer-verify --released` (the tag from `GITHUB_REF_NAME`): then `releases/latest` must be that
tag, asked three times 10 s apart, since being Latest is what the README's curl line relies on. A pre-release tag is
a note.

## 5. The README

Modelled on herdr-sheepdog's README, presentation only: a centred name with badges (latest release, CI on `main`,
Linux, licence, the herdr.dev mod page) and links, the headline "Talk to your coding agent instead of typing.", one
bold sentence on what it is, the demo, then Install. Install starts with a line to give a coding agent in Herdr,
then the curl line and how to read the script first, the requirements, and the manual steps and NixOS in
`<details>`. "How it works", "Uninstall" and "Modules" stay; "What's new" points to the change logs. There is no
logo, since the repo has none.
