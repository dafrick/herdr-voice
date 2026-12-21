# Spec Delta

## Purpose

Which build Earful runs on, CPU or GPU, and how the person chooses it.

## ADDED Requirements

### Requirement: The backend setting
The system SHALL have a setting `backend` with the values `auto` (the default), `cpu` and `gpu`, read from
`config.toml` and changed with `config.set` and `earful config set`. Any other value SHALL be refused as
`invalid_config` naming `backend`. `config.toml` SHALL hold the key only when it is not `auto`.

#### Scenario: Choosing the CPU
- **GIVEN** a running service
- **WHEN** the person runs `earful config set backend=cpu`
- **THEN** `earful config get` shows `backend = "cpu"`, and the CLI says the change applies when Earful next starts

#### Scenario: A value Earful does not know
- **WHEN** a client sends `config.set` with `backend` set to `fast`
- **THEN** it fails with `invalid_config` whose `detail` names `backend`, and the setting is unchanged

### Requirement: The setting picks the build at start
When `earful serve` starts from a release folder, the system SHALL pick its build from `backend` before any model
loads, in one process: for `cpu` the x86-64-v3 build when the CPU supports it, else the baseline build, without
probing for a GPU; for `gpu` and `auto` the Vulkan build when a GPU answers, else the fastest CPU build, and for
`gpu` a warning in the log that no GPU answered. A change SHALL apply when the service next starts.

#### Scenario: CPU on a machine with a GPU
- **GIVEN** a release folder on a machine whose GPU answers the probe, and `backend = "cpu"`
- **WHEN** `earful serve` starts
- **THEN** it runs a CPU build without probing, and `hello` reports `backend` `cpu`

#### Scenario: GPU without one
- **GIVEN** `backend = "gpu"` and no GPU that answers the probe
- **WHEN** `earful serve` starts
- **THEN** it runs the fastest CPU build and logs a warning that no GPU answered

### Requirement: The variable wins
`EARFUL_VARIANT` SHALL win over the setting, and the log line SHALL name the build and what decided it.

#### Scenario: Forced to Vulkan
- **GIVEN** `backend = "cpu"` and `EARFUL_VARIANT=vulkan`
- **WHEN** `earful serve` starts
- **THEN** it runs the Vulkan build, and the log names `EARFUL_VARIANT`

### Requirement: The setting holds in every build
The system SHALL apply `backend` in every build, not only in a release folder: a build with GPU support SHALL load
models on the CPU with `cpu` unless `EARFUL_VARIANT` forced the build, and a build without GPU support SHALL run on
the CPU with `gpu` and log a warning saying it has no GPU support. `hello` SHALL list in `backends` what the build can
run on: `cpu`, and `vulkan` when it has GPU support.

#### Scenario: GPU asked of a build without GPU support
- **GIVEN** an Earful built without GPU support, such as the Nix package, and `backend = "gpu"`
- **WHEN** `earful serve` starts
- **THEN** it logs a warning that this Earful has no GPU support, and `hello` reports `backend` `cpu` and
  `backends` `["cpu"]`

#### Scenario: CPU asked of a Vulkan build
- **GIVEN** a Vulkan build and `backend = "cpu"`, without `EARFUL_VARIANT`
- **WHEN** a model loads
- **THEN** it loads on the CPU, and `hello` reports `backend` `cpu`
