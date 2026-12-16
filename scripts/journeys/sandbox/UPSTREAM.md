# Vendored herdr-app sandbox

`sandbox` and `sandbox-input.py` are copied from herdr-app (https://github.com/herdrdev/herdr-app), tag `v0.1.21`,
commit `4e6c8b3b3a146925aeae9069d4c06d328c2c44a1`, the release pinned in `nix/herdr.nix`. herdr-app is licensed
under the Apache License 2.0; its licence is in [LICENSE](LICENSE). They are a herdr-app development tool, not a
published interface (ADR 0018), so only the `herdr` fixture (`../lib/herdr.ts`) uses them.

Upstream files (sha256):

- `scripts/sandbox`: `34d3dfa0ee49500178e18fda8b40f0d386d74b0efeeab2fe1f375c3712fbffb7`
- `scripts/sandbox-input.py`: `a271a0f7a2188fe7a066e925dbeceffa3e45c66df460968c66974377264871f4` (unchanged)

## Our changes

Two changes to `sandbox`, each marked `herdr-voice patch`; `sandbox-input.py` is unchanged. To ask upstream to take
both, so the patches can go.

1. `start_window` runs `cargo build` in the herdr-app source tree on every `up`, which we do not have; it now skips
   the build when `HERDR_APP_BIN` names a binary (we pass the flake's pinned herdr-app).
2. `ours` (is this pid our window?) pipes `tr` into `grep -q` under `set -o pipefail`. `grep -q` exits at the first
   match, so with a large environment `tr` gets SIGPIPE and the pipeline fails: a live window counts as "died" on
   `up`, and `down` leaves it running. Seen in about one start in three under Playwright. `grep` now reads to the
   end.

```diff
-ours() { { tr '\0' '\n' <"/proc/$1/environ"; } 2>/dev/null | grep -qx "HERDR_APP_HOME=$HERDR_APP_HOME"; }
+ours() { { tr '\0' '\n' <"/proc/$1/environ"; } 2>/dev/null | grep -x "HERDR_APP_HOME=$HERDR_APP_HOME" >/dev/null; }
...
-  (cd "$here/.." && cargo build --locked)
+  if [[ -z ${HERDR_APP_BIN:-} ]]; then (cd "$here/.." && cargo build --locked); fi
```

`down` can also fail to delete the sandbox folder while the closing window still writes to it, and the sandbox's
herdr-core can outlive `hc server stop`. The fixture covers both without a patch: after `down` it stops every
process of that sandbox (its unique `HERDR_APP_HOME` or `HC_SESSION`) and deletes the folder itself.

## Updating

When `nix/herdr.nix` moves to another herdr-app release, copy both files from that tag, record the commit and
checksums here, apply the changes above again where still needed, and run `just journey-run`.
