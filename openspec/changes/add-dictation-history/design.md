# Design

## Decisions

### 1. One JSON Lines file per day
`$XDG_DATA_HOME/earful/history/2026-12-12.jsonl`. Appending is cheap, pruning is deleting whole files
older than the retention, and a single deletion rewrites one small file. Each line: `id`, `finished_at`,
`target` (label and terminal address), `duration_ms`, `words`, `outcome`, `text`, optional `original`. The line
is stored encrypted (decision 4).

### 2. Earful owns history; the mod asks for it
The popup runs `earful history list --json --limit 200 [--query …]` when the History view opens, not on a
timer. Copy and insert go through Earful (`history copy <id>`, `history insert <id> --terminal <addr>`) so
the clipboard and insertion code are shared with the base change.

### 3. Pruning without a daemon
Each session start and each `history list` prunes. With herdr-voice idle for weeks nothing old is shown, and the
next run deletes it. The spec's "at least once a day while herdr-voice runs" holds because the mod also prunes on
load.

### 4. Encrypted at rest (ADR 0005)
History uses the `age` format with a post-quantum hybrid key pair (`age::pq`, ML-KEM-768 with X25519; `age`
0.13 or later, built with default features off so only post-quantum key types are compiled in).

- **Key pair.** On first use Earful generates the key pair. The public key is stored in the clear; the private
  key never is.
- **Writing needs no secret.** Each entry is encrypted to the public key when it is written, so dictation never
  asks for anything, whether the history is locked or not. Each entry is its own `age` ciphertext, appended as
  one base64 line to the day's file (decision 1), so retention still deletes whole days without decrypting.
- **Default: OS keyring.** The private key is kept in the keyring (Secret Service on Linux, Keychain on macOS),
  which the system unlocks at login. Reading needs no prompt.
- **Optional: passphrase.** The person sets a passphrase; the private key is stored in a file encrypted with
  age's passphrase mode (scrypt), and the keyring copy is removed. Changing the passphrase re-encrypts only that
  file.
- **Unlocking.** In passphrase mode, reading history (the list, search, stats) asks for the passphrase once. The
  private key then stays in memory for 15 minutes (configurable), and is wiped when that time ends, when the
  person locks history, or when the screen locks where the system reports it. The service stays running, without
  models, until the unlock ends (ADR 0007).
- **Optional: recovery key.** Shown once when a passphrase is set, for the person to save. Without the keyring,
  the passphrase or the recovery key, history cannot be read; Earful offers to start a new, empty history.
- **No keyring** (headless Linux): history stays off until the person sets a passphrase.

The README says what this protects (backups, synced folders, a lost disk, other users) and what it does not:
on Linux, any program running as the person can ask an unlocked keyring for the key, and while history is
unlocked the key is in Earful's memory.

Due diligence (ADR 0005): `age`, `age-core` and `hpke` (its ML-KEM code) are critical dependencies and need a
recorded `cargo vet` audit before this change merges. The post-quantum support is new (0.13.0, 2026-12-01).

## Risks / Trade-offs

- [Secrets dictated by mistake stay for 30 days] → Delete per entry, clear all, off switch, short retention option.
- [Large list in the popup] → Limit 200 per view, filter inside Earful.
