# Security

## Reporting a vulnerability

Please report vulnerabilities privately, through GitHub's private vulnerability reporting: open the repo's
**Security** tab and choose **Report a vulnerability**. Do not open a public issue, pull request or discussion
about it.

Say what is affected (Earful, the herdr-voice mod or clerical, and the version), how to reproduce it, and what an
attacker could do with it. Do not include real recordings or transcripts; use synthetic audio and text.

We will confirm we got your report, keep you updated while we work on a fix, and credit you when the fix is
released, unless you ask us not to.

## Supported versions

Only the latest release of each module gets security fixes.

## What we care about most

Earful records audio and types text into terminals. Reports about these are especially welcome:

- audio or text leaving the machine without the person turning that on;
- text reaching a target other than the one fixed when the dictation started, or being submitted without being
  asked;
- other local programs or users being able to talk to a person's Earful;
- the mod installing an Earful binary or model that was not verified.

## Checking a download

Releases published since December 2026 are immutable: their files and their tag cannot be changed or deleted
(`gh release verify <tag> -R dafrick/herdr-voice` says whether a release is). Each release has a `SHA256SUMS` file
and a build attestation that says this repository's release workflow built each file. With the files in one
folder, and gh 2.49 or newer:

```sh
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify <file> -R dafrick/herdr-voice
```

The herdr.dev/mods gallery installs the mod from `gallery/herdr-voice/` on the `main` branch, not from a release.
That folder holds only a published release, which CI checks when it changes and every night, attestation included.
An install from the gallery gets whatever `main` holds at that moment.

## If a bad release or gallery state ships

What the owner does when a release, or the gallery folder on `main`, is found to be harmful or not what we built:

1. Stop new installs: revert `main`'s `gallery/herdr-voice/` to the last good release, and set the release's notes
   to say not to use it (an immutable release's files stay, but its notes can be edited; a new release with the fix
   follows).
   For Earful, point the mod's `earful.lock.json` back at a good release in a new mod release.
2. Publish a GitHub security advisory for the affected module and versions, with what to do: uninstall or update,
   and how to check what is installed.
3. Rotate every token and secret that could have been involved: repository and environment secrets, and the
   personal and agent tokens that can push, merge or publish.
4. Find out how it happened, fix that, and say so in the advisory.

