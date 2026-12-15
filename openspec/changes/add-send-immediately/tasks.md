# Tasks

## 1. Earful service

- [ ] 1.1 Protocol: `dictation.finish {send}`, `Session.send`, outcome `sent`, `send_by_default`, `queue_max`, feature `queue`, busy reason `queue_full`; regenerate schema and TS client
- [ ] 1.2 Engine: one capture slot plus a FIFO; cleanup of n overlaps transcription of n+1; test ordering per target
- [ ] 1.3 herdr sink: carriage return after delivery when `send`; test framing and the 30 ms gap
- [ ] 1.4 Tests: switch focus during processing, window hidden, queue full, cancel of a queued session

## 2. Mod

- [ ] 2.1 Second key (Ctrl+Shift+Space) and the "Send by default" setting with the shell warning
- [ ] 2.2 ■ shows ⏎ when send is the default; processing badge on the mic
- [ ] 2.3 Outcome notifications naming the target when not focused; verify with screenshots

## 3. Journeys (ADR 0018)

- [ ] 3.1 Journey J6.1 "talk, send, move on" as Playwright tests in `modules/herdr-voice/tests/journeys/`; paths: send to an unfocused pane, fallback never presses Enter; regenerate its storyboard
- [ ] 3.2 Journey J6.2 "make send the default" as Playwright tests in `modules/herdr-voice/tests/journeys/`; regenerate its storyboard
