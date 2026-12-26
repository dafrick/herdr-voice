# Spec Delta

## Purpose

Defines the herdr-voice mod: what the person sees and uses inside herdr-app to dictate.

## ADDED Requirements

### Requirement: Told when the GPU engine crashed
When an outcome carries the note `gpu_fallback`, the system SHALL tell the person, in plain words, that the GPU
engine crashed and Earful now runs on the CPU, and how to switch back ("Run on" in Voice: settings), in the control
and in the last result in the popup.

#### Scenario: A dictation after a GPU crash
- **WHEN** a dictation ends with its text inserted and the note `gpu_fallback`
- **THEN** the control shows a warning that the GPU engine crashed and Earful now runs on the CPU, with an action
  that opens Voice: settings, and the popup's last result says the same and that "Run on" switches back
