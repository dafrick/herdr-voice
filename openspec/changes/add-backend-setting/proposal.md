# Proposal

## Why

Earful runs on the GPU (Vulkan) whenever one answers, and on some machines the GPU is slower than the CPU: on the
test machine 1.4 to 2.5 times slower. Today the only way to run on the CPU is to set `EARFUL_VARIANT` in the
environment Earful starts in, which few people can find and which the mod cannot set. The GPU stays the default.

## What Changes

- **A setting, `backend`:** `auto` (the default, today's choice), `cpu` or `gpu`, in `config.toml`, `earful config
  set backend=cpu` and `config.set`. `cpu` runs the fastest CPU build for this CPU; `gpu` runs the Vulkan build and,
  when no GPU answers, the CPU with a warning in the log.
- **When it applies:** when the service next starts, since the build is chosen before the service runs. The CLI says
  so after a change, and the mod restarts Earful itself after a Save that changed it.
- **`EARFUL_VARIANT`** stays, for troubleshooting, and wins over the setting.
- **The mod's settings** get "Run on": Automatic, CPU or GPU, with one line saying what Earful runs on now
  (`hello`'s `backend`).

## Capabilities

### New Capabilities

- `earful/backend-choice`: the `backend` setting, how it and `EARFUL_VARIANT` pick the build, and when a change
  applies.
- `herdr-voice/backend-setting-ui`: "Run on" in the popup's settings and the restart after Save.

### Modified Capabilities

None.

## Impact

- Protocol 1.3.0 (minor): `Config.backend` and `ConfigPatch.backend`, enum `BackendChoice` (`auto`, `cpu`, `gpu`).
  Older clients ignore it; the CLI and the mod send it only to a 1.3 service.
- Earful: `earful serve` reads `config.toml` before it picks a build. `config.toml` holds the key only when it is not
  `auto`, so 0.1.0-rc.3 can still read a config this version saved.
- Mod: the "Run on" list, the restart after Save, and a journey path for it.
- Docs: the Earful README describes the setting instead of the variable; the variable stays in CONTRIBUTING.
