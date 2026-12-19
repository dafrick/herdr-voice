# Review: text out (arboard, wl-clipboard-rs, wayland-rs, x11rb)

- **Covers:** arboard 3.7.0, wl-clipboard-rs 0.9.5, wayland-client 0.31.15, wayland-backend 0.3.17, wayland-sys 0.31.11, x11rb 0.13.2, x11rb-protocol 0.13.2.
- **Records:** `audits.toml`: `arboard`, `wl-clipboard-rs`, `wayland-client` and `wayland-sys` (approved), `trusted.wayland-backend`, `trusted.x11rb` and `trusted.x11rb-protocol` (tier 2).
- **Report:** an AI agent's deep audit, dated 2026-12-19. It is not a person's attestation; the decision at the end says what the owner decided.
- **Re-review by:** 2027-06-19 (governance included, even if no version changes), and on any trigger in the [procedure](../README.md#when-to-come-back).
- **Withheld:** findings not yet fixed or reported upstream are summarised without their details, until they are reported.

Snapshot date for every figure: 2026-12-19. Repo state: dafrick/herdr-voice `main` at 91ccf83.
Crates covered: arboard 3.7.0, wl-clipboard-rs 0.9.5, wayland-client 0.31.15, wayland-backend 0.3.17,
wayland-sys 0.31.11, x11rb 0.13.2, x11rb-protocol 0.13.2. Every crate in scope is covered here, whatever its
tier today.

Markers: **[checked]** is a fact I verified today, from the crate source, the Earful source or a public API.
**[judgement]** is my assessment. **[not verified]** is something I believe but did not confirm.

## 1. Summary

- **The code risk is low.** On Earful's build the Linux text-out path is pure Rust:
  - libwayland and libxcb are not linked or dlopened. **[checked]**
  - wayland-backend and wayland-client have 3 unsafe sites in compiled, reachable code, each about fd lifetimes. **[checked]**
  - arboard, wl-clipboard-rs and x11rb (with its features as built) contain no unsafe code. **[checked]**
  - The only peers whose input gets parsed are the compositor and the X server, which already see every keystroke. On X11 a third peer exists: other X clients, through synthetic events.
- **The privacy risk is medium, and it comes from the clipboard model, not from bugs.**
  - Every process of the same user that can reach the display can read dictated text that went to the clipboard. This holds on X11 and on wlroots-style data-control compositors.
  - The text stays readable until something replaces it or Earful exits. With the default idle exit, that is up to about 10 minutes after the last activity.
  - When the `xclip`, `xsel` or `wl-copy` fallback is used, the text stays readable indefinitely, and it carries no clipboard-manager hint.
- **Overall rating: Low (code and supply chain) / Medium (privacy of clipboard-delivered text).**
- **Recommendation: accept with conditions.**
  - Move `wayland-backend`, `x11rb` and `x11rb-protocol` from exemptions to real tier records.
  - Make five small Earful changes:
    - remove the `xclip`/`xsel` fallback;
    - pass `--sensitive` to `wl-copy`;
    - refuse a TCP `DISPLAY`;
    - strip `WAYLAND_SOCKET`;
    - sanitise in `result.copy`.
  - Add a timed clear of clipboard text. Earful can do this itself on X11; on Wayland it needs a small upstream API.
  - All seven crates would meet `safe-to-deploy`.

## 2. How Earful uses it

**[checked]** in `modules/earful/crates/earful/` (Cargo.toml, `src/sink/{mod,clipboard,text}.rs`, `src/session/mod.rs`,
`src/client.rs`):

- **Features.**
  - `arboard = { version = "3.7.0", default-features = false, features = ["wayland-data-control"] }`. Image support is off.
  - wl-clipboard-rs is built with no features: `native_lib` and `dlopen` are off.
  - wayland-backend has neither `client_system` nor `log`, so it uses the pure-Rust `rs` backend.
  - wayland-sys has no features. `Cargo.lock` lists only `pkg-config` as its dependency (no `dlib`, no `libc`).
  - x11rb has no features: no `allow-unsafe-code`, no `dl-libxcb`, no extensions, no `cursor` or `resource_manager`. Its lock deps are `gethostname`, `rustix` and `x11rb-protocol` only.
  - Earful installs no `log` logger, so every `log::trace!`/`warn!` in these crates is a no-op. Their arguments are never evaluated.
- **Who calls the clipboard.** One `SystemClipboard` is shared by three callers:
  1. the `clipboard` sink (`sink/clipboard.rs:227`), which the client picks explicitly;
  2. the fallback of the `herdr-terminal` sink when the terminal is gone, the insert fails or the text is over 64 KiB (`sink/mod.rs:81`);
  3. `result.copy` (`session/mod.rs:860`), which copies the kept last result again on request.
  - Direct insert (herdr `hc connect` bracketed paste) and the `return` sink never touch the clipboard.
- **Order of attempts.** Each attempt is tried only if the one before fails:
  1. `arboard::Clipboard::new()`. When `WAYLAND_DISPLAY` is set it tries Wayland data-control first; it falls back to X11 through x11rb when that fails or when only `DISPLAY` is set.
  2. `set().exclude_from_history().text(..)`, which adds `x-kde-passwordManagerHint: secret` (`clipboard.rs:87-90`).
  3. The CLI tools, found on `PATH`: `wl-copy --type text/plain;charset=utf-8`, then `xclip -selection clipboard -in`, then `xsel --clipboard --input`. These get no hint. They are run with a 2 s timeout and their output goes to `/dev/null`.
- **Selection used.** Only CLIPBOARD (`LinuxClipboardKind::Clipboard`, the arboard default). PRIMARY and SECONDARY are never set. **[checked]**
- **Lifetime of the arboard instance.** Earful keeps one instance for the service's life (`clipboard.rs:49-81`) and drops it after an error.
  - On X11, arboard's serving thread keeps answering requests until another client takes the selection.
  - On Wayland, every copy opens a new compositor connection and a new thread that serves until the compositor cancels the source. The `Clipboard` instance holds nothing on Wayland.
  - The service exits on idle after `idle_exit_s` (default 600 s, `config.rs:63`).
- **Input that reaches the crates.**
  - Outbound: the sanitised dictated text. `result.copy` sends it unsanitised (finding E1).
  - Inbound, Wayland: compositor events, i.e. registry, seat, data-device and source `send`/`cancelled` events.
  - Inbound, X11: the X server's replies and events, plus selection events that any other X client can cause or forge.
  - Environment: `WAYLAND_DISPLAY`, `WAYLAND_SOCKET`, `XDG_RUNTIME_DIR`, `DISPLAY`, `XAUTHORITY`, `HOME` and `WAYLAND_DEBUG`.
  - Nothing reaches these crates from the network, unless `DISPLAY` names a TCP host (finding E3).
- **Earful never reads the clipboard.** All paste and get paths (arboard `get_*`, wl-clipboard-rs `paste`/`watch`, tree_magic_mini autodetect) are compiled but unreachable. **[checked]**

### Who can read dictated text, and for how long

All judgements below rest on the code above; the protocol behaviour is standard. **[judgement]**

| Path | Who can read it | For how long |
| --- | --- | --- |
| X11 (Xorg, or XWayland when arboard falls back) | Any X client on that display: `ConvertSelection` at any time, and an XFixes `SelectSelectionInput` watcher sees every change at once. | Until another client copies, or Earful drops arboard or exits. On drop, arboard clears the selection instead of handing it to the clipboard manager, because the hint is set (`x11.rs:745-768`). **[checked]** |
| Wayland with ext- or wlr-data-control (wlroots compositors, KDE, COSMIC and others) | Any client that the compositor lets bind data-control; on wlroots that is usually every unsandboxed client. **[not verified per compositor]** Watchers such as `wl-paste --watch` get every change. | Until the compositor cancels the source (someone else copies) or Earful exits. |
| Wayland compositor without data-control (GNOME) | arboard's Wayland init fails, so it falls back to X11 through XWayland when `DISPLAY` is set; `wl-copy` is reached only after that fails. **[checked: order]** Whether Mutter accepts a selection from an unfocused X client is **[not verified]**. | As for X11. |
| `wl-copy` / `xclip` / `xsel` fallback | Same readers as above. | **Indefinitely**: the tool forks a server that outlives Earful and serves until replaced. No hint, so clipboard managers may keep it. |
| Clipboard managers | Klipper honours `x-kde-passwordManagerHint` **[not re-verified]**. `wl-paste --watch` sets `CLIPBOARD_STATE=sensitive` when the hint is offered (wl-clipboard `wl-paste.c:338-340`), and cliphist skips such entries (`cliphist.go:83-84`). **[checked]** GNOME extensions (GPaste, Clipboard Indicator) **[not checked]**. | Honest managers: not stored. Others: their history retention. |

The hint protects only against honest history managers. It is not access control.

Earful also offers the text again by design:
- `result.copy` and `result.deliver` reuse the last result;
- the last result is kept in `$XDG_RUNTIME_DIR/earful/last.json` (0600) until logout.

Earful never clears the clipboard after insert. There is nothing to clear on direct insert, because the clipboard is not used there.

## 3. Governance

**[checked]** crates.io API, GitHub API, OpenSSF Scorecard API, RustSec advisory-db, all on 2026-12-19.

| Signal | arboard | wl-clipboard-rs | wayland-rs (client, backend, sys) | x11rb, x11rb-protocol |
| --- | --- | --- | --- | --- |
| Repo | 1Password/arboard (organisation) | YaLTeR/wl-clipboard-rs (personal) | Smithay/wayland-rs (organisation) | psychon/x11rb (personal) |
| crates.io owners | ArturKovacs, 1PasswordCratePublisher | YaLTeR (Ivan Molodetskikh), bugaevc (Sergey Bugaev, author of C wl-clipboard) | elinorbgr, team `smithay:publishers` | psychon (Uli Schlachter), alone |
| Publisher of this version | 1PasswordCratePublisher, 2026-10-15 | YaLTeR, 2026-10-26 | ids1024: client 2026-07-22, backend 2026-08-14, sys 2026-03-31 | psychon, 2025-08-29 |
| Trusted publishing | none | none | none (tag CI job publishes with `CRATES_TOKEN`; these versions were manual backport releases) | none |
| Who commits | last 100 commits: complexspaces 47, ~25 others; top all-time: complexspaces 89, ArturKovacs 73, aweinstock314 72 | last 100: YaLTeR 78; all-time YaLTeR 172, others ≤4 | last 100: ids1024 86; all-time elinorbgr 972, ids1024 297 | last 100: psychon 51, mergify 39; all-time psychon 1607, eduardosm 187 |
| Bus factor | 2–3 (1Password staff) | 1 (bugaevc is a second owner) | 2 active (elinorbgr, ids1024 of System76) plus a team | 1 owner, a few regular reviewers |
| Last commit | 2026-12-09 | 2026-10-26 | 2026-12-09 | 2026-12-14 |
| Tags and signing | v3.7.0 lightweight tag, unsigned commit | v0.9.5 annotated, unsigned | `release-YYYY-MM-DD` tags; the 0.31.15 and 0.3.17 backports untagged, from a commit diverged from `master` (10 ahead, 150 behind); unsigned | v0.13.2 annotated, unsigned |
| Source matches repo at `.cargo_vcs_info` sha | yes (src/) | yes | yes (src/ and build.rs for all three) | yes (both crates) |
| SECURITY.md or private reporting | none in repo or org `.github`; private reporting off | none; off | none; off | none; off |
| Advisories (RustSec, GHSA) | none | none | none | none |
| Open security-relevant issues | #195 (promote `exclude_from_history`), #226 (X11 handover timeout) | none matching | **#950 `connect_to_env` should be unsafe** (WAYLAND_SOCKET), #865/#949 (server side, not used by Earful) | #184 Fuzzing (open since 2020), #947 assert in xcb_ffi (not compiled) |
| Scorecard | no entry | 4.0 (2026-11-30; Maintained 10, Code-Review 2, Fuzzing 0, Security-Policy 0) | 5.0 (Maintained 10, Code-Review 2, Token-Permissions 10, Fuzzing 0) | 5.3 (Maintained 10, Code-Review 9, Fuzzing 0) |
| Fuzzing | none | none | none | none (#184 open) |
| Codegen check | n/a | n/a | wayland-scanner proc macro at build time | CI runs the generator and fails on `git diff` (`.github/workflows/CI.yml:26-29`); xcb-proto vendored in repo |
| Downloads (all / 90 days) | 84.9M / 38.0M | 37.0M / 22.4M | client 110M, backend 88M, sys 123M | x11rb 112M / 48.5M |
| Reverse dependencies | 1,671 | 55 | backend 205 | x11rb 410 |

Notes:

- **arboard.**
  - 1Password backs it and ships it in its own desktop app. That is the strongest backing in this group.
  - The publisher account is a 1Password bot user, not trusted publishing. 1Password runs a public bug bounty **[not verified today]**, but the repo does not point to it.
  - The owner has already approved the AI audit of 3.7.0.
- **wl-clipboard-rs.**
  - In practice one maintainer, who is also the author of the niri compositor. He is responsive: 0.9.5 fixed a compositor-triggered panic within a month.
  - The crate has had no unsafe code for years (`#![deny(unsafe_code)]`), and it dropped temp files and `cat` forking in 0.9.0 and 0.9.3.
- **wayland-rs.**
  - The Smithay organisation, with active maintainers from System76 (COSMIC).
  - Tag-driven CI publishes normal releases. The versions we use were manual backport releases from a side branch.
  - The source still matches the recorded commit. Reviewers should diff backports against the previous audited version rather than against `master`.
- **x11rb.**
  - One owner since 2019, with a long and careful record: the generator is checked in CI, and `forbid(unsafe_code)` is the default.
  - Bus factor 1 is the main governance risk. The code is "finished" protocol plumbing, and 0.13.2 is 16 months old.
- **Upstream C libraries.**
  - None is used on Earful's build.
  - libwayland would be used only through `client_system` or `dlopen`, which are off. libxcb only through `allow-unsafe-code` or `dl-libxcb`, which are off.
  - So no upstream C assessment is needed. Turning any of those features on is a re-audit trigger.

## 4. Code review

### Scope and depth

| Crate | Read in full | Sampled | Not read |
| --- | --- | --- | --- |
| arboard 3.7.0 | `platform/linux/{mod,wayland,x11}.rs` (1,946 lines), `lib.rs` and `common.rs` public paths | | `osx.rs`, `windows.rs` (cfg-gated; 67 unsafe, never compiled on Linux) |
| wl-clipboard-rs 0.9.5 | `copy.rs` (copy, serve and source events), `common.rs`, `data_control.rs` dispatch macros | `utils.rs`, `seat_data.rs` | `paste.rs`, `watch.rs` (unreachable from Earful), tests |
| wayland-client 0.31.15 | `conn.rs` connect path and its only unsafe | `event_queue.rs`, `globals.rs` | the rest of 2k lines |
| wayland-backend 0.3.17 | `rs/socket.rs`, `rs/wire.rs` (parser), every unsafe in `rs/` and `lib.rs`, `build.rs` | `rs/client_impl/mod.rs` dispatch, `rs/map.rs` | `rs/server_impl` (compiled, unused), `sys/` (not compiled) |
| wayland-sys 0.31.11 | `lib.rs`, `common.rs`, `build.rs` | | `client.rs`, `server.rs`, `egl.rs`, `cursor.rs` (feature-gated, not compiled) |
| x11rb 0.13.2 | `lib.rs` feature gating, `rust_connection/stream.rs` connect | `rust_connection/mod.rs` | `xcb_ffi` (not compiled), generated `protocol/` request wrappers |
| x11rb-protocol 0.13.2 | `packet_reader.rs`, `Event` type parsing helpers, feature gating | `xauth.rs`, `parse_display` | the generated parsers: about 31k compiled lines (xproto 26.4k plus bigreq, ge, xc_misc, mod.rs) out of 142k in the crate |

**[checked]** All seven `.crate` SHA-256 sums match `Cargo.lock`. Each crate's `src/` (and `build.rs`) is identical to the
upstream repo at the commit in `.cargo_vcs_info.json`. I built and ran nothing.

### Unsafe and FFI (Linux build)

| Crate | Unsafe in compiled code | Kind | Verdict |
| --- | --- | --- | --- |
| arboard | 0 | | |
| wl-clipboard-rs | 0 (`#![deny(unsafe_code)]`; `allow` only on the test module) | | |
| wayland-client | 1: `conn.rs:50`, `OwnedFd::from_raw_fd(WAYLAND_SOCKET)` | fd ownership taken from the environment | Unsound in principle (upstream #950); see W1 |
| wayland-backend | 4 reachable: `rs/socket.rs:56` (`&[OwnedFd]` as `&[BorrowedFd]`), `rs/wire.rs:126` (`BorrowedFd::borrow_raw` then dup), `rs/client_impl/mod.rs:204,229` (fd borrow tied to `&self`). `lib.rs:111,119` are `log`-gated, not compiled. | fd lifetimes and layout | Correct. Both fd types are `repr(transparent)` over `RawFd`, and the borrows outlive no owner. |
| wayland-sys | 2: `common.rs:33-34`, `unsafe impl Send/Sync for wl_interface` | static FFI tables | Harmless: only static tables, never used by the `rs` backend for I/O |
| x11rb | 0 (`forbid(unsafe_code)` without `allow-unsafe-code`). All 75 occurrences are in `xcb_ffi` and `utils::CSlice`, both cfg-gated. | | |
| x11rb-protocol | 0 (`forbid`, `no_std` with `alloc`, no `build.rs`) | | |

- **dlopen.** wayland-sys can dlopen libwayland only with `dlopen` plus `client`. Neither is on: `dlib` is not in the lock. The `build.rs` only probes `pkg-config` for enabled features, so it does nothing here.
- **x11rb's generated code.** It is plain safe Rust: slice parsing with explicit length checks. It is produced from the vendored xcb-proto XML, and CI fails when it is stale.
- **Build-time code.**
  - wayland-backend's `build.rs` compiles C shims only with the `log` feature (off).
  - wayland-client's `build.rs` emits only `check-cfg`.
  - wayland-scanner (a proc macro, audited separately) is the only build-time code generator.

### Parsing of data from the display server

- **Wayland wire (`rs/wire.rs:150-245`).** **[checked]**
  - Header length is checked to be at least 8 and at most the buffer.
  - Strings and arrays are bounds-checked and padded with a non-overflowing `next_multiple_of` (a `u32` widened to `usize`).
  - Strings must be NUL-terminated and valid CStr.
  - A missing fd is an error, not a panic.
  - Receive buffers are fixed: 4096 bytes and 28 fds per `recvmsg`, with `CMSG_CLOEXEC`.
  - No panics on malformed input in the reachable path.
- **X11 packets.** Only the X server can send replies; see X2 for a resource limit that matters only with a hostile X server.
- **Is the peer trusted?** **[judgement]**
  - The compositor and the X server are trusted by construction: they already see every key and pixel.
  - On X11, other clients are not trusted, but they can only:
    - request the selection, which is intended;
    - send events that arboard's X11 backend does not handle safely (A1).
  - On Wayland, other clients cannot address Earful at all. Paste requests come through the compositor as a pipe fd.

### Findings

Severity is for Earful. "Reached" says whether Earful's build and usage get there.

| ID | Where | Finding | Severity | Reached |
| --- | --- | --- | --- | --- |
| A1 | arboard | X11 backend robustness: denial of service; details withheld until reported upstream. Earful's side: Earful then falls back to `xclip`/`xsel`, which carry no history hint and outlive Earful, or ends with `clipboard_unavailable`. | Low (privacy downgrade and denial of service) | Yes, on X11 and XWayland |
| A2 | arboard `wayland.rs:63-71` | `WaitConfig::Until` and the rest of `wait_until` are ignored on Wayland: only `Forever` and `Once` are mapped. arboard offers no way to stop serving after a deadline or to clear only while still owner. On Wayland, `clear()` (`wayland.rs:117-120`) unsets the selection on all seats even when another app now owns it. | Info (it blocks the timed-clear remediation) | Not called today |
| A3 | arboard `x11.rs:670-685` | The selection is written with one `ChangeProperty` and no INCR. Text above the server's maximum request size fails to paste. | Info | Only text far above 64 KiB, via the `too_large` fallback |
| W1 | wayland-client `conn.rs:47-52` | When `WAYLAND_SOCKET` is set, `connect_to_env` takes the fd number as an `OwnedFd` and calls `env::remove_var` in a multi-threaded process. That is unsound on glibc, where `getenv` races `unsetenv`, and can double-own an fd. Upstream knows (#950, open, 2026-08-09); the maintainer agrees it should be `unsafe`. wl-clipboard-rs calls it on every copy. | Low (needs `WAYLAND_SOCKET` in Earful's environment, which a normal launch does not set) | Only if the variable is set |
| W2 | wl-clipboard-rs | Copy thread robustness: denial of service and retention of the text in memory; details withheld until reported upstream | Low | Rarely (only the `too_large` fallback) |
| W3 | wl-clipboard-rs `common.rs:56`, `copy.rs:296` | `seats.get_mut(seat).unwrap()` panics if the compositor sends an event for an unknown seat. wayland-client routes events only to proxies that exist, so this is practically unreachable. If it happened, the panic would be caught: it surfaces in Earful's `rx.recv().unwrap()` inside `quiet::guarded`. | Info | No |
| X1 | x11rb, x11rb-protocol | `DISPLAY=host:N` makes arboard connect over **plain TCP**, as X11 is designed: the dictated text and the Xauthority cookie then cross the network in cleartext, against ADR 0013. For `:N` on Linux, x11rb, like libxcb, also tries the abstract socket first, and abstract sockets have no filesystem permissions; both are documented X11 behaviour, not x11rb bugs. | Low (unusual setups only) | Only with a remote, or unserved, `DISPLAY` |
| X2 | x11rb-protocol | Resource limits: memory exhaustion by a hostile X server (a trusted peer); details withheld until reported upstream | Info | Only with a hostile X server |
| X3 | arboard, x11rb, wl-clipboard-rs | No deadline on `Clipboard::new()`. Connection setup, atom interning and the Wayland roundtrips block without limit. A hung XWayland, or a TCP `DISPLAY` that drops packets, blocks Earful's blocking thread. It holds the `arboard` mutex, so every later delivery to the clipboard hangs in `delivering`. Earful bounds only its CLI tools (2 s). | Low (robustness) | Yes |
| E1 | Earful `session/mod.rs:860-870` | `result.copy` puts `kept.text` or `kept.raw` on the clipboard **without** `text::sanitize`, unlike the sink and the fallback (`sink/mod.rs:82`, `clipboard.rs:228`). A replacement rule or a transcript holding ESC or bidi controls reaches terminals by a later paste. | Low (the text comes from local rules or Whisper output) | Yes |
| E2 | Earful `sink/clipboard.rs:119-137` | The `xclip`/`xsel` fallback adds no reach: arboard's X11 backend is pure Rust and needs only the same `DISPLAY`. It does lose the history hint and keeps serving after Earful exits. `wl-copy` is called without `--sensitive` (C wl-clipboard ≥ 2.3.0 and wl-clipboard-rs ≥ 0.9.4 support it). These tools are found through `PATH`. | Low to medium (privacy) | When arboard fails |
| E3 | Earful `client.rs:229-237` | The service inherits the starter's environment, including `WAYLAND_SOCKET` and `DISPLAY`, which feed W1 and X1. | Info | |

Checking the existing records against the code: **[checked]**

- **arboard and wl-clipboard-rs audits.** Accurate. Neither mentions A1 or W2.
- **wayland-client audit.** It says WAYLAND_SOCKET is handled "as libwayland does". It omits that this path is unsound in a threaded process (#950).
- **wayland-sys audit.** Accurate.
- **wayland-backend exemption.** Accurate.
- **x11rb exemption.** Accurate. The 75 unsafe sites are in `xcb_ffi` plus `utils::CSlice`, all gated.
- **x11rb-protocol exemption.** Two corrections:
  - `resource_manager` is not compiled at all: the feature is off. It is not merely "unused".
  - About 31k of the 142k lines compile.

## 5. Risk assessment

| Crate | Likelihood | Impact | Rating |
| --- | --- | --- | --- |
| arboard | Low | X11 clipboard disabled by a local client (A1), then fallback without hint; no code execution path found | Low |
| wl-clipboard-rs | Low | stalled serving thread for large text (W2) | Low |
| wayland-client | Low | crash or fd confusion only if `WAYLAND_SOCKET` is set (W1) | Low |
| wayland-backend | Low | parser is bounds-checked; trusted peer | Low |
| wayland-sys | Very low | types only | Low |
| x11rb | Low | cleartext over a TCP `DISPLAY`, or abstract-socket squatting (X1); hang without timeout (X3) | Low |
| x11rb-protocol | Low | memory exhaustion by a hostile X server (X2); generated parsers not read line by line | Low |
| The text-out path as a whole (privacy) | **Medium** | dictated text, possibly holding secrets, readable by every same-user display client for minutes, or indefinitely through the CLI fallback | **Medium** |

**Reasoning.** [judgement]

- **Why the code risk is low.**
  - The attack surface is a local IPC peer that is already fully trusted.
  - On X11 there is one more peer: other local clients. They can read the clipboard by design anyway, so the worst they can do through a bug is the DoS in A1.
  - All the code in scope is memory-safe Rust on Earful's build:
    - no C, no dlopen;
    - 3 fd-lifetime unsafe sites, all correct;
    - one known-unsound env path (W1) behind a variable that a normal launch does not set.
  - Governance is good, with broad adoption: 37M to 123M downloads.
    - arboard and wayland-rs have organisation backing.
    - wl-clipboard-rs and x11rb are effectively single-maintainer, but long-standing.
- **What is weak.**
  - No project has a security policy, fuzzing or signed releases.
  - wayland-rs backports are untagged.
- **Why the privacy risk is medium.** The real exposure is the clipboard itself.
  - Any process of the user can watch it: an X11 or data-control watcher sees every dictation as it is copied.
  - The hint stops only honest history managers.
  - The CLI fallback drops even that, and serves past Earful's exit.
- **What lowers that exposure.** Earful already limits it:
  - direct insert into herdr never uses the clipboard;
  - the hint is set;
  - text is sanitised;
  - the clipboard is a fallback or an explicit choice.

## 6. Recommendation

**Accept with conditions**, at `safe-to-deploy` for all seven crates.

1. **Records** (ADR 0020):
   - arboard 3.7.0: keep the approved tier 3 audit.
   - wl-clipboard-rs, wayland-client and wayland-sys: approve the pending AI audits as tier 3 once a person has reviewed them. Add W1 to the wayland-client notes and W2 to the wl-clipboard-rs notes.
   - wayland-backend 0.3.17: replace the exemption with a tier 3 audit. The `rs` client path, the parser and every reachable unsafe site were read for this report. Or use tier 2 under the Smithay publishers team.
   - x11rb and x11rb-protocol 0.13.2: replace the exemptions with **tier 2** (publisher psychon, our own decision), at most 6 months.
     - Evidence: an owner since 2019, `forbid(unsafe_code)`, CI that checks the codegen, 410 reverse dependencies, Scorecard 5.3.
     - Tier 2 is allowed because the X server is local. Condition E3/X1 below keeps it local.
     - The generated parsers were sampled, not read.
2. **Earful changes before the first non-pre-release**, all small:
   - drop the `xclip`/`xsel` fallback;
   - add `--sensitive` to `wl-copy`;
   - refuse a non-local `DISPLAY`;
   - remove `WAYLAND_SOCKET` from the service's environment;
   - sanitise in `result.copy`.
3. **A timed clear of clipboard text** (R1) before Earful promises anything about how long clipboard text is retained. Until then, the design doc should state the retention: until replaced or idle exit; indefinitely through the CLI tools.

No replacement is recommended:

- **arboard** is the best-backed option.
- **Alternatives considered.**
  - `copypasta`/`x11-clipboard`: smaller teams, and the same model.
  - `smithay-clipboard`: needs a focused surface, so it does not fit a daemon.
  - Calling wl-clipboard-rs and x11rb directly: it gives control over serving and expiry, at the cost of about 300 lines of Earful clipboard code.
- **Typing the text through a virtual keyboard** (XTEST, virtual-keyboard-v1, uinput) would avoid the clipboard, but ADR 0012 rules it out: it types into whatever has focus.

## 7. Remediation

| # | Action | Effort | Reduces | Priority |
| --- | --- | --- | --- | --- |
| R1 | **Timed clear.** Clear Earful's clipboard text after N s (setting, e.g. 60 s), only if Earful still owns it. On X11, setting the kept `arboard::Clipboard` to `None` already does this: Drop clears only while owner, when the hint is set (`x11.rs:745-768`). On Wayland, it needs upstream U2 or Earful's own serve loop. CLI tools: `wl-copy --paste-once` or `xclip -loops 1` are not equivalent; better to remove them (R2). | M | Retention window of dictated text | High |
| R2 | Remove the `xclip`/`xsel` fallback. Keep `wl-copy` only for Wayland without data-control and without XWayland. | S | Text stored by history managers; text served after Earful exits | High |
| R3 | `wl-copy --sensitive`, retrying without the flag if `wl-copy` rejects it (older than 2.3.0) | S | History-manager capture on the `wl-copy` path | High |
| R4 | Accept only a local `DISPLAY` (`:N`, `unix:`, an absolute socket path) for the clipboard; otherwise `clipboard_unavailable`. Optionally prefer the filesystem socket over the abstract one, which needs an upstream option (U4). | S | Cleartext text over TCP (X1); ADR 0013 | High |
| R5 | `Command::env_remove("WAYLAND_SOCKET")` in `spawn_service` (`client.rs:231`). The service is a daemon and never gets a socket passed this way. | S | W1 (unsound `remove_var`, fd confusion) | Medium |
| R6 | `text::sanitize` in `result.copy` (`session/mod.rs:866`) | S | E1 (escape sequences pasted later into terminals) | Medium |
| R7 | Run `arboard` calls on a worker with a deadline (2 s, like the CLI tools). On timeout, drop the instance and report `clipboard_unavailable`. | S–M | X3 (hangs in `delivering`) | Medium |
| R8 | Records: tier 2 for x11rb and x11rb-protocol; tier 3 (or tier 2) for wayland-backend; add W1 to the notes, and W2 and A1 once reported upstream; correct the x11rb-protocol note (`resource_manager` not compiled; ~31k lines compiled) | S | Exemptions without end or approver (ADR 0020) | Medium |
| R9 | Re-audit triggers in the notes:<br>- any of `wl-clipboard-rs/native_lib`, `dlopen`, `x11rb/allow-unsafe-code`, `dl-libxcb` or arboard `image-data` turned on;<br>- a change of the arboard publisher account;<br>- wayland-rs backport releases: diff against the previous audited version;<br>- upstream #950 resolved;<br>- any RustSec entry | S | Silent growth of the attack surface | Medium |
| R10 | Pin exactly in Cargo.toml (`arboard = "=3.7.0"`, as cpal is pinned) so that a lock refresh cannot float it. Features are already minimal; nothing more to turn off. | S | Unreviewed minor updates | Low |
| R11 | Say plainly in the design and spec that the `clipboard` sink and fallback make text readable by every app of the session, and that the herdr and `return` sinks avoid that | S | Surprise; informed choice for secrets | Low |
| R12 | Process isolation (a clipboard helper process with no network, under Landlock and seccomp) | L | Little: the inputs come from trusted peers | Low (not recommended now) |

Upstream contributions. These are drafts only; nothing has been filed.

| # | Where | Issue or PR to open | Fixes | Effort |
| --- | --- | --- | --- | --- |
| U1 | 1Password/arboard | Report A1 with a fix, privately (1Password runs a bug bounty; the repo names no contact). | A1 | S |
| U2 | 1Password/arboard (needs U3 for Wayland) | "Expiring sets: honour `wait_until` on Wayland, and add `clear_if_owner` or `SetExtLinux::expire_after(Duration)`." Also support issue #195 (promote `exclude_from_history`). | A2; enables R1 | M |
| U3 | YaLTeR/wl-clipboard-rs | (a) An option to stop serving at a deadline in background mode, e.g. `Options::serve_until(Instant)`, or a handle that cancels the sources. (b) Report W2 with a fix (no security contact is published, so the owner decides how). | W2; enables R1 on Wayland | M |
| U4 | Smithay/wayland-rs #950 (comment) | Support marking `connect_to_env` unsafe, and add a safe `Connection::connect_to_display(name)` that ignores `WAYLAND_SOCKET`. Then ask wl-clipboard-rs to use it, or to expose a socket-name option to arboard. | W1 | S (comment), M (PR) |
| U5 | psychon/x11rb | (a) Report X2 with a fix. (b) Revive #184 with cargo-fuzz targets for the `x11rb-protocol` reply and event parsers. | X2; adds missing fuzzing | M |
| U6 | 1Password/arboard, YaLTeR/wl-clipboard-rs, psychon/x11rb | Ask for a `SECURITY.md` or GitHub private vulnerability reporting (1Password could point to its bug bounty). | Missing security contact | S |

## 8. Sources

Repos and policy:
- Earful: https://github.com/dafrick/herdr-voice (`modules/earful/crates/earful/src/sink/`, `session/mod.rs`, `client.rs`, `config.rs`, `supply-chain/{audits,config}.toml`, `docs/adrs/0005,0012,0013,0020`, `openspec/changes/add-voice-dictation/design.md` §7)

Crate sources and their upstream repos:
- crates.io downloads: `https://crates.io/api/v1/crates/<name>/<version>/download`, plus `/owners`, `/reverse_dependencies` and version metadata
- arboard: https://github.com/1Password/arboard (commit 5f5c8637; issues #114, #195, #226, #260)
- wl-clipboard-rs: https://github.com/YaLTeR/wl-clipboard-rs (commit 16b63adc; CHANGELOG v0.9.3–0.9.5)
- wayland-rs: https://github.com/Smithay/wayland-rs (commits 72f7fe0d, 05196740, a3d7927d; RELEASING.md; issues #950, #865, #949)
- wayland-rs #950: https://github.com/Smithay/wayland-rs/issues/950
- x11rb: https://github.com/psychon/x11rb (commit 1b73245a; `.github/workflows/CI.yml`; `doc/making_a_release.md`; issue #184)

Security data:
- OpenSSF Scorecard API: https://api.securityscorecards.dev/projects/github.com/{YaLTeR/wl-clipboard-rs,Smithay/wayland-rs,psychon/x11rb} (2026-11-30 runs; no entry for 1Password/arboard)
- RustSec advisory-db: https://github.com/rustsec/advisory-db (no entries under `crates/` for any of the seven)

Clipboard managers and tools:
- C wl-clipboard `--sensitive` and `CLIPBOARD_STATE`: https://github.com/bugaevc/wl-clipboard (`src/wl-copy.c`, `src/wl-paste.c`; release v2.3.0, 2026-03-22)
- cliphist sensitive handling: https://github.com/sentriz/cliphist (`cliphist.go:83`)
- xclip `-sensitive`: https://github.com/astrand/xclip (`xclip.c:258`)

Protocols:
- wlr-data-control: https://gitlab.freedesktop.org/wlroots/wlr-protocols/-/blob/master/unstable/wlr-data-control-unstable-v1.xml
- ext-data-control: https://wayland.app/protocols/ext-data-control-v1
- ICCCM selections: https://tronche.com/gui/x/icccm/sec-2.html
- freedesktop clipboards spec: https://specifications.freedesktop.org/clipboards-spec/clipboards-0.1.txt

## Decision

- **Status:** Pending: the owner's review.
- **By:** —
- **Date:** —
- **Conditions:** —
- **Comments:** —

### Records decided on their own

The owner decided these records on their own; the report above stays pending:

- `audits.arboard` 3.7.0: **approved** by @dafrick on 2026-12-19.
  - **Condition:** re-audit before Earful ships on Windows or macOS. The Windows and macOS backends were only
    scanned, because they are not built for Linux.
  - **Comment:** "We should mark it away so that once we support Windows and Mac OS, we will reassess this."
- `audits.wl-clipboard-rs` 0.9.5, `audits.wayland-client` 0.31.15 and `audits.wayland-sys` 0.31.11: **approved** by
  @dafrick on 2026-12-19.

## Audit notes

The notes of the approved audits, as the agent wrote them; `audits.toml` keeps only a summary of each.

- **arboard 3.7.0** (`safe-to-deploy`): Linux paths reviewed in full: platform/linux/{mod,wayland,x11}.rs, lib.rs,
  common.rs. No unsafe on Linux; reads only WAYLAND_DISPLAY; connects to the X server through x11rb's
  RustConnection or to Wayland through wl-clipboard-rs; text is served from memory (any X client may read the
  selection, as X11 is designed); adds the x-kde-passwordManagerHint exclusion when asked; atom names are cached
  with Box::leak (small, bounded). The Windows and macOS backends (67 unsafe, mostly the image-data feature, off
  here) were only scanned; they are cfg-gated and never compiled on Linux.
- **wl-clipboard-rs 0.9.5** (`safe-to-deploy`): No unsafe. Connects to the Unix socket named by WAYLAND_DISPLAY /
  XDG_RUNTIME_DIR. Copy keeps the data in memory (Source::Bytes) and writes it to the pipe fd the compositor provides;
  no temp files (the temp-file error variants are unused) and no process spawning. tree_magic_mini is called only for
  MimeType::Autodetect; arboard passes MimeType::Text. A background serving thread is used outside foreground mode. An
  unwrap on an unknown seat lets a misbehaving compositor cause a panic (denial of service only).
- **wayland-client 0.31.15** (`safe-to-deploy`): 2k lines, 1 unsafe: connect_to_env takes the fd from WAYLAND_SOCKET
  (OwnedFd::from_raw_fd, sets CLOEXEC, then env::remove_var) or connects to WAYLAND_DISPLAY under an absolute
  XDG_RUNTIME_DIR, as libwayland does. event_queue and globals are safe code. build.rs only emits check-cfg.
- **wayland-sys 0.31.11** (`safe-to-deploy`): Built without features here, so only common.rs compiles: repr(C) types
  plus unsafe impl Send/Sync on wl_interface for static tables. The client, server, cursor and egl modules are dlib
  FFI declarations; the server container_of listener helpers were reviewed. build.rs only runs a pkg-config probe for
  enabled features (none here). No network or file access.
