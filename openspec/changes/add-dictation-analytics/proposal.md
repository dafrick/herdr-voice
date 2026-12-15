# Proposal

## Why

People want to know whether dictation is paying off: how much they dictate, how fast, and how much typing time it
saves.

## What Changes

- A local stats log with one record per dictation and no text: when, how long the person spoke, words, processing
  time and outcome.
- An Analytics view in the popup: dictation time per day, week or month; words per minute; and estimated time
  saved versus typing the same words.
- Time saved uses a typing speed the person can set (default 40 words per minute). The estimate subtracts the time
  spent recording and waiting for the text.
- Stats are kept for 12 months, separately from history, and can be cleared or turned off.

Depends on `add-voice-dictation`. Uses paused time from `add-dictation-pause` when present.

## Capabilities

### New Capabilities

- `earful/dictation-analytics`: the stats log and the metrics.
- `herdr-voice/analytics-view`: the analytics view and stats settings in the popup.

### Modified Capabilities

None.

## Impact

- Protocol additions (minor protocol version, see `docs/architecture.md`): `stats.query`, `stats.clear`, `typing_wpm` and `stats.enabled` config keys, outcome `copied` recorded for copy actions, feature `stats`. Other Earful clients get them too; the herdr-voice mod is the first to show them.

- Earful: `stats` module (`$XDG_DATA_HOME/earful/stats.jsonl`, 0600), `earful stats --json --range
  day|week|month`, config `typing_wpm`, `stats.enabled`.
- Mod: Analytics view drawn with plain gpui-kit boxes (bar chart, three numbers).
