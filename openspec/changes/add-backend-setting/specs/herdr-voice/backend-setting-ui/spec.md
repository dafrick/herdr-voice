# Spec Delta

## Purpose

How the popup's settings let the person run Earful on the CPU or the GPU.

## ADDED Requirements

### Requirement: Run on
With an Earful that has the `backend` setting, the settings SHALL show "Run on" with the choices Automatic, CPU and
GPU, saved with Save like the other settings, and one line under it saying what Earful runs on now, from `hello`.
With an older Earful it SHALL not show. With an Earful whose `hello` does not list `vulkan` in `backends`, it SHALL
show "CPU (this Earful has no GPU support)" and offer no choice.

#### Scenario: What runs now
- **GIVEN** Earful runs on the CPU with `backend` `auto`
- **WHEN** the person opens the settings
- **THEN** "Run on" shows Automatic and the line under it says "Now on the CPU"

### Requirement: Applied by a restart
After a Save that changed `backend`, the mod SHALL stop Earful and connect again, which starts it with the new
setting, saying "Restarting Earful…" meanwhile. When another client's dictation keeps the old service running, it
SHALL say the change applies once that dictation ends. When Earful does not come back, it SHALL show the same
error state, with Retry, as after any connection Earful dropped, and no longer "Restarting Earful…".

#### Scenario: Choosing the CPU
- **GIVEN** the settings are open with "Run on" Automatic
- **WHEN** the person picks CPU and presses Save
- **THEN** Earful restarts, the popup connects again, and "Run on" shows CPU with "Now on the CPU"

#### Scenario: Earful does not come back
- **GIVEN** the person picked CPU and Earful cannot start again
- **WHEN** they press Save
- **THEN** the popup says "Couldn't reach Earful" with Retry, and Retry connects once Earful can start

#### Scenario: No GPU support
- **GIVEN** an Earful built without GPU support
- **WHEN** the person opens the settings
- **THEN** "Run on" shows "CPU (this Earful has no GPU support)" and offers no list
