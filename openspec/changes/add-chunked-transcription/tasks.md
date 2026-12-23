# Tasks

Future, not scheduled: start only when the owner schedules this change.

## 1. Measure first

- [ ] 1.1 Long-dictation fixtures (2 to 10 minutes, with natural pauses, and one read without pauses), public domain or CC0, sources in `SOURCES.md`
- [ ] 1.2 Nightly metrics `stop_to_text_ms.long.{tiny,base}` with chunked on and off, and the Vulkan one (design 6)

## 2. Earful service

- [ ] 2.1 Protocol: config `chunked`, feature `chunked`; regenerate the schema and TS client
- [ ] 2.2 Cuts in the `segment` stage at quiet found by the live detector (design 1); tests on the fixtures with fake time
- [ ] 2.3 Worker transcribing closed chunks in order with prompt carry-over; joining; `replace` on the joined text (design 2)
- [ ] 2.4 Forced cut with overlap and removal of doubled words (design 3); its own fixture
- [ ] 2.5 Bounded memory (design 5); test with a 10-minute dictation
- [ ] 2.6 Backpressure and "catching up" (design 4); fallback `chunked = false` (design 7)

## 3. Quality

- [ ] 3.1 Model test: chunked against whole-recording word error rate and words at joins, per model; the owner sets the margin
- [ ] 3.2 The owner sets the stop-to-text budget from the nightly numbers

## 4. Docs

- [ ] 4.1 `docs/architecture.md` (D15, the `segment` stage) and Earful's CHANGELOG
