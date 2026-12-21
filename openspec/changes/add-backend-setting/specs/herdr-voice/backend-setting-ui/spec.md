# Spec Delta

## Purpose

How the popup's settings let the person run Earful on the CPU or the GPU.

## ADDED Requirements

### Requirement: Run on
With an Earful that has the `backend` setting, the settings SHALL show "Run on" with the choices Automatic, CPU and
GPU, saved with Save like the other settings, and one line under it saying what Earful runs on now, from `hello`.
With an older Earful it SHALL not show.

#### Scenario: What runs now
- **GIVEN** Earful runs on the CPU with `backend` `auto`
- **WHEN** the person opens the settings
- **THEN** "Run on" shows Automatic and the line under it says "Now on the CPU"

### Requirement: Applied by a restart
After a Save that changed `backend`, the mod SHALL stop Earful and connect again, which starts it with the new
setting, saying "Restarting Earful…" meanwhile. When another client's dictation keeps the old service running, it
SHALL say the change applies once that dictation ends.

#### Scenario: Choosing the CPU
- **GIVEN** the settings are open with "Run on" Automatic
- **WHEN** the person picks CPU and presses Save
- **THEN** Earful restarts, the popup connects again, and "Run on" shows CPU with "Now on the CPU"
