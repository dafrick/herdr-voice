# Proposal

## Why

The fastest way to work with an agent by voice is to talk, finish and move on: not wait for transcription and
cleanup, not come back to press Enter, and maybe start the next dictation for another agent right away. Today the
person waits for the paste and sends by hand, and a second dictation cannot start while the first is processed.

## What Changes

- **Send.** A dictation can be finished with send: after the text is delivered, Earful presses Enter in the
  target. A setting makes send the default for ■ and the key; Ctrl+Shift+Space (configurable) finishes the other
  way. Send works in every pane, shells included; the setting says that a shell runs what it receives.
- **Background processing.** Once finished, the dictation needs nothing from the person. They can switch panes,
  tabs or apps, or hide the window; Earful transcribes, cleans and delivers to the start pane through herdr-core.
- **Overlap.** The person can start a new dictation while earlier ones are still transcribing or cleaning. One
  dictation records at a time; finished ones wait in a queue (up to 3). Deliveries into the same pane keep their
  order.
- The control shows a small count of dictations still processing next to the mic, and the outcome of each as it
  lands, in the control's notification form.

Depends on `add-voice-dictation`. Works with `add-transcript-cleanup` and `add-dictation-pause` when present.

## Capabilities

### New Capabilities

- `earful/send-immediately`: finishing with send, the queue and background delivery.
- `herdr-voice/send-immediately-ui`: the send key and setting, and how the control shows the queue.

### Modified Capabilities

- `text-delivery`: "Text is never submitted" becomes "Text is submitted only when asked".
- `dictation-session`: "Only one dictation at a time" becomes "Only one recording at a time".

## Impact

- Protocol additions (minor protocol version): `dictation.finish {send}`, `Session.send`, outcome `sent`,
  config `send_by_default`, `queue_max`, feature `queue`. Sessions were a list from protocol 1 (ADR 0015), so nothing
  is renamed.
- Earful: the engine runs one capture and a queue of processing sessions; the herdr sink writes a carriage return
  after the paste.
- Mod: the send key, the send setting, the processing count, per-outcome notifications.
- `docs/architecture.md` principle 3 already reads "Submit only when asked".
