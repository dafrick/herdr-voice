# Vendored herdr-app sandbox

`sandbox` and `sandbox-input.py` are copied from herdr-app (https://github.com/herdrdev/herdr-app), tag `v0.1.21`,
commit `4e6c8b3b3a146925aeae9069d4c06d328c2c44a1`, the release pinned in `nix/herdr.nix`. herdr-app is licensed
under the Apache License 2.0; its licence is in [LICENSE](LICENSE). They are a herdr-app development tool, not a
published interface (ADR 0018), so only the `herdr` fixture (`../lib/herdr.ts`) uses them.

Upstream files (sha256):

- `scripts/sandbox`: `34d3dfa0ee49500178e18fda8b40f0d386d74b0efeeab2fe1f375c3712fbffb7`
- `scripts/sandbox-input.py`: `a271a0f7a2188fe7a066e925dbeceffa3e45c66df460968c66974377264871f4` (unchanged)

## Our change

One change to `sandbox`, marked `herdr-voice patch`: `start_window` runs `cargo build` in the herdr-app source tree
on every `up`, which we do not have; it now skips the build when `HERDR_APP_BIN` names a binary (we pass the
flake's pinned herdr-app). To ask upstream to support this, so the patch can go.

```diff
-  (cd "$here/.." && cargo build --locked)
+  # herdr-voice patch: with HERDR_APP_BIN set there is nothing to build (see UPSTREAM.md).
+  if [[ -z ${HERDR_APP_BIN:-} ]]; then (cd "$here/.." && cargo build --locked); fi
```

## Updating

When `nix/herdr.nix` moves to another herdr-app release, copy both files from that tag, record the commit and
checksums here, apply the change above again if it is still needed, and run `just journey-run`.
