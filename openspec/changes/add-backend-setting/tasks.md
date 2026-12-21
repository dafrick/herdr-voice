# Tasks

## 1. Earful

- [x] 1.1 Protocol 1.3.0: `BackendChoice` and `Config.backend` / `ConfigPatch.backend` (design 5); regenerate the schema and the TS client; test that a 1.2 config without it reads as `auto`
- [x] 1.2 `config.toml`: the key, its validation and saving it only when not `auto`; tests first
- [x] 1.3 The start-up choice reads `backend` (design 2 and 3); tests with fake builds in `libexec/`, the variable winning, and an unreadable config falling back to `auto`
- [x] 1.4 CLI: `config set backend=…` refused by a 1.2 service, and the "applies when Earful next starts" hint

## 2. Mod

- [x] 2.1 "Run on" in the settings, its "Now on …" line, and the restart after a Save that changed it (design 4 and 6); unit tests first
- [x] 2.2 A journey path: pick CPU, Save, Earful restarts and the settings show CPU; compare its storyboard

## 3. Docs

- [x] 3.1 Earful README: the setting instead of `EARFUL_VARIANT`; the variable and its order in CONTRIBUTING; change logs
- [ ] 3.2 Archive this change
