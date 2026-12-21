# Design

## Context

A release folder holds `earful`, the baseline CPU build, and `libexec/earful-v3` and `libexec/earful-vulkan`.
`earful serve` picks one before any model loads and execs it with the same arguments (`variant.rs`): Vulkan when its
probe finds a GPU, else v3 when the CPU has AVX2, FMA and F16C, else the entry point. `EARFUL_VARIANT=cpu|v3|vulkan`
skips the choice. Settings live in `config.toml`, which the service loads when it starts and changes on `config.set`;
a change applies to the next dictation.

## Decisions

### 1. The name is `backend`

`device` is taken (the microphone). `hello` already reports `backend` (`cpu` or `vulkan`), what the service runs on,
so the setting that asks for one has the same name. Its values name what a person picks, not a build: `auto`, `cpu`
and `gpu`. `gpu` reads as `vulkan` in `hello`, as Vulkan is Earful's only GPU backend. `BackendChoice` is a new enum,
not `Backend` with more values, because `hello.backend` reports a fact and must never say `auto`.

Alternatives: `run_on` (the popup's words, but no other key is a phrase), `compute` and `accelerator` (jargon).

### 2. What each value runs

| `backend` | Build |
|---|---|
| `auto` | Vulkan when its probe finds a GPU, else the fastest CPU build: today's choice. |
| `cpu` | v3 when the CPU has it, else the entry point. No probe runs. |
| `gpu` | Vulkan when its probe finds a GPU, else the fastest CPU build, with a warning in the log. |

`gpu` and `auto` choose alike today; `gpu` says the person wants the GPU, so its fallback is a warning rather than
information, and a later `auto` may choose by measurement without changing what `gpu` means.

`EARFUL_VARIANT` wins over the setting, as it skips the choice: the order is `EARFUL_VARIANT`, then `backend`, then
the defaults. The log line names which one decided ("backend = cpu in config.toml", "EARFUL_VARIANT asks for it").

`backend` also holds in every build, not only a release folder (review of #132). `serve` applies it itself before
anything touches the GPU: a Vulkan build (the release's, or a development build with the `vulkan` feature) with `cpu`
loads models on the CPU, unless `EARFUL_VARIANT` forced the build; a build without GPU support (Nix, development
builds, a release without its Vulkan build) with `gpu` runs on the CPU and logs a warning that it has no GPU support.
`hello.backend` says what runs in every case.

`hello` also lists `backends`, what this Earful can run on: `cpu`, and `vulkan` when it is a Vulkan build or its
release folder has one. Whether a GPU answers is known only once it runs on one, so `backends` says what the build
can do, not what the machine has; `backend` and the log say the rest. Test scripts set `gpu_support` to list
`vulkan`, so journeys can show the choice.

### 3. Reading it at start, once

`variant::start()` runs in `main` before anything else, and only for `serve` in a release folder. It reads
`config.toml` with `config::load` from the same paths the service uses (`Paths::from_env`), then execs the chosen
build. exec replaces the process, so the service starts once. When the file is missing it means `auto`. When it
cannot be read or is not valid the choice uses `auto`, and the service started next reports the problem as it does
today (it refuses to start, naming the setting); the choice never duplicates that error.

### 4. When a change applies

At the next service start. Changing the build means a new process, and restarting under a client would drop its
connection and load the model again, so Earful does not restart itself on `config.set`; no other setting restarts
it. The CLI's `config set` with `backend` says "Applies when Earful next starts" and suggests `earful service stop`
(the next command starts it again). The service also stops by itself after `idle_exit_s`.

The mod restarts Earful for the person: after a Save whose reply changed `backend`, it runs `earful service stop
--json`, as an update does, and connects again, which starts the new service. Save is refused while a dictation is
active, so none is cut off; one another client starts in between keeps running and the service stops after it
("stopping"), and the popup says so.

### 5. The protocol

`Config.backend`, `ConfigPatch.backend` and `HelloResult.backends` are new, optional fields: protocol 1.3.0, a minor
bump. `Config` is sent
by the service, so `BackendChoice` has the usual `Unknown` variant; a value it decodes as `Unknown` (a typo in
`config.toml`, or a client that sends something else) is refused by validation as `invalid_config` naming `backend`.
A 1.2 service's `config.get` lacks the field, which reads as `auto`.

The CLI and the mod keep their needed protocol and send `backend` only to a 1.3 service (`KEYS_SINCE`,
`FIELDS_SINCE`), as with `clipboard_clear_s`. `config.toml` holds `backend` only when it is not `auto`, so 0.1.0-rc.3,
which refuses unknown keys, still reads a config this version saved unless the person changed the setting.

### 6. The popup

"Run on" sits with the other settings that wait for Save, as a list like "Clear copied text": Automatic, CPU, GPU.
Under it, one line: "Now on the GPU; on some laptops the CPU is faster" or "Now on the CPU", from `hello.backend`.
After a Save that changed it, the line says "Restarting Earful…" while the popup stops Earful and connects again, or
"Applies when Earful restarts" while another client's dictation holds the old service. Once the old service has
stopped, the popup connects again as after any drop; when Earful does not come back it says "Couldn't reach Earful"
with Retry, as it does then. The list shows only with a 1.3 Earful, and only when `backends` lists `vulkan`; without
GPU support "Run on" shows "CPU (this Earful has no GPU support)" and the popup sends no `backend`.

## Risks

- A person picks GPU on a machine without one: the service runs on the CPU and the line under "Run on" says "Now on
  the CPU", so the fallback is visible without the log.
- A restart drops the mic's own connection too; it reconnects as it does after any drop.
