# The machines that gate Earful's performance

A machine measures Earful every night, signs the night, and sends it to `perf-ingest.yml`, which verifies and
compares it. A confirmed regression, or three missed nights in a row, blocks Earful's release. Why it works this
way is in `openspec/changes/nightly-performance/design.md` (decisions 8 to 11).

## The owner's machine

It is set up by the owner's agentos NixOS module (dafrick/agentos#39): the `earful-perf` user, the clone, the
timer, the token credential, the signing key, and a quiet night window. Nothing about it is set up by hand.

## Adding a machine, or rotating its key

Open a pull request that adds:

- to `allowed_signers`: `<machine id> namespaces="herdr-voice-perf" <the machine's public key>`;
- to `machines.json`: the machine's id, its night window in UTC, and, once its first valid night has arrived,
  `since`. Until then, its missed nights block nothing.

To rotate a key, change its line in `allowed_signers` in the same way.

## Another machine, by hand

A fallback for a machine without the agentos module:

1. Install Nix with flakes enabled.
2. Create a dedicated user, and clone this repo as that user.
3. Put a fine-grained token for this repo only, with **Actions: write**, in a file of mode 0600.
4. Make the signing key: `ssh-keygen -t ed25519 -N '' -f <key path>`.
5. Set `EARFUL_PERF_TOKEN_FILE` (or the systemd credential `token`), `EARFUL_PERF_SIGN_KEY`,
   `EARFUL_PERF_MACHINE` and `EARFUL_PERF_REPO`, as `nightly.sh` describes.
6. Install `earful-perf.service` and `earful-perf.timer` from this folder (references only), with your paths and
   the timer at the start of the window.
7. Add the machine as above.

`night.schema.json` is what `perf-ingest.yml` accepts from a machine.
