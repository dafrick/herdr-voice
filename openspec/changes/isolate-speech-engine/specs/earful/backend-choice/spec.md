# Spec Delta

## Purpose

Which build Earful runs on, CPU or GPU, and how the person chooses it.

## MODIFIED Requirements

### Requirement: The setting picks the build at start
When `earful serve` starts, the system SHALL pick the speech engine worker build it starts from `backend` before
any model loads, without starting another build of the service itself: for `cpu` the x86-64-v3 worker when the
CPU supports it, else the baseline worker, without starting the Vulkan worker; for `gpu` and `auto` the Vulkan
worker when it starts confined and lists a GPU, else the fastest CPU worker, and for `gpu` a warning in the log that
no GPU answered. A change SHALL apply when the service next starts.

#### Scenario: CPU on a machine with a GPU
- **GIVEN** a release folder on a machine whose GPU answers, and `backend = "cpu"`
- **WHEN** `earful serve` starts
- **THEN** it starts a CPU worker without starting the Vulkan worker, and `hello` reports `backend` `cpu`

#### Scenario: GPU without one
- **GIVEN** `backend = "gpu"` and no GPU that answers
- **WHEN** `earful serve` starts
- **THEN** it starts the fastest CPU worker and logs a warning that no GPU answered

#### Scenario: One service process
- **WHEN** `earful serve` starts from a release folder with every worker build
- **THEN** the service runs in the process that was started, without an exec of another service build
