# Tasks

Section 1 is one pull request; section 2 is the archive pull request.

## 1. The installer and the README

- [x] 1.1 `install.sh` (design 2 and 3): failing tests first for a good install, a checksum mismatch, a reinstall,
  a failing check, no `herdr-app`, not Linux and stray files; then the template
- [x] 1.2 The release (design 1 and 4): failing tests first for rendering, a release without `install.sh` or with one
  that differs; `mod-pack` writes it, the workflow uploads and attests it
- [x] 1.3 `installer-check` and `installer-verify` (design 4), tests first with failing examples; shellcheck in the
  dev shell; the release workflow runs `installer-verify`
- [x] 1.4 The root README (design 5), the mod's README and change log, CONTRIBUTING "Releases"

## 2. Archive

- [ ] 2.1 Archive the change
