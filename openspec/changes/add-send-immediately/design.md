# Design

## Decisions

### 1. Send is decided at finish, not at start
The person often knows only at the end whether a prompt is ready. `dictation.finish {send: true}` records it on
the session; the setting `send_by_default` flips which of ■ / Ctrl+Shift+Space sends.

### 2. How Enter is pressed
After the text, which is one line (`always-join-lines`), as a bracketed paste or typed, the herdr sink writes
`\r` on the same framed attach. A pause of 30 ms `[TO TUNE]` separates paste and Enter, because some TUIs treat a paste end immediately followed by CR as
part of the paste.

### 3. Shells too
The person chose: send works everywhere. The setting shows "In a shell, Enter runs the text as a command." Dictated
text is always one line (`always-join-lines`), so at most one command runs.

### 4. Queue
One capture slot plus a FIFO of finished sessions, `queue_max` 3. Transcription runs one session at a time per
model (whisper.cpp contexts are not shared across threads); cleanup of session n overlaps transcription of n+1.
Deliveries to the same target keep their order, even if a later one finishes sooner; deliveries to different
targets do not wait for each other. A start while the queue is full fails with `busy` and reason `queue_full`.

### 5. Focus does not matter
Delivery already goes to the start terminal through herdr-core and never to the focused one (principle 4). With
the herdr-app window hidden, delivery still happens; the mod shows outcomes once it is visible again.

## Risks / Trade-offs

- [The person types in the target pane meanwhile] → Their typing and the paste mix, and Enter sends both. The
  control shows "Sending to api · claude" while a send is pending; documented.
- [A wrong transcript is sent] → Opt-in; history keeps the text; cleanup's guard rails apply first.
- [Queue memory] → Each finished session holds its audio until transcribed (≈ 1.9 MB per minute); bounded by
  `queue_max`.
