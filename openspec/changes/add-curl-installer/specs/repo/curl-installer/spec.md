# Spec Delta

## ADDED Requirements

### Requirement: The release's installer
Every herdr-voice release SHALL carry `install.sh`, a POSIX shell script written from
`modules/herdr-voice/install.sh` with the release's version, and list it in its `SHA256SUMS`. The release SHALL be
refused without it, or with one that differs from the template with the version written in.

#### Scenario: A release without the installer
- **GIVEN** `dist/herdr-voice/` with the zip but no `install.sh`
- **WHEN** `just release-publish herdr-voice` runs
- **THEN** it fails and names `install.sh`

#### Scenario: The latest release's installer
- **GIVEN** a published herdr-voice release marked Latest
- **WHEN** `just installer-verify` runs
- **THEN** it passes only when `releases/latest/download/install.sh` is that tag's template with its version and
  its checksum is in that release's `SHA256SUMS`

### Requirement: Installing with the script
The script SHALL install that release's zip into `${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/herdr-voice` only
after its SHA-256 matches the release's `SHA256SUMS` and `herdr-app check` passes on it, replacing an existing install
by renames in the Herdr home and removing nothing outside the folder it made. It SHALL need no root, send nothing,
and run nothing when its download is cut off.

#### Scenario: A good install
- **GIVEN** Linux with `herdr-app` on PATH and no mod installed
- **WHEN** the person runs the release's `install.sh`
- **THEN** the mod is in `mods/herdr-voice`, `herdr-app check` passed on it, and the script says to restart Herdr and
  run "Voice: setup"

#### Scenario: An interrupted swap
- **GIVEN** an installed mod, and a `mv` that fails or a signal after the old install is moved aside
- **WHEN** the script runs
- **THEN** the old install is in `mods/herdr-voice` again, or kept where the script says, and never deleted

#### Scenario: A reinstall
- **GIVEN** an installed mod with a file the new release lacks
- **WHEN** the script runs
- **THEN** `mods/herdr-voice` holds exactly the new release, and the Herdr home holds no leftover folder

### Requirement: What the script refuses
The script SHALL stop with a message, and leave the Herdr home as it was, when the system is not Linux on x86_64 or
aarch64, when `herdr-app` is not on PATH, when the zip's checksum differs, or when `herdr-app check` fails.

#### Scenario: A checksum mismatch
- **GIVEN** a zip whose SHA-256 differs from its line in `SHA256SUMS`
- **WHEN** the script runs
- **THEN** it stops, says the checksum does not match, and changes nothing in the Herdr home

#### Scenario: No herdr-app
- **GIVEN** no `herdr-app` on PATH
- **WHEN** the script runs
- **THEN** it stops, names https://herdr.dev/download, and writes nothing
