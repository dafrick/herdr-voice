# Spec Delta

## ADDED Requirements

### Requirement: XDG folders as the XDG spec reads them
The mod SHALL use `XDG_DATA_HOME` and `XDG_CONFIG_HOME` only when they are absolute paths, and otherwise
`$HOME/.local/share` and `$HOME/.config`, as Earful does. When `HOME` is not absolute either, it SHALL use no
folder: it installs nothing and deletes nothing there.

#### Scenario: A relative XDG_DATA_HOME
- **GIVEN** `XDG_DATA_HOME=rel/data` and `HOME=/home/p`
- **WHEN** setup installs Earful
- **THEN** it installs into `/home/p/.local/share/earful/bin/`

### Requirement: Exact release URLs
Each URL in the mod's `earful.lock.json` SHALL be exactly the locked version's tarball for its platform on
Earful's GitHub releases (`https://github.com/dafrick/herdr-voice/releases/download/earful-v<version>/earful-<version>-<platform>.tar.gz`);
the mod SHALL refuse a lock with any other URL. The download SHALL keep the URL's path as it is and SHALL stop past
200 MB.

#### Scenario: A dot segment in the lock
- **GIVEN** a lock whose URL starts with Earful's release prefix and then holds `../`
- **WHEN** setup reads it
- **THEN** it says the lock has a bad entry and offers no install

### Requirement: No test switch in the released mod
The released mod SHALL NOT change its behaviour or what it downloads for an environment variable or another
setting a person's machine holds; its journey hooks SHALL be off in the released files, and a release SHALL be
refused when they are not.

#### Scenario: HERDR_JOURNEY_SANDBOX on a person's machine
- **GIVEN** the released mod and `HERDR_JOURNEY_SANDBOX=1` in herdr's environment
- **WHEN** setup reads a lock that names `http://127.0.0.1:4100/earful.tar.gz`
- **THEN** it says the lock has a bad entry, and the mic behaves as without the variable

#### Scenario: A release with the journeys' hooks
- **GIVEN** `mod/lib/journey.js` with journey mode on
- **WHEN** the mod's release is packed
- **THEN** packing fails and names the file
