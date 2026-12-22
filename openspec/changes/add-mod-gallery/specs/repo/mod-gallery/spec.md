# Spec Delta

## ADDED Requirements

### Requirement: The gallery gets only published releases
`gallery/herdr-voice/` SHALL hold exactly a published herdr-voice release: its `RECIPE.md` and `preview.png` at the
top and its other files in `mods/herdr-voice/`, with no `keys.json` at the top. `just gallery-gen <version>`
SHALL write it from that release's zip, checked against the release's SHA256SUMS. CI SHALL fail a change to it
when the release its `mods/herdr-voice/mod.json` names is not published or the folder differs from it.

#### Scenario: The gallery after a release
- **GIVEN** herdr-voice 0.1.0 is published
- **WHEN** a contributor runs `just gallery-gen 0.1.0`
- **THEN** `gallery/herdr-voice/` is the release's zip, laid out for herdr.dev/mods, and `just gallery-verify`
  passes

#### Scenario: An edit in the gallery folder
- **GIVEN** a pull request that changes `gallery/herdr-voice/mods/herdr-voice/main.js` by hand
- **WHEN** CI runs
- **THEN** the `gallery` job fails and names the file

#### Scenario: A version not released
- **GIVEN** a gallery folder whose `mod.json` names 0.2.0, which is not published
- **WHEN** CI runs
- **THEN** the `gallery` job fails and names `herdr-voice-v0.2.0`

### Requirement: The mod's release is Latest
Publishing a stable herdr-voice release SHALL mark it Latest on GitHub; publishing an Earful release or a
pre-release SHALL NOT.

#### Scenario: Earful released after the mod
- **GIVEN** herdr-voice 0.1.0 is Latest
- **WHEN** Earful 0.1.1 is published
- **THEN** herdr-voice 0.1.0 stays Latest
