# Vendored herdr-app sandbox

`sandbox` and `sandbox-input.py` are copied from herdr-app (https://github.com/herdrdev/herdr-app), tag `v0.1.21`,
commit `4e6c8b3b3a146925aeae9069d4c06d328c2c44a1`, the release pinned in `nix/herdr.nix`. herdr-app is licensed
under the Apache License 2.0; its licence is in [LICENSE](LICENSE). They are a herdr-app development tool, not a
published interface (ADR 0021), so only the `herdr` fixture (`../lib/herdr.ts`) uses them.

Upstream files (sha256):

- `scripts/sandbox`: `34d3dfa0ee49500178e18fda8b40f0d386d74b0efeeab2fe1f375c3712fbffb7`
- `scripts/sandbox-input.py`: `a271a0f7a2188fe7a066e925dbeceffa3e45c66df460968c66974377264871f4` (unchanged)

## Our changes

Five changes to `sandbox`, each marked `herdr-voice patch`; `sandbox-input.py` is unchanged. To ask upstream to
take them, so the patches can go. `sandbox.test.ts` tests the helpers they touch.

1. `start_window` runs `cargo build` in the herdr-app source tree on every `up`, which we do not have; it now skips
   the build when `HERDR_APP_BIN` names a binary (we pass the flake's pinned herdr-app).
2. `ours` (is this pid our window?) pipes `tr` into `grep -q` under `set -o pipefail`. `grep -q` exits at the first
   match, so with a large environment `tr` gets SIGPIPE and the pipeline fails: a live window counts as "died" on
   `up`, and `down` leaves it running. Seen in about one start in three under Playwright. `grep` now reads to the
   end.
3. `start_window` decided the window had died when `ours` said no. But `/proc/<pid>/environ` is the environment a
   process was exec'd with, and the script exports `HERDR_APP_HOME` itself, so until the background child has
   exec'd `setsid` its environ lacks it: a window still starting counted as "died" (with an empty log). It happened
   on the first start of a fresh CI runner, whose cold Nix store makes that exec slow. The start loop now asks
   whether the pid still runs and is not a zombie (`alive`); `ours` stays where it guards a kill.

4. `start_display` gave Weston 5 s to start Xwayland and `start_window` gave the window 100 tries (about 20 s) to
   answer `status`. On a machine under load (several journey runs at once) both can take longer. Both now wait up
   to 60 s by the clock, and `start_display` stops waiting as soon as Weston exits.

```diff
-ours() { { tr '\0' '\n' <"/proc/$1/environ"; } 2>/dev/null | grep -qx "HERDR_APP_HOME=$HERDR_APP_HOME"; }
+ours() { { tr '\0' '\n' <"/proc/$1/environ"; } 2>/dev/null | grep -x "HERDR_APP_HOME=$HERDR_APP_HOME" >/dev/null; }
+alive() { local state; read -r _ _ state _ 2>/dev/null <"/proc/$1/stat" && [[ $state != Z ]]; }
...
-  (cd "$here/.." && cargo build --locked)
+  if [[ -z ${HERDR_APP_BIN:-} ]]; then (cd "$here/.." && cargo build --locked); fi
...
-    ours "$(cat "$root/pid")" || { cat "$root/app.log"; echo "sandbox $name died" >&2; return 1; }
+    alive "$(cat "$root/pid")" || { cat "$root/app.log"; echo "sandbox $name died" >&2; return 1; }
...
-  for _ in $(seq 50); do
+  local until=$((SECONDS + 60))
+  while ((SECONDS < until)); do
...
+    alive "$(cat "$root/xpid")" || break
...
-  for _ in $(seq 100); do
+  local until=$((SECONDS + 60))
+  while ((SECONDS < until)); do
```

5. `grab <bmp>` writes the window's raw frame (`import`, BMP3 and 24-bit: full size, no compression; the format is
   pinned, as `bmp:` would follow ImageMagick's default and a window of few colours would become a palette or 1-bit
   one) and `encode <bmp> <png>` makes the screenshot from one (`magick`, resized as `shot` does; for a window of
   many colours, as Herdr's is, the very bytes `shot` writes (with SOURCE_DATE_EPOCH set, as the dev shell does),
   which `sandbox.test.ts` checks, where a PPM frame differs in a few pixels). `settle` compares raw frames and
   encodes only the settled one: a grab takes about 80 ms where `shot` takes about 270 ms (an `import` to PNG and a
   `magick` resize to PNG), and a change no longer hides in the resize. `shot` is unchanged.

Weston picks a free X display itself; its "failed to bind ... Address already in use" lines are that search.

`down` can also fail to delete the sandbox folder while the closing window still writes to it, and the sandbox's
herdr-core can outlive `hc server stop`. The fixture covers both without a patch: after `down` it stops every
process of that sandbox (its unique `HERDR_APP_HOME` or `HC_SESSION`) and deletes the folder itself.

## Updating

When `nix/herdr.nix` moves to another herdr-app release, copy both files from that tag, record the commit and
checksums here, apply the changes above again where still needed, and run `just journey-run`.
