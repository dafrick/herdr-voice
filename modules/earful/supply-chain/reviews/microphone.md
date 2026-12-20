# Review: microphone (cpal, alsa, alsa-sys)

- **Covers:** cpal 0.18.2, alsa 0.11.0, alsa-sys 0.4.0, and the system's alsa-lib.
- **Records:** `audits.toml`: `trusted.cpal` (tier 2), `alsa` 0.11.0 and `alsa-sys` 0.4.0 (approved).
- **Report:** an AI agent's deep audit, dated 2026-12-19. It is not a person's attestation; the decision at the end says what the owner decided.
- **Re-review by:** 2027-06-19 (governance included, even if no version changes), and on any trigger in the [procedure](../README.md#when-to-come-back).
- **Withheld:** findings not yet fixed or reported upstream are summarised without their details, until they are reported.

Snapshot date for every figure: 2026-12-19. **[fact]** marks something I checked in source, an API or a registry. **[judgement]** marks my assessment.

## 1. Summary

- **Rating: Medium overall.** The likelihood is low and the impact of a compromise is high. No input from the network or from model files reaches this stack. Everything it reads comes from the local kernel, the local sound server and the person's own ALSA configuration.
- **Code findings.** I found no memory-safety bug that Earful reaches. The worst bug Earful reaches is a known, still-unfixed error loop on device disconnect (cpal #1473, alsa-rs #163). Earful's own 1 s stall watchdog limits it to about a second of one busy core.
- **Where the risk comes from.** Most of the rating is governance and impact:
  - alsa and alsa-sys are one person's crates, with no security policy and no signed or provenance-backed releases.
  - Whatever runs here runs inside a process that has the microphone, the network and the person's files.
- **Recommendation: accept with conditions**, at `safe-to-deploy`. The conditions are in section 6.
- **Top remediation.** Sanitise device names before they are printed. When upstream fixes the negative-errno loop, take the fix with a small delta audit. In the longer term, move capture into a helper process with no network access.

## 2. How Earful uses it

**[fact]** These points come from `modules/earful/crates/earful/Cargo.toml`, `src/audio/*.rs` and `nix/earful.nix`.

**Dependency settings and build**
- cpal is pinned `=0.18.2` with default features. cpal's `default = []`, so `pipewire`, `pulseaudio`, `jack` and `realtime` are all off.
- alsa 0.11.0 is used with its default `std` feature. alsa-sys 0.4.0 is used without `use-bindgen`.
- All three crate tarballs match the `Cargo.lock` SHA-256 values.
- Each tarball is identical to the upstream git commit named in its `.cargo_vcs_info.json`:
  - cpal: tag v0.18.2, commit e1612d5;
  - alsa: f4e5d2b, which has no v0.11 tag;
  - alsa-sys: 2239f2e, tag v0.4.0.
- Releases are x86_64 and aarch64 glibc only. They link the system's `libasound.so.2` dynamically, as ADR 0017 requires. The Nix build uses nixpkgs alsa-lib 1.2.15.3.
- Earful's own crates are `#![forbid(unsafe_code)]`.

**Code paths Earful reaches on Linux** (`src/audio/cpal_source.rs`)
- `cpal::default_host()`. With no features this is always the ALSA host, which calls `snd_config_update()` and reads the ALSA config files.
- `input_devices()` and `description()` for `devices.list`. This runs:
  - `snd_device_name_hint("pcm")`;
  - `snd_card_next`;
  - `snd_ctl_open("hw:N")`;
  - `snd_ctl_card_info` and `snd_ctl_pcm_info` for each card.
- `default_input_config()`. This opens the PCM and probes the hw_params space: 23 formats, rates, and channels capped at 64.
- `build_input_stream::<T>` for F32, I16, I32, U16, I8, U8 and F64, with `BufferSize::Default` and `timeout = Some(2 s)`. Then `play()`.
- One worker thread (`cpal_alsa_in`) runs `poll`, `revents`, `avail_delay`, `status` and `readi` into a period-sized buffer, then calls Earful's callback.
- Earful's callback (`FrameSink::push_interleaved`) downmixes to mono f32 into a lock-free ring buffer. It does not allocate or block.
- Errors:
  - `DeviceNotAvailable` and `StreamInvalidated` set a `lost` atomic;
  - everything else increments a `glitches` atomic.
- Dropping the `Stream` (the `OpenInput.guard`) stops the worker and closes the PCM.

**Where input comes from**
- The kernel ALSA driver: audio samples, card and PCM names. USB devices supply their own product strings.
- The ALSA configuration: `/usr/share/alsa`, `/etc/asound.conf`, `~/.asoundrc` and `~/.config/alsa/asoundrc`. It decides which plugin `.so` files libasound loads into Earful. On PipeWire desktops that is `libasound_module_pcm_pipewire.so`, which loads libpipewire. On PulseAudio desktops it is the pulse plugin, which loads libpulse.
- The local sound server, through those plugins.
- The local user, who picks a device by name.
- Nothing from the network, and nothing from model files.

**Device tests.** Device tests open every listed device in turn (design 14). The real attack surface is therefore: cpal's ALSA host, the PCM, ctl, card, device_name and poll parts of alsa, libasound, and whatever plugins the configuration names.

## 3. Governance

| Signal (2026-12-19) | cpal (RustAudio) | alsa / alsa-sys (diwic) | alsa-lib (upstream C) |
|---|---|---|---|
| crates.io owners | tomaka, team `rustaudio:cpal-maintainers` | **diwic**, team `rustaudio:cpal-maintainers` (alsa-sys also tomaka) | n/a |
| Who publishes | `rustaudio-publish-bot` for 0.17.1–0.18.2; no trusted publishing | diwic personally, every release | Jaroslav Kysela (perex) |
| Commits in the last 12 months | Marco Farruggio 62, LastExceed 35, Roderick van Domburg (alsa-host work in Aug 2026), others | David Henningsson (diwic) 14 of 25; others are drive-by PRs | Kysela 71 of about 100; Takashi Iwai is the long-time co-maintainer |
| Bus factor | about 3 active maintainers in an organisation | **1** (the RustAudio team can publish as a fallback) | about 2 core people |
| Organisation backing | Volunteer GitHub org | None (personal repo) | ALSA project (perex at Red Hat, tiwai at SUSE) |
| Security policy | `SECURITY.md`: private reporting, no SLA | **None** | None in repo (Scorecard Security-Policy 0); handled via alsa-devel or distros |
| Advisories | RustSec: none; GHSA: 0 | RustSec: none; GHSA: 0 | CVE-2026-25068, -90781, -96674, -96675 (topology, ctl ASCII parse, pcm_multi config); CVE-2005-0087 (old) |
| Signed tags or commits | 13 of the last 100 commits verified; tags not signed; Scorecard Signed-Releases -1 | 36 of 100 verified (web merges); tags not signed | 0 of 100 verified |
| CI | platforms, quality, **ASan and TSan** workflows (one run with `alsa:null`) | `rust.yml` build and test | build, Coverity, PR validation |
| Fuzzing | None (Scorecard 0; not in OSS-Fuzz) | None | None (not in OSS-Fuzz); Coverity scans |
| Scorecard | **5.0** (2026-11-30) | **3.3** (2026-12-07; Maintained 1, Security-Policy 0) | **3.8** (2026-11-30) |
| Downloads (all time / 90 days) | 35.5M / 14.4M | 35.3M / 13.0M (alsa-sys 33.3M / 12.8M) | Every Linux distro |
| Reverse dependencies | 874 | 60 (alsa-sys 16) | n/a |
| Newer versions | master is 0.19.0 (unreleased) on alsa 0.12.2 | alsa 0.12.2 (2026-12-09); alsa-sys 0.6.1 | 1.2.16.1 |
| Open issues | 124 (several open ALSA bugs, see section 4) | 3, all about errno sign and read-only opens | 62 |

**Notes**

- **[fact]** cpal handles reports reasonably quickly. For the disconnect error loop, issue #1473 was opened on 2026-12-14 and two fix PRs (#1474, #1476) followed within three days. Neither is merged as of 2026-12-19.
- **[fact]** cpal's `SECURITY.md` gives a private channel but no response commitment.
- **[fact]** alsa-rs is effectively one maintainer, who has been active for many years. Contributors include Roderick van Domburg of cpal.
  - The fix for a real stack overflow on 32-bit time64 targets (alsa-rs #158, July 2026) was merged and released the same day.
  - That bug does not affect alsa 0.11.0 on x86_64 or aarch64: there, alsa-sys 0.4.0 and libc's `timespec` agree at 16 bytes.
- **[fact]** The existing exemption note says "Mozilla audited 0.4.3 to 0.9.1". That is true as a chain of deltas, but Firefox's own `config.toml` lists alsa 0.4.3 as an **exemption**, so the chain has no audited base. Google's alsa-sys audit covers 0.2.1, at `safe-to-run` only.
- **[fact]** alsa-lib's 2026 CVEs are all in code Earful does not use (the topology decoder, control-name parsing) or that needs a malicious ALSA config: the `pcm_multi` abort, CVE-2026-96675. None is in the PCM capture path. Releases link the distro's libasound, so which CVE fixes a user has depends on their distro.
- **[judgement]** Governance is the weakest part of this area. The most likely supply-chain incident is a hijacked crates.io account for diwic or for the RustAudio bot. Two things make that worse: no release is signed or published through trusted publishing, and the code runs inside a microphone-holding process.

## 4. Code review

### Scope and depth

| Code | Depth |
|---|---|
| cpal `src/host/alsa/mod.rs` (1,725 lines) and `enumerate.rs` (157) | **Read in full**, with all 10 unsafe lines |
| cpal `build.rs`, `Data` and `as_slice` (`lib.rs:585-660`), `traits.rs` stream builders, `host/mod.rs` monotonic wrappers, `equilibrium.rs`, `platform/mod.rs` host selection | Read |
| Other cpal hosts (about 20k lines) | Not read; not compiled on Linux. Exception: I read the PipeWire host's size and structure for section 7 |
| alsa: `lib.rs`, `error.rs`, `poll.rs`, `device_name.rs`, `card.rs`, `config.rs`, `io.rs`, all of `pcm.rs` that cpal calls (PCM, IO, HwParams, SwParams, Status, Info) and the parts of `ctl_int.rs` cpal calls (Ctl, DeviceIter, pcm_info) | **Read in full** |
| alsa `seq`, `mixer`, `rawmidi`, `hctl`, `direct/` (mmap ioctls), `chmap` | Not read; Earful does not reach them |
| alsa-sys `build.rs`, `lib.rs` | Read |
| alsa-sys `generated.rs` (14.7k lines) | **About 75 declarations on cpal's path** compared mechanically against alsa-lib 1.2.15.3 `pcm.h`, `control.h` and `conf.h`, plus the key typedefs, enums and struct layouts. The rest was not checked |
| alsa-lib C | Not audited. I read only `pcm_local.h` (locking, `__snd_pcm_state`), `local.h` (`snd_open_device`), the ioplug state op, and the dmix and dsnoop state ops, to check specific assumptions |

**Unsafe counts [fact]**
- cpal's ALSA host has 10 unsafe lines, of four kinds:
  - the wake pipe: `pipe`, `read`, `write` and two `close`;
  - `unsafe impl Sync for StreamInner`;
  - two `Data::from_parts`;
  - two inside the `realtime` feature, which is off.
- cpal core on Linux has 5: `Data` slice casts and `equilibrium.rs`, which is output only.
- alsa has 763 lines that contain the word `unsafe`:
  - 379 in the generated `direct/asound_ioctl.rs`;
  - 149 in `seq.rs`;
  - 65 in `ctl_int.rs`;
  - 51 in `pcm.rs`.
- alsa also has **236 `acheck!` call sites**, each of which is an unsafe FFI call that the word count does not catch. Read the exemption note's "763 unsafe lines, nearly all acheck!" in that light.
- On the cpal path, almost all FFI calls pass:
  - an owned handle (`self.0`);
  - a stack out-parameter;
  - or a slice's pointer and length.

**Ownership and Drop [fact]**
- Each handle type has exactly one `Drop` that frees it:
  - `PCM` with `snd_pcm_close`;
  - `HwParams` and `SwParams` with `_free`;
  - `Info`, `CardInfo` and `Ctl`;
  - `HintIter` with `snd_device_name_free_hint`.
- `HwParams<'a>` and `SwParams<'a>` borrow the `PCM`, so they cannot outlive it.
- String getters return `&str` tied to `&self` (`from_const`), or copy and `free` (`from_alloc`, which also frees on the UTF-8 error path).
- `Status` is a 152-byte stack buffer, 8-byte aligned, with a runtime `assert!(snd_pcm_status_sizeof() <= 152)`. I checked 152 against the x86_64 struct layout.

**Send and Sync [fact]**
- alsa types are `Send` only; none is `Sync`.
- `PCM` is `(*mut snd_pcm_t, Cell<bool>)`. The `Cell` is a runtime guard against two IO objects at once.

**Buffers [fact]**
- `readi` passes `snd_pcm_bytes_to_frames(buf.len())`, so ALSA uses its own frame size and cannot write past the slice.
- cpal's loop slices `buffer[frames_read * frame_size..]` only while `frames_read < period_size`, so the index stays in bounds.
- `avail < period_size` is compared as a signed value, so a negative `avail` from a driver is rejected.
- Channels are capped at 64 during enumeration. Period and buffer sizes are checked for zero before use.

**ABI [fact]** The declarations I checked (snd_pcm_*, hw_params, sw_params, status, info, ctl, card and hint functions) match the headers in argument types and order.
- `snd_pcm_uframes_t` is `c_ulong` and `snd_pcm_sframes_t` is `c_long`.
- `snd_htimestamp_t` is `libc::timespec`, which is correct on Earful's 64-bit targets.
- The state constants match, including `PRIVATE1 = 1024`.
- `_snd_pcm_audio_tstamp_config` is `repr(C, align(4))`, as in C.

**build.rs [fact]**
- alsa-sys runs `pkg_config::Config::new().statik(false).probe("alsa")` with `links = "alsa"`, and nothing else unless `use-bindgen` is on. It does no download, compiles no C, and touches no files beyond what pkg-config reads.
- cpal's build.rs only reads `CPAL_ASIO_DIR`. alsa has no build.rs.

**File, network and process access [fact]**
- None in the Rust code apart from cpal's pipe and `poll`. All other file access happens inside libasound and its plugins: config files, `/dev/snd/*`, `/proc/asound`, plugin `.so` files, sound-server sockets.
- libasound opens its device nodes with `O_CLOEXEC` (`include/local.h:335-337`).

### Findings

| # | Finding | Where | Severity | Reached by Earful? |
|---|---|---|---|---|
| F1 | **Negative errno makes the worker loop on disconnect.** `alsa::error::from_code` stores ALSA's negative return code, while `acheck!` stores `-r`. That affects `PCM::revents()` and `poll::poll()`. cpal's `From<alsa::Error>` matches positive `ENODEV`, so `-ENODEV` from `snd_pcm_poll_descriptors_revents` becomes `BackendError`. The worker reports it and polls again with no back-off: about 4M callbacks in 3 s in the reporter's test. Upstream: cpal #1473 (open), fix PRs #1474 and #1476 (open); alsa-rs #163 and #164 (open). | alsa `error.rs:60`, `pcm.rs:359-363`, `poll.rs:44-54`; cpal `host/alsa/mod.rs:1112`, `:960`, `:1713` | Medium (a reliability bug, not memory-safety) | **Yes.** It is the same input worker and the same `From` impl. Confirmed on bluez-alsa; the PipeWire ALSA plugin's behaviour is not verified. Earful's callback only does an atomic add, and with no frames arriving the 1 s stall watchdog marks the mic lost and drops the stream (the worker checks `dropping` on every loop). Cost: about 1 s of one core, and a `glitches` count in the millions in that recording's report. Also, `poll()` failing with EINTR yields errno -4, which becomes `BackendError` and is counted as a glitch; that is harmless. |
| F2 | **`unsafe impl Sync for StreamInner` relies on unstated invariants.** (a) alsa-lib must be built with `THREAD_SAFE_API` (the default), and `LIBASOUND_THREAD_SAFE` must not be `0`, which turns off all PCM locks (`pcm_local.h:1190-1222`). (b) `PCM`'s `Cell<bool>` must be touched only by the worker, since `io_bytes()` sets and clears it on every period. | cpal `mod.rs:750` | Low | Partly. `play()` calls `state()` and `start()` from Earful's opening thread while the worker runs. Both are lock-protected in alsa-lib, and neither touches the `Cell`. No UB on Earful's path unless someone sets `LIBASOUND_THREAD_SAFE=0`, which is self-inflicted. `pause()` and `now()`, which would add more cross-thread calls, are not used. |
| F3 | cpal: memory safety (latent, not with glibc's allocator); details withheld until reported upstream | cpal | Low (latent) | Yes, but safe with glibc |
| F4 | cpal: robustness of stream shutdown; details withheld until reported upstream | cpal | Low | Rarely |
| F5 | **A blocking open freezes every open.** `open_pcm` holds a process-wide mutex across `snd_pcm_open`, so one hung open (an odd config, or a hung sound server) blocks every later open and probe in the process (cpal #1428, "by design"). Separately, Earful's `OPEN_TIMEOUT` ("how long cpal may take to set up a stream") is not an open deadline on ALSA: cpal uses it as the worker's `poll()` timeout. | cpal `mod.rs:96-115`, `:860-868`; Earful `cpal_source.rs:9-10`, `:136-144` | Low | Possible. Opens run on `spawn_blocking`, so the runtime survives, but the microphone stays unusable until restart. |
| F6 | alsa, cpal: crashes (panics) on values a buggy or third-party plugin could return; details withheld until reported upstream | alsa, cpal | Low | Only through such a plugin; on the worker, a panic ends capture and the watchdog reports `mic_lost` |
| F7 | **Device names reach the terminal unescaped (Earful side).** Names come from kernel card and PCM names (for USB, from the device's own product string) and from ALSA config `DESC` hints. They reach `devices.list`, the `earful devices list` text output, `AudioError` messages and logs without control-character filtering. alsa rejects invalid UTF-8; the kernel caps names at 80 bytes; whether the kernel strips control characters is **not verified**. | Earful `cli.rs:621-627`, `cpal_source.rs:27-56` | Low | Yes. Terminal-escape injection by a malicious USB device or local config is possible. |
| F8 | alsa: memory safety in a code path that is not compiled with the `std` feature, which cpal keeps on; details withheld until reported upstream | alsa | Info | No |
| F9 | **libasound loads plugins into Earful.** libasound and the plugins named by the configuration run in Earful's process, including libpipewire through `pipewire-alsa`. The 2026 alsa-lib CVEs are outside the PCM capture path; CVE-2026-96675 (an abort) needs a malicious `~/.asoundrc`. | system | Info | Yes, by design. The trust boundary is the same user. |

**Disappearing devices [fact]**
- `POLLHUP` or `POLLNVAL` gives `DeviceNotAvailable` and the worker exits.
- `ENODEV` from `acheck!` paths (`avail_delay`, `readi`) also gives `DeviceNotAvailable`.
- The `Disconnected` state at a poll timeout is handled too.
- The gaps are F1, and devices behind a sound server that simply go quiet. Earful's stall watchdog covers both.

**Xruns [fact]** `EPIPE` leads to `prepare()` and `start()`, reported through `error_callback`, which Earful counts. Suspend goes through `try_resume`. Partial periods are treated as xruns rather than delivered half-filled.

## 5. Risk assessment

**Likelihood: low.**
- **[judgement]** No attacker-controlled data from outside the machine reaches this code.
- The realistic triggers are:
  - hardware unplugging (F1: a bounded CPU burst);
  - a malicious USB device's name string (F7: terminal escape);
  - an odd local config (F5, F6);
  - a supply-chain compromise of a crate release. That is low but not negligible, given a single unsigned personal publisher for alsa and alsa-sys and a bot token for cpal.

**Impact**
- From the bugs found:
  - about 1 s of 100% CPU on one core and an inflated glitch count after a disconnect;
  - a wedged microphone until restart (F5);
  - capture ending with `mic_lost` (F6);
  - possible terminal-escape injection in `earful devices list` (F7).
- No wrong text, no audio leak and no code execution from any bug I found.
- From a compromised release or a native-code bug in libasound or its plugins:
  - **High.** The code runs inside Earful, which holds the microphone, has network access and can read the person's files and keyring session.
  - It could record outside sessions and send audio out.
  - A capture through PipeWire would show in the desktop's microphone indicator; direct `hw:` capture would not, but PipeWire normally holds those devices busy.

**Overall: Medium.** The code itself is in good shape for what it does:
- a small unsafe surface in cpal;
- mechanical FFI in alsa that is checked by length and ownership;
- declarations that match libasound's ABI;
- active upstream work on the ALSA host.

Nothing I found is a memory-safety bug Earful reaches, and Earful's watchdog and lock-free callback already absorb the worst reliability bug (F1). The rating stays above low because of governance and impact together: a bus factor of one, no security policy and unsigned releases for alsa and alsa-sys, in a process with microphone and network access and no isolation. That leaves trust in a few publishers as the main protection.

## 6. Recommendation

**Accept with conditions.** On approval, record cpal 0.18.2, alsa 0.11.0 and alsa-sys 0.4.0 at **`safe-to-deploy`** as a tier 3 audit of the Linux-reachable code. The audit covers:
- cpal's ALSA host and core;
- the PCM, ctl, card, hint, config and poll parts of alsa;
- alsa-sys's `build.rs` and the declarations on cpal's path.

It does not cover:
- cpal's other hosts;
- alsa's `seq`, `mixer`, `rawmidi`, `hctl` and `direct/`;
- the rest of `generated.rs`;
- alsa-lib, which is the upstream library and is assessed at tier 2 under its own name.

Conditions:
1. **Fix F7 in Earful:** strip control characters from device names before printing or logging, and bound their length.
2. **Correct the exemption notes:**
   - Mozilla's alsa chain rests on a Firefox exemption at 0.4.3;
   - the 763 unsafe lines exclude 236 `acheck!` call sites and are mostly generated ioctl and seq code;
   - `OPEN_TIMEOUT` is a poll timeout, not an open deadline (fix the comment in `cpal_source.rs`).
3. **Re-audit triggers:**
   - any version change;
   - turning on any cpal feature (`pipewire`, `pulseaudio`, `realtime`, `jack`);
   - a RustSec or GHSA advisory for these crates, or a libasound CVE in `src/pcm` or `src/conf`.
   - Moving to cpal 0.19 or alsa 0.12.2 needs a delta audit. From alsa 0.9.1 to 0.11.0 about 3,000 lines changed, 287 of them in `pcm.rs`, which gives a sense of the size.
4. **Take the F1 fix when it lands,** as cpal #1474 or #1476 and/or alsa-rs #164, through a delta audit. Until then, keep Earful's stall watchdog and lock-free error callback as they are: they are what limit F1.

## 7. Remediation

| Action | Effort | Reduces | Priority |
|---|---|---|---|
| **Earful: sanitise device names** (drop control and bidi characters, cap at about 128 characters) in `cpal_source.rs` before they enter `Device`, `InputInfo` and `AudioError` | S | F7 terminal-escape injection from USB product strings and ALSA config | 1 |
| **Earful: test the F1 bound.** A test with a fake source whose error callback fires continuously with no audio, checking `mic_lost` within the stall time and a capped or flagged glitch count. Consider reporting "glitches > N/s" as lost. | S | A regression of the watchdog that limits F1 | 2 |
| **Upstream (review, not new):** review and test cpal PR #1474 (sign normalisation) and alsa-rs PR #164. Suggest in #1473 that the worker also back off or end after repeated identical `BackendError`s | S | F1 at the source | 2 |
| **Earful: fix the `OPEN_TIMEOUT` comment, and put a deadline on `open()`.** The session already waits on `spawn_blocking`; on timeout, report `error_mic` "sound system not responding" | S | F5 confusion; a session that hangs on a stuck open | 3 |
| **Upstream report draft (cpal), not filed:** F3 and F4, with fixes, through cpal's private reporting (`SECURITY.md`) | S | F3 latent UB under a non-glibc allocator; F4 | 3 |
| **Upstream issue draft (cpal):** add a SAFETY comment to `unsafe impl Sync for StreamInner` naming the alsa-lib thread-safety requirement and the `Cell` invariant, or move cross-thread calls behind a small mutex | S | F2 future regressions | 4 |
| **Upstream report draft (alsa-rs), not filed:** F6 and F8, with fixes; ask for a `SECURITY.md` with a private contact | S | F6, F8; governance | 5 |
| **Defence in depth: capture helper process.** Run cpal in a child (`earful capture`) that streams f32 frames over a pipe. Restrict it with seccomp (no `AF_INET`/`AF_INET6` sockets, no `execve`) and Landlock (read-only: ALSA config and plugin directories, `/proc/asound`; read-write: `/dev/snd`, the PipeWire and Pulse sockets). The main process stays network-capable for downloads. | L | A compromised cpal, alsa, libasound or plugin can no longer send audio out or read files. This is the biggest cut in impact | 6 |
| **Defence in depth: lighter step.** Apply Landlock file-system restrictions to the whole Earful process after start-up | M | Limits file access by compromised native code; does not stop sending audio out | 7 |
| **Monitoring:** watch RustSec and GHSA for cpal, alsa and alsa-sys; watch alsa-lib CVEs touching `src/pcm`, `src/conf` or `src/control`; record publisher identity (`rustaudio-publish-bot`, diwic) in vet notes and treat a publisher change as a re-audit trigger | S | Late discovery of a compromise | 2 |
| **Pinning:** keep `cpal = "=0.18.2"`. alsa and alsa-sys are pinned only by `Cargo.lock`; that is enough with `--locked`, but `deps-check` should fail on a version change without a matching audit, which cargo-vet already does | S | Silent upgrades | done |

### Alternatives

| Option | Unsafe and native code in Earful's process | Maintenance and adoption | Fit for Linux-only capture | Verdict |
|---|---|---|---|---|
| **cpal ALSA host (current)** | About 10 unsafe lines in the host, mechanical alsa FFI, libasound plus whatever plugin the config loads (libpipewire on most desktops) | cpal: active org, 35M downloads. alsa: one maintainer, 35M downloads | Works on every distro; needs only `libasound.so.2` (ADR 0017) | **Keep** |
| **cpal with `pipewire` feature** (exists in 0.18.2; `default_host()` then prefers PipeWire, falls back to Pulse, then ALSA) | Adds the 2.5k-line PipeWire host (new in 0.18, several fixes in 0.18.2), pipewire-rs (271 unsafe) and libspa (175 unsafe). The ALSA host and libasound **stay compiled in** | pipewire-rs is official freedesktop GitLab, owners include Wim Taymans and Collabora people; 4.8M downloads | The binary needs `libpipewire-0.3.so.0` at load time, which breaks ADR 0017 and machines without PipeWire unless cpal #1421 (runtime loading) lands. pipewire-sys runs **bindgen at build time** (system-deps plus clang) | Not now. Revisit if cpal loads backends at runtime |
| **pipewire-rs directly** | The same native libraries as above, minus libasound in the capture path; Earful would own the stream and format negotiation code (no unsafe if pipewire-rs's safe API is enough) | As above | Linux-only is fine, but the same linking and ADR 0017 problem, and no fallback for PulseAudio-only or bare-ALSA systems | No: more code to own, same native code underneath |
| **libpulse bindings** (`libpulse-binding` 2.30.1) | 502 unsafe lines plus libpulse in-process | One maintainer (jnqnfe); last release 2025-04; 4 RustSec advisories (2018–2020, memory-safety) | Links `libpulse.so.0`, which breaks ADR 0017 | **No** |
| **cpal with `pulseaudio` feature** (uses the pure-Rust `pulseaudio` 0.3.2 protocol crate) | **2 unsafe lines, no C client library.** Talks the native protocol over the Unix socket to pipewire-pulse or PulseAudio; libasound is still linked but its plugins are not loaded unless the ALSA fallback is used | One maintainer (colinmarc), 0.3.x, 565k downloads, active in 2026 | Covers almost every desktop (PipeWire ships pipewire-pulse); falls back to ALSA; keeps ADR 0017 | **Worth an experiment (M)**: the smallest native surface in Earful's process. Needs its own tier 3 audit of the protocol parser (11.6k lines, data from a local, same-user server) |
| **PipeWire over portals** | n/a | n/a | **Not possible:** xdg-desktop-portal has no microphone or audio-capture interface (only Camera, ScreenCast and others; checked the interface list 2026-12-19). Sandboxed apps use the Pulse socket | No |

## 8. Sources

**Earful**
- herdr-voice (depth-1 clone, 2026-12-19): `modules/earful/crates/earful/src/audio/{cpal_source,mod,capture,convert}.rs`, `src/cli.rs`, `Cargo.toml`, `Cargo.lock`, `supply-chain/config.toml`, `nix/earful.nix`, `scripts/release.ts`, `docs/adrs/0005-security-first.md`, ADR 0020 (PR #31), `openspec/changes/add-voice-dictation/design.md` §4 and §14.

**Crate sources**
- cpal 0.18.2: https://crates.io/api/v1/crates/cpal/0.18.2/download, compared with https://github.com/RustAudio/cpal/tree/v0.18.2.
- alsa 0.11.0: https://crates.io/api/v1/crates/alsa/0.11.0/download, compared with https://github.com/diwic/alsa-rs/commit/f4e5d2be8adb8f12c29d4ea1e5a48b670c50712f.
- alsa-sys 0.4.0: https://crates.io/api/v1/crates/alsa-sys/0.4.0/download, compared with https://github.com/diwic/alsa-sys/commit/2239f2e3ce3350934e7b1a6e206c267623b1e60d.

**alsa-lib**
- Source at v1.2.15.3: https://github.com/alsa-project/alsa-lib/tree/v1.2.15.3. Files read: `include/{pcm,control,conf,global,local}.h`, `src/pcm/{pcm.c,pcm_local.h,pcm_ioplug.c,pcm_dmix.c,pcm_dsnoop.c}`.

**Upstream issues and PRs**
- cpal: https://github.com/RustAudio/cpal/issues/1473, /pull/1474, /pull/1476, /issues/1428, /issues/1421, /pull/1401.
- cpal `SECURITY.md`: https://github.com/RustAudio/cpal/blob/master/SECURITY.md.
- alsa-rs: https://github.com/diwic/alsa-rs/issues/163, /pull/164, /pull/158.

**Registry and Scorecard data**
- crates.io owners, versions and reverse dependencies: https://crates.io/api/v1/crates/{cpal,alsa,alsa-sys}.
- OpenSSF Scorecard: https://api.securityscorecards.dev/projects/github.com/{RustAudio/cpal,diwic/alsa-rs,alsa-project/alsa-lib}.

**Advisories**
- RustSec: https://github.com/rustsec/advisory-db/tree/main/crates (no entries for cpal, alsa, alsa-sys, pipewire, libspa or pulseaudio; four for libpulse-binding).
- NVD: https://services.nvd.nist.gov/rest/json/cves/2.0?keywordSearch=alsa-lib (CVE-2026-25068, CVE-2026-90781, CVE-2026-96674, CVE-2026-96675).

**Imported audits**
- Mozilla: https://raw.githubusercontent.com/mozilla/supply-chain/main/audits.toml (alsa deltas 0.4.3 to 0.9.1).
- Firefox exemptions: https://raw.githubusercontent.com/mozilla-firefox/firefox/main/supply-chain/config.toml (alsa 0.4.3 exemption).
- Google: https://raw.githubusercontent.com/google/supply-chain/main/audits.toml (alsa-sys 0.2.1).

**OSS-Fuzz:** https://github.com/google/oss-fuzz/tree/master/projects (no alsa-lib, cpal or pipewire project).

**Portals:** https://github.com/flatpak/xdg-desktop-portal/tree/main/data (no microphone interface).

**Alternatives (crates.io metadata and unsafe counts from the crate sources)**
- pipewire 0.10.1, libspa 0.10.1, pipewire-sys 0.10.1 (`build.rs` uses system-deps plus bindgen);
- pulseaudio 0.3.2 (https://github.com/colinmarc/pulseaudio-rs);
- libpulse-binding 2.30.1.

## Decision

- **Status:** Pending: the owner's review.
- **By:** —
- **Date:** —
- **Conditions:** —
- **Comments:** —

### Records decided on their own

The owner decided these records on their own, as recommended in the exemption review of 2026-12-19; their notes in
`audits.toml` and `config.toml` hold the audit and its conditions. The report above stays pending:

- `audits.alsa` 0.11.0 and `audits.alsa-sys` 0.4.0: **approved** by @dafrick on 2026-12-19.
