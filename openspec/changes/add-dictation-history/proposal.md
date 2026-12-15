# Proposal

## Why

Only the last dictation can be recovered today. People want to reuse a prompt they dictated yesterday, or
find text that went into a pane that has since closed.

## What Changes

- Every finished dictation (inserted, kept or not inserted, but not cancelled) is saved to a local history
  with its time, target pane, duration and text.
- History is kept for 30 days by default and pruned automatically. The person can choose 7 or 30 days, or
  turn history off, delete single entries and clear it all.
- A History view in the popup lists entries newest first, grouped by day, with a filter box. Each entry can
  be copied or inserted into the focused terminal (never submitted).
- Audio is still never stored.

Depends on `add-voice-dictation`. Works with `add-transcript-cleanup` when present (stores both texts).

## Capabilities

### New Capabilities

- `earful/dictation-history`: storage, retention, locking, listing, copy and delivery from history.
- `herdr-voice/history-view`: the history view in the popup.

### Modified Capabilities

- `speech-transcription`: "Audio and transcripts stay private" now allows transcripts in the history store,
  under the same file protections.

## Impact

- Protocol additions (minor protocol version, see `docs/architecture.md`): `history.list`, `history.copy`, `history.deliver`, `history.delete`, `history.clear`, history config keys, feature `history`. Other Earful clients get them too; the herdr-voice mod is the first to show them.

- Earful: `history` module (one JSON Lines file per day under `$XDG_DATA_HOME/earful/history/`, encrypted, 0600 in a
  0700 folder), `earful history list|copy|insert|delete|clear` commands, retention config.
- Mod: History view in the popup.
