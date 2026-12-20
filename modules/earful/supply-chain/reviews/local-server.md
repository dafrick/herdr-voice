# Review: local server (tungstenite, tokio-tungstenite, serde_json, tokio, signal-hook-registry)

- **Covers:** tungstenite 0.30.0, tokio-tungstenite 0.30.0, serde_json 1.0.157, tokio 1.54.2, signal-hook-registry 1.4.9; data-encoding 2.11.1 (a full audit, pending).
- **Records:** `audits.toml`: `tungstenite` and `tokio-tungstenite` (approved), `trusted.serde_json` and `trusted.tokio` (tier 1), `audits.data-encoding` 2.11.1 (pending, replacing the tier 2 `trusted` entry). `signal-hook-registry` 1.4.1 -> 1.4.9 (approved).
- **Report:** an AI agent's deep audit, dated 2026-12-19. It is not a person's attestation; the decision at the end says what the owner decided.
- **Re-review by:** 2027-06-19 (governance included, even if no version changes), and on any trigger in the [procedure](../README.md#when-to-come-back).

Audit date: 2026-12-19. Snapshot figures (downloads, Scorecards, commit counts) are as of that date.
Scope: tungstenite 0.30.0, tokio-tungstenite 0.30.0, serde_json 1.0.157, tokio 1.54.2 (Earful's features),
signal-hook-registry 1.4.9. Also touched, because they sit on the same handshake path: data-encoding 2.11.1 and
httparse 1.10.1. Earful source read at `dafrick/herdr-voice` main, shallow clone of 2026-12-19.

Labels: **[fact]** = checked in code or public data during this audit; **[judgement]** = my assessment.

## 1. Summary

The five crates are a low risk for Earful. Only local processes can reach the server. Each layer has limits, and
Earful sets them tighter than the defaults: 1 MiB per frame and per message, no compression, 64 KiB for the
handshake, a JSON nesting depth of 128, a 2 s deadline for `hello`, 16 pending and 64 authenticated connections, a
10 s write timeout, and a 2 MiB cap on the write buffer. I found no memory-safety problem that Earful can reach.

The real weaknesses are in Earful's own layer, before the token is checked:
- any local user, or a sandboxed app that has network access, can fill the 16 pending slots and so lock new clients out;
- every `hello` is parsed into a `serde_json::Value` before the token is checked, which multiplies memory use.

**Rating: Low** (likelihood low, impact local DoS). **Recommendation: accept with conditions** (section 6):
`safe-to-deploy` for all five.

## 2. How Earful uses it

**[fact]** From `modules/earful/crates/earful/Cargo.toml` and `Cargo.lock`:

| Crate | Version | Features Earful builds | Role |
|---|---|---|---|
| tungstenite | 0.30.0 | `handshake` only (via tokio-tungstenite). No TLS, no `url`. | WebSocket framing and server handshake |
| tokio-tungstenite | 0.30.0 | `default-features = false, features = ["handshake"]` | async adapter: `accept_hdr_async_with_config`, `client_async_with_config` (CLI) |
| serde_json | 1.0.157 | `std`, plus `float_roundtrip` and `preserve_order` (pulled in by toon-format 0.7.0). **Not** `raw_value`, `unbounded_depth` or `arbitrary_precision`. | JSON-RPC parsing, `connection.json`, events |
| tokio | 1.54.2 | `rt, rt-multi-thread, net, time, macros, sync, signal, io-util` | runtime, TCP listener, timers, channels, SIGTERM/SIGINT/SIGHUP |
| signal-hook-registry | 1.4.9 | (via tokio `signal`) | process-wide signal handler registry |

**Who can reach the server [fact]** (`server.rs`, `runtime.rs`, `config.rs`, ADR 0009):

- **Bind.** The server listens on `127.0.0.1:0`, a port the OS picks at each start (`Server::bind`, server.rs:316).
  It does not listen on IPv6 or any other address.
- **Token.**
  - 32 bytes from `getrandom::fill`, hex-encoded (server.rs:222), new at each start.
  - Stored in `$XDG_RUNTIME_DIR/earful/connection.json`. `ensure_dir` creates the folder with mode 0700, and refuses
    a folder that is a symlink, belongs to another user or has another mode (runtime.rs:65-94).
  - The file is written 0600 through `create_new` and a rename (runtime.rs:172-189). `XDG_RUNTIME_DIR` itself is
    0700 under systemd-logind.
  - Compared with a length check, then `subtle::ConstantTimeEq` (server.rs:229). The length is public anyway: 64 hex
    characters.
  - The token is never logged: `serve.rs` prints only the URL and pid. The mod gets it from `earful service connect
    --json` on stdout (`modules/herdr-voice/mod/lib/earful.js:242`), never from argv.
- **Hello timing.** One 2 s `timeout` covers the TCP accept, the WebSocket handshake and the first message
  (`HELLO_TIMEOUT`, server.rs:61 and :534). The first message must be a `hello` with the right token, or the server
  closes with 1008 and no reply. So a wrong token gets no answer and leaks nothing, and no oracle exists. A valid
  token with a protocol mismatch gets a reply.
- **Pending connections.** At most 16 connections that have not sent `hello` yet (a semaphore taken before the
  task is spawned, server.rs:451). When all 16 are taken, a new connection is accepted and dropped at once. At most
  64 connections past `hello`.
- **Host and Origin** (`check_headers`, server.rs:280):
  - `Host` must be exactly `127.0.0.1:<port>`, and only one `Host` header is allowed.
  - An `Origin` is optional, but if present there must be exactly one, and it must match `clients.allowed_origins`
    ignoring ASCII case. The list is empty by default and holds at most 32 entries, each `http(s)://host[:port]`;
    `null` and other schemes cannot be configured (config.rs:151-200).
  - A request with no Origin passes. Only non-browser clients omit it.

**What reaches the crates.** Every byte comes from a process on the same machine, before or after authentication:
- tungstenite parses the HTTP upgrade request and every frame;
- serde_json parses every text message (`jsonrpc::parse_request`: `from_str::<Value>`, then `from_value` into typed
  params);
- tokio handles sockets, timers and signals. A signal can come only from the same user or root.

No input reaches these crates from the network, from model files or from the microphone.

**Earful's limits on the server (as set) [fact]**, from `ws_config()` at server.rs:494:

| Layer | Limit | Value |
|---|---|---|
| tungstenite | `max_frame_size` | 1 MiB (default 16 MiB) |
| tungstenite | `max_message_size` (fragments summed) | 1 MiB (default 64 MiB) |
| tungstenite | `max_write_buffer_size` | 2 MiB (default unbounded) |
| tungstenite | `read_buffer_size` | 128 KiB default, allocated eagerly per connection |
| tungstenite | handshake request | 64 KiB / 512 reads, 124 headers (crate constants) |
| tungstenite | compression | none: 0.30 has no permessage-deflate. Frames with RSV bits set are rejected. |
| tungstenite | unmasked client frames | rejected (`accept_unmasked_frames: false`) |
| serde_json | nesting depth | 128 (`remaining_depth`, de.rs:63; `unbounded_depth` off) |
| Earful | hello deadline | 2 s |
| Earful | pending / authenticated connections | 16 / 64 |
| Earful | per-message send | 10 s (`WRITE_TIMEOUT`), then the connection is dropped |
| Earful | requests | one at a time per connection (the loop awaits `dispatch`). No rate limit. |
| Earful | binary frames | connection closed with 1003 |
| Earful | config values | `vocabulary` 100 × 80 chars, `rules` 100, origins 32 × 200, `limit_s` 1..1800 |
| Earful | `Target` | regex and length checked |
| Earful | `ClientInfo.name` / `.version` | **no limit, no validation** (see finding E3) |

## 3. Governance

| Signal (2026-12-19) | tungstenite | tokio-tungstenite | serde_json | tokio | signal-hook-registry |
|---|---|---|---|---|---|
| crates.io owners | agalakhov, daniel-abramov | agalakhov, daniel-abramov | dtolnay, team `github:serde-rs:publish` | carllerche, Darksonn, team `github:tokio-rs:core` | vorner, team `github:rust-bus:maintainers` |
| Commits in last 12 months (author:count) | daniel-abramov 12, rubas 7, alexheretic 4, 9 others 1 each | daniel-abramov 4, 4 others | dtolnay 55, about 12 others 1-2 | Darksonn 28 plus more than 50 contributors (first 100 commits only) | vorner 29, 4 others |
| Organisation | Snapview (small company, GitHub org) | Snapview | serde-rs org, in practice one maintainer | Tokio org, many maintainers, sponsors | personal repo; rust-bus as backup owner |
| Publisher of this version | daniel-abramov, 2026-07-11 | daniel-abramov, 2026-07-11 | dtolnay, 2026-12-07 | Darksonn, 2026-12-11 | vorner, 2026-12-05 |
| Trusted publishing | no | no | no (a publish team exists, but dtolnay published by hand) | no | no |
| Security policy | none (no SECURITY.md, no private reporting) | none | none | SECURITY.md (security@tokio.rs), used in practice | none |
| RustSec advisories | 1: RUSTSEC-2023-0065 / CVE-2023-43669 (handshake header DoS) | 0 | 3, all dated 2026-12-06 | 7 (2021-0072, 2021-0124, 2023-0001, 2023-0005, 2025-0023, 2026-0384, 2026-0386) | 0 |
| Fix times | #376: opened 2023-09-18, fixed in 0.20.1 on 2023-09-23 (reported in public) | n/a | #1382/#1383 fixed the same day; #1364 (UB in safe code) took 38 days, 2026-10-29 to 2026-12-06 | #8692 (Interval UAF) fixed the same day; 1.54.0 yanked | n/a |
| OpenSSF Scorecard | 5.6 (2026-11-23); Maintained 10, Fuzzing 10, Security-Policy 0 | 3.2 (2026-11-23); Maintained 0, Fuzzing 0 | 6.5 (2026-11-23); Fuzzing 10, Code-Review 3 | 6.9 (2026-12-14); Code-Review 10, Security-Policy 10 | 3.9 (2026-12-14); Code-Review 1 |
| OSS-Fuzz | yes (`projects/tungstenite-rs`), plus in-repo targets `parse_frame_header`, `read_message_server`, `read_message_client` | no | yes (`projects/serde_json`) | yes (`projects/tokio`) | no |
| Downloads (all / 90 days) | 475M / 164M | 426M / 148M | 1.87B / 553M | 1.37B / 390M | 1.04B / 300M |
| Reverse dependencies | 892 | 4,424 | 138,154 | 91,462 | 42 (mostly through tokio) |
| Imported cargo-vet cover | none | none | Bytecode Alliance trusts dtolnay; Google audits up to 1.0.116 (`safe-to-run`) | Mozilla and Bytecode Alliance trust Darksonn | Bytecode Alliance audit 1.4.1 (`safe-to-deploy`); Mozilla 1.4.8 (`safe-to-run`) |
| Tier in Earful today | tier 3, AI audit **pending human review** | tier 3, AI audit **pending human review** | `trusted` entry (tier 1 in substance), notes missing | `trusted` entry (tier 1 in substance), notes missing | **exemption** with no approver and no end |

**Notes.**

- **tungstenite and tokio-tungstenite** [fact]:
  - About two active maintainers. daniel-abramov does nearly all releases, so the bus factor is about 1.5.
  - No security contact. The one CVE was reported as a public issue, but it was fixed in 5 days.
  - Releases come about every 3 to 6 months.

  [judgement] Widely used: tokio-tungstenite is the base of axum's WebSocket support and many others. Because it is
  so widely used and its scope is small, the weak policy signals are acceptable. Open issue #581 (idle connections
  keep their buffer capacity) and #557 (handshake panic on a custom stream that reports zero-byte writes) do not
  reach Earful: a `TcpStream` does not report zero-byte writes. The low tokio-tungstenite Scorecard (Maintained 0)
  is a quirk of a small repo, which sees about 5 commits a year; its code is a thin adapter.
- **serde_json** [fact]:
  - Effectively maintained by one person (dtolnay), who is among the most trusted publishers in the ecosystem and
    trusted by the imported sets.
  - The 2026-12 burst of three advisories does not touch Earful's build:
    - RUSTSEC-2026-0649 and -0650 need the `raw_value` feature (`mod raw` is `#[cfg(feature = "raw_value")]`,
      lib.rs:447), which Earful does not enable.
    - RUSTSEC-2026-0659 needs a map with `bool` keys deserialized straight from text, which Earful does not do.
  - 1.0.157 is patched for all three anyway.
- **tokio** [fact]: the strongest governance in this group: an org, a security policy that works, Loom and Miri
  in CI, OSS-Fuzz, and fast fixes. RUSTSEC-2026-0384 (UAF in `tokio::time::Interval`, 1.54.0 only) **would have
  reached Earful**, which uses `tokio::time::interval` in `session/run.rs:290` on the multi-thread runtime. The
  locked 1.54.2 is patched, and the `Cargo.toml` floor `"1.54.2"` keeps it so. RUSTSEC-2026-0386 (`AsyncFd`) and
  2025-0023 (broadcast with `!Sync` T) do not apply: Earful has no `AsyncFd`, and its broadcast types are `Sync`.
- **signal-hook-registry** [fact]: one maintainer (vorner, the author for 8+ years), with rust-bus as backup owner.
  Small and stable. The diff from 1.4.8 to 1.4.9 is trivial: QNX cfg, `#[allow(deprecated)]`, test changes and an
  `include` list. The diff from the Bytecode Alliance's audited 1.4.1 is about 280 lines (section 4).

## 4. Code review

**Scope and depth.** What I read in full, sampled or did not read:

| Code | Depth |
|---|---|
| Earful `server.rs` (lines 1-1090, the code above the tests), `jsonrpc.rs`, `runtime.rs`, `paths.rs`, `client.rs` (connect path), `serve.rs` (signals and runtime); the parts of `config.rs`, `session/mod.rs`, `session/run.rs`, `cli.rs` and `earful.js` that the server touches | read in full |
| tungstenite 0.30.0 | frame codec (`protocol/frame/mod.rs` read path), `protocol/mod.rs` (message assembly, control frames, pong queue), `message.rs` (`extend`, UTF-8 assembly), `mask.rs`, `utf8.rs`, server handshake (`handshake/server.rs`, `machine.rs`, `headers.rs`) read. Client handshake and TLS paths not read: off, or used only by the CLI against its own server. I checked the existing pending AI audit (5,519 lines) against these files rather than redoing it: every claim I checked holds (5 unsafe sites, the length check before narrowing, RSV and reserved-opcode rejection, 64 KiB / 512 reads, 124 headers). |
| tokio-tungstenite 0.30.0 | `grep` for unsafe (0), the API surface Earful uses; the existing audit says the rest is a 1,267-line adapter |
| serde_json 1.0.157 | features and `map.rs` hasher selection; depth limit; every one of its 16 `unsafe` lines located, and those in `read.rs` (SWAR escape scan, `from_utf8_unchecked` on `&str` input, UTF-8 encode into reserved scratch) read; `build.rs` (writes `private.rs` and sets a cfg, no network or process). The number parser and `ser.rs` were sampled, not read. |
| tokio 1.54.2 | **not audited** (108,793 lines, 1,102 `unsafe` lines: runtime 424, sync 234, net 129, util 114). I read CHANGELOG 1.54.0 to 1.54.2 and the advisories. Tokio rests on tier 1 evidence; this audit does not add to it. |
| signal-hook-registry 1.4.9 | `lib.rs` handler and registration and `half_lock.rs` read; diffs 1.4.1→1.4.9 and 1.4.8→1.4.9 read; `vec_map.rs` checked (no unsafe). No `build.rs` (`build = false`). |
| data-encoding 2.11.1 | only the decode path tungstenite calls and its `unsafe` (6 sites) |

I built nothing and ran nothing.

### Findings in the crates

| # | Finding | Where | Severity | Reached by Earful? |
|---|---|---|---|---|
| T1 | When a frame header arrives, the codec reserves the full declared length (up to `max_frame_size`) before any payload, so a peer that sends only a header costs 1 MiB per connection. Bounded by Earful's 1 MiB limit and its 16 + 64 slots. | tungstenite `protocol/frame/mod.rs:181-191` | Info | Yes, bounded: at most 80 MiB in theory. Pre-hello: 16 MiB for at most 2 s. |
| T2 | Fragmentation: continuation frames are summed against `max_message_size` with overflow-safe arithmetic, and control frames may interleave. A 1 MiB message split into 1-byte frames costs about 7 MiB of wire traffic and a little CPU, nothing more. | `message.rs:114-126`, `protocol/mod.rs:681-708` | Info | Yes, harmless |
| T3 | Ping flood: only one pending pong is kept (`additional_send` is replaced), so pings cannot grow memory. Each ping costs one pong write. | `protocol/mod.rs:772-779` | Info | Yes, harmless |
| T4 | No permessage-deflate in 0.30 at all, so no decompression bombs. RSV1 frames are rejected with `NonZeroReservedBits`. | `protocol/mod.rs:643` | Info, positive | n/a |
| T5 | `Sec-WebSocket-Key` is length-checked (24) and then base64-decoded with data-encoding. The decoder's `chunk_unchecked` uses `debug_assert` only, but its callers derive the bounds from the input length. The input is a fixed 24 bytes. | tungstenite `handshake/server.rs:89-99`; data-encoding `lib.rs:244-254` | Info | Yes, fixed-size input |
| T6 | The exemption note for data-encoding says tungstenite uses it only to *encode*. It also *decodes* the client's key (T5). Inaccurate note, not a risk. | `supply-chain/config.toml:75` | Low (bookkeeping) | n/a |
| T7 | Open upstream #557: the handshake can panic when the stream reports zero-byte writes. | tungstenite issue tracker | Low | No: `TcpStream` does not report zero-byte writes |
| T8 | tokio-tungstenite has `get_config` but no `set_config`, so Earful cannot tighten the frame limit for the pre-hello phase and loosen it after `hello` (tungstenite itself has `set_config`, `protocol/mod.rs:418`). | tokio-tungstenite `lib.rs:284` | Info (missing feature) | Motivates E2's upstream PR |
| J1 | serde_json depth limit 128 applies to `from_str::<Value>`. With `preserve_order` and `std`, maps use `IndexMap` with std's SipHash `RandomState`, so hash flooding is not a concern (`map.rs:43`). Without `arbitrary_precision`, numbers become u64, i64 or f64, and an out-of-range float is an error, not infinity. | serde_json `de.rs:63`, `map.rs:36-46` | Info, positive | Yes |
| J2 | Memory amplification: a `Value` with `preserve_order` is several tens of bytes (the `IndexMap` variant dominates), and `[[],[],…]` costs about 3 input bytes per `Value`. [judgement, not measured] A 1 MiB message can briefly take somewhere between about 25 and 60 MiB. | serde_json `value/mod.rs` | Low on its own | Yes, **before auth**: see E2 |
| S1 | The signal handler is async-signal-safe in design. It reads from a `HalfLock` (atomic generation and pointer, no allocation, no mutex), saves and restores errno, and aborts rather than panics on a NULL `siginfo`. Writers spin until readers leave. 1.4.9 replaced `HashMap`/`BTreeMap` with a `VecMap` and `static mut` with an `AtomicPtr`, which is better. | `lib.rs:390-428`, `half_lock.rs` | Info, positive | Yes (SIGTERM, SIGINT, SIGHUP) |
| K1 | Tokio's 1.54.0 `Interval` UAF would have reached Earful (`session/run.rs:290`). It is fixed in the locked 1.54.2. | RUSTSEC-2026-0384 | Info (patched) | Would have been reached |

### Findings in Earful's own layer (how it uses the crates)

| # | Finding | Where | Severity | Who can trigger |
|---|---|---|---|---|
| **E1** | **Pre-hello slot exhaustion.** Anyone who can open a loopback TCP connection can hold all 16 pending slots: open 16 connections, send nothing, and reopen every 2 s. Connections beyond 16 are accepted and dropped at once, so a legitimate client's handshake fails. The CLI reports "the service did not answer" or times out after `START_TIMEOUT` (10 s). Connections already authenticated, including the mod's long-lived one, are not affected. A running dictation goes on, but a CLI command or hotkey that opens a new connection to `finish` or `cancel` it fails, and the recording runs to `limit_s` (default 300 s, `session/run.rs:326`). It then **finishes and delivers**, so speech after the person meant to stop is transcribed and pasted. The cost to the attacker is trivial: 16 sockets. | server.rs:66-68, 448-455, 534 | **Medium** on machines shared by several users or running sandboxed apps with network access (Flatpak apps share the host's network namespace but not `$XDG_RUNTIME_DIR/earful`). Low on a single-user desktop, where a same-user attacker can do worse anyway. | any local user or process, no token |
| **E2** | **Pre-auth parse of up to 1 MiB into `Value`.** `hello()` calls `jsonrpc::parse_request`, i.e. `serde_json::from_str::<Value>` on the whole first message, *before* the token is compared. Combined with J2, each pending connection can make the service briefly allocate tens of MiB, and parses run in parallel on every tokio worker thread. Repeating this loop puts memory pressure on a process that may also hold a Whisper model of up to about 1.5 GB. [judgement] If the OOM killer fires, the largest process, Earful, is the likely victim, and an active dictation is lost. Parsing on async worker threads (a few ms per MiB) also delays other connections a little. | server.rs:574-585, 626-635; jsonrpc.rs:139-145 | **Low-Medium** | any local user or process, no token |
| E3 | **`ClientInfo.name` and `.version` are not validated.** The name (up to about 1 MiB, any characters) becomes `Session.owner`. That field goes into every `event.state` and every `busy` error to all clients, and the CLI prints it raw in text mode (`cli.rs:393-398`). So a client with the token can inject terminal escape sequences into another person's CLI output, or push state events past the 1 MiB limit of other clients, which disconnects them. ADR 0005 requires a size limit and validation for every WebSocket input. | server.rs:642; types.rs:18-23; cli.rs:393 | Low (needs the token) | token holders |
| E4 | **A stale `connection.json` can be impersonated.** If the service dies without cleanup (SIGKILL, OOM), the file stays. Another local user can bind the freed port. The CLI and the mod then connect and send `hello` to the impostor (the old token is worthless), and accept whatever the impostor answers: fake state, or fake text in `earful last` and the `return` sink, which the CLI prints raw. `connect_or_start` also never starts a real service while the impostor answers. The service authenticates the client, but nothing authenticates the service. | client.rs:79-118, 216-226 | Low (needs a crash and a hostile local user) | another local user |
| E5 | No request rate limit. A token holder can loop `result.copy` (spawns a clipboard helper each time), `config.set` (a disk write each time, under the hub's state lock), or `dictation.status` (rescans the models folder each time). Requests are sequential per connection, at most 64 connections. | server.rs:854-948 | Low (by design: ADR 0009 trusts every token holder like the user) | token holders |
| E6 | By design, any token holder can `dictation.cancel` or `finish` another client's session (session ids are in `event.state`) and `service.stop --now`. Noted for completeness: it matches ADR 0009's model. | session/mod.rs:634-646 | Info | token holders |
| E7 | The protocol parser is not fuzzed, although ADR 0005 says it SHOULD be. No fuzz targets exist in the repo. | — | Low (process) | — |
| E8 | The loopback checks hold against browsers [fact, from code; browser behaviour from the specs, not tested here]: | server.rs:280-311; tests/service.rs:208-260 | Info, positive | — |

E8 in detail:
- **Cross-site WebSocket hijacking** is stopped twice: browsers always send `Origin` on WebSocket handshakes, the
  allow-list is empty by default, and the page still needs the token.
- **DNS rebinding** fails on the exact `Host` check (`attacker.example:port` ≠ `127.0.0.1:port`), and again on
  Origin and the token.
- **What a page can still do.** It can find the port by timing (low value) and open handshakes that are refused in
  milliseconds. Browsers allow only one pending WebSocket handshake per host and port (RFC 6455 §4.1), so a page
  cannot hold the pending slots for E1.
- **Residual risk.** If the person allows an `http://` origin, anyone who can serve or inject a page on that origin
  passes the Origin check, but still needs the token.

## 5. Risk assessment

| Crate | Likelihood | Impact | Overall |
|---|---|---|---|
| tungstenite 0.30.0 | Low: small, fuzzed parser; Earful's limits tighter than defaults; only local input | crash or connection DoS; no realistic code execution (5 small, sound unsafe sites) | **Low** |
| tokio-tungstenite 0.30.0 | Low: no unsafe, thin adapter | same as tungstenite | **Low** |
| serde_json 1.0.157 | Low: depth limit, no risky features on, heavily fuzzed and used | memory spikes (E2 is Earful's use, not a serde_json bug) | **Low** |
| tokio 1.54.2 | Low: but a recent UAF (RUSTSEC-2026-0384) shows that large unsafe code still breaks, and it would have reached Earful | crash or memory corruption in the service | **Low** (dominant governance mitigates) |
| signal-hook-registry 1.4.9 | Low: only same-user or root can signal | the service stops (same as `service.stop`) | **Low** |
| Earful's server layer (E1-E4) | Low-Medium: needs a hostile process on the machine; trivial to do | local DoS of new connections; a dictation runs to its limit and delivers unintended speech; possible OOM kill; fake output after a crash | **Medium-Low** |

**Overall: Low.** [judgement] The decisive fact is reach: only processes on the same machine can talk to the
server. Remote web pages are stopped by the Host and Origin checks and the 256-bit token, and other users by 0700
and 0600 permissions. Every crate in the path is either among the most used and best fuzzed in Rust (tokio,
serde_json, tungstenite on OSS-Fuzz) or a thin adapter. Earful configures all of them tighter than their defaults:
no compression, 1 MiB frames and messages, a bounded write buffer, a 2 s hello. I found no path from local input
to memory corruption. What remains is availability, and it is mostly Earful's design: a pending-slot pool that any
local user can fill (E1), and an untyped parse of up to 1 MiB before the token check (E2). Both are cheap to fix
and matter only on shared or sandbox-heavy machines. The weaker governance signals (no security policy at Snapview
or serde-rs, single-person maintenance of serde_json and signal-hook-registry) are offset by adoption and a good
fix record. They are reasons to keep monitoring, not to replace these crates.

## 6. Recommendation

**Accept with conditions**, at `safe-to-deploy` for all five crates (and for data-encoding 2.11.1).

Conditions:
1. **tungstenite and tokio-tungstenite.** A person reviews and approves the pending AI audits (`audits.toml:250`,
   `:268`). This report checks their claims; per ADR 0020, critical crates need a person's review before a release
   that is not a pre-release.
2. **signal-hook-registry.** Replace the exemption: it has no approver and no end, which ADR 0020 requires. Use a
   tier 3 delta audit `1.4.1 -> 1.4.9` on top of the Bytecode Alliance's `safe-to-deploy` audit of 1.4.1. The diff
   is about 280 lines and is summarised in section 4 (S1). The same applies to the data-encoding exemption: correct
   its note (T6), and give it an approver and an end, or a tier 3 audit (2.8k lines, 6 unsafe).
3. **tokio and serde_json.** Add the `Tier 1: <set> trusts <publisher> for <crate>.` notes that the supply-chain
   README asks for: Mozilla and the Bytecode Alliance trust Darksonn for tokio, and the Bytecode Alliance trusts
   dtolnay for serde_json.
4. **Features.** Keep serde_json's `raw_value`, `unbounded_depth` and `arbitrary_precision` off, and keep tokio
   at 1.54.2 or later. Enforce both in `deps-check` (cargo-deny can deny features).
5. **Before 0.1.0 final.** Fix E1 and E2 in Earful (remediation R1-R3). Neither is a dependency defect, but both
   are on these crates' input path, and ADR 0005 asks for limits on every input.

## 7. Remediation

| # | Action | Effort | Reduces | Priority |
|---|---|---|---|---|
| R1 | **Reject a first message over 4 KiB before parsing, and parse `hello` into a typed struct** (`#[derive(Deserialize)] struct HelloRequest<'a> { jsonrpc: &'a str, id: Value, method: &'a str, params: HelloParams }` with `deny_unknown_fields`) instead of `Value`. Bound `token` to 64 characters during deserialization, or right after. | S | E2: pre-auth memory falls from tens of MiB to KiB per connection | **P1** |
| R2 | **Stop letting unauthenticated users lock out clients (E1).** Three steps, cheapest first. **(a)** When the 16 slots are full, *evict the oldest pending connection* instead of refusing the newest, and cut `HELLO_TIMEOUT` to about 500 ms. The attacker then needs a sustained flood rather than 16 idle sockets, and a real client, which finishes in milliseconds, wins the race. **(b)** On Linux, look up the peer's UID for each accepted loopback connection, through `NETLINK_SOCK_DIAG` (`inet_diag` returns the socket's uid) or `/proc/net/tcp`, and close other UIDs before the handshake. This removes other users entirely; same-user sandboxed apps remain. **(c)** Later, the Unix-socket transport ADR 0009 already allows, with `SO_PEERCRED`, for the CLI and native clients. | (a) S, (b) M, (c) M | E1, and E2 for other users | **P1** (a), P2 (b) |
| R3 | **Validate `ClientInfo`**: name and version at most 64 characters, no control characters (reuse `config::check_text`). In CLI text output, strip or escape control characters in every string that comes from the service (`owner`, `target_label`, `detail`, result text). | S | E3, part of E4 | P1 |
| R4 | **Check that the service is alive before trusting `connection.json`.** In `connect_running`, try a shared, non-blocking `flock` on `earful.lock`. If it succeeds, no service holds it, so the file is stale: delete it and start a new service. Optionally, in a protocol minor version, add mutual authentication: the client sends a nonce in `hello`, and the service returns `HMAC-SHA256(token, nonce)`. The mod then verifies it too. | S (lock check), M (mutual auth) | E4 | P2 |
| R5 | **Upstream PR to snapview/tokio-tungstenite** (draft only): add `WebSocketStream::set_config(&mut self, f: impl FnOnce(&mut WebSocketConfig))`, delegating to tungstenite's existing `WebSocket::set_config`. This lets servers apply a small frame and message limit until authentication. Earful would then start with `max_frame_size = max_message_size = 4 KiB` and raise them to 1 MiB after `hello`, which also lowers T1's pre-auth reservation. | S | E2, T1 | P3 (R1 covers most of it) |
| R6 | **Fuzz the protocol layer** (ADR 0005 SHOULD): cargo-fuzz targets for `jsonrpc::parse_request`, `hello` and `check_headers`, plus a target that feeds raw bytes through `accept_hdr_async_with_config` and the connection loop over a duplex stream. Run them in CI on a schedule, not on this box. | M | E7, plus unknown parser bugs in Earful and the crates as Earful configures them | P2 |
| R7 | Set `read_buffer_size` to about 8 KiB in `ws_config()`. The 128 KiB default is allocated eagerly for each of up to 80 connections, while Earful's messages are small. | S | memory per connection (about 10 MiB worst case down to under 1 MiB) | P3 |
| R8 | **Rate-limit cheap but costly calls** per connection: for example `result.copy` and `config.set` at most about 5/s, and `dictation.status` caching `refresh_needs` for 1 s. | S | E5 | P3 |
| R9 | **Supply-chain bookkeeping**: conditions 2 and 3 above. Correct the data-encoding note (T6). | S | ADR 0020 compliance | P1 |
| R10 | **Monitoring and re-audit triggers.** `deps-check` already fails on RustSec. In addition, re-audit tungstenite and tokio-tungstenite at each minor version, as a delta from 0.30.0. Re-assess if a Snapview owner or the serde_json or signal-hook-registry publisher changes, or if tungstenite adds permessage-deflate: compression would need a new limit on the decompressed size. Watch tokio's security advisories: two memory-safety advisories in 2026 (Oct) touched tokio. | S | slow drift and new advisories | P2 |
| R11 | **Alternatives considered, not recommended.** <br>- `fastwebsockets` (Deno): faster, but more unsafe (SIMD masking, `unsafe` frame handling), one main maintainer and less adoption. <br>- `soketto` (Parity): smaller user base, maintenance has slowed. <br>- Earful's own framing: ruled out by ADR 0005 ("no homegrown security"). <br>- `simd-json` instead of serde_json: much more unsafe, no benefit at 1 MiB. <br>tungstenite with Earful's limits is the best fit. | — | — | — |

Draft upstream issue text for R5 (not filed):

> **tokio-tungstenite: expose `WebSocketStream::set_config`.**
> tungstenite 0.30 has `WebSocket::set_config`, but `WebSocketStream` only has `get_config`. A server that
> authenticates in the first message wants small limits until then, for example 4 KiB frames and messages, and its
> normal limits after. Proposal: `pub fn set_config(&mut self, f: impl FnOnce(&mut WebSocketConfig))`, forwarding
> to the inner `WebSocket` with the same caveats as tungstenite's.

## 8. Sources

- Earful source: https://github.com/dafrick/herdr-voice. Files read: `modules/earful/crates/earful/src/{server,jsonrpc,runtime,paths,client,serve,config,cli}.rs`, `session/{mod,run}.rs`, `modules/herdr-voice/mod/lib/earful.js`, `modules/earful/supply-chain/{config.toml,audits.toml,imports.lock,README.md}`
- ADR 0005, ADR 0009: `docs/adrs/` in the repo. ADR 0020: https://github.com/dafrick/herdr-voice/pull/31
- Crate sources: `https://crates.io/api/v1/crates/{tungstenite,tokio-tungstenite}/0.30.0/download`, `serde_json/1.0.157`, `tokio/1.54.2`, `signal-hook-registry/{1.4.1,1.4.8,1.4.9}`, `data-encoding/2.11.1`, `httparse/1.10.1`, `schemars/1.2.3`, `toon-format/0.7.0`
- crates.io API: owners, versions (`published_by`, `trustpub_data`), reverse dependencies: https://crates.io/api/v1/crates/<name>
- RustSec:
  - https://github.com/rustsec/advisory-db/tree/main/crates/tungstenite (RUSTSEC-2023-0065)
  - …/crates/serde_json (RUSTSEC-2026-0649, -0650, -0659)
  - …/crates/tokio (RUSTSEC-2021-0072, 2021-0124, 2023-0001, 2023-0005, 2025-0023, 2026-0384, 2026-0386)
- GitHub advisories: GHSA-5wjr-9356-4wc8, GHSA-7rrj-xr53-82p7 (tokio-rs/tokio); GHSA-9mcr-873m-xcxp (tungstenite)
- Issues:
  - tungstenite: https://github.com/snapview/tungstenite-rs/issues/376, /issues/557, /issues/581
  - serde_json: https://github.com/serde-rs/json/issues/1364, /issues/1382, /issues/1383
  - tokio: https://github.com/tokio-rs/tokio/pull/8692, /pull/8587
- OpenSSF Scorecard: https://api.securityscorecards.dev/projects/github.com/{snapview/tungstenite-rs, snapview/tokio-tungstenite, serde-rs/json, tokio-rs/tokio, vorner/signal-hook}
- OSS-Fuzz projects: https://github.com/google/oss-fuzz/tree/master/projects/{tungstenite-rs,serde_json,tokio,httparse}
- Imported cargo-vet sets: Mozilla, Bytecode Alliance, Google, Zcash and ISRG `audits.toml` (URLs in `supply-chain/config.toml`)
- RFC 6455 (WebSocket, §4.1 on one pending connection per host and port; §10.2 on Origin): https://www.rfc-editor.org/rfc/rfc6455

## Decision

- **Status:** Pending: the owner's review.
- **By:** —
- **Date:** —
- **Conditions:** —
- **Comments:** —

### Records decided on their own

The owner decided these records on their own; the report above stays pending:

- **Approved** by @dafrick on 2026-12-19: `audits.tungstenite` 0.30.0, `audits.tokio-tungstenite` 0.30.0.
- `audits.signal-hook-registry` 1.4.1 -> 1.4.9: **approved** by @dafrick on 2026-12-19; its notes in `audits.toml`
  hold the audit.
- `audits.data-encoding` 2.11.1: **pending** the owner's review. It replaces the tier 2 `trusted.data-encoding`
  entry, whose notes said tungstenite only encodes (finding T6); its notes are below.

## Audit notes

The notes of the approved audits, as the agent wrote them; `audits.toml` keeps only a summary of each.

- **tungstenite 0.30.0** (`safe-to-deploy`): Full review of src/ (5519 lines) with the handshake feature; TLS
  (native-tls/rustls) and url are off. No build.rs, no proc macros. Five unsafe uses, all sound: align_to_mut::<u32>
  for XOR masking; three from_utf8_unchecked on prefixes already validated by std::str::from_utf8 (valid_up_to) or on
  Utf8Bytes, whose constructors validate; one pub unsafe fn from_bytes_unchecked the crate never calls. The frame
  parser checks the 64-bit length against max_frame_size before narrowing or reserving (so callers must keep a frame
  limit set; Earful sets 1 MiB); it rejects reserved opcodes and RSV bits, non-final or over-125-byte control frames
  and unmasked client frames; fragmented messages are checked against max_message_size with overflow-safe arithmetic;
  text is UTF-8 validated incrementally. The handshake uses httparse (at most 124 headers) and caps the request at 64
  KiB / 512 reads; it does not check Host or Origin (Earful does). No filesystem or process access; TcpStream::connect
  and DNS exist only in the blocking connect helper, which Earful does not call.
- **tokio-tungstenite 0.30.0** (`safe-to-deploy`): Full review of src/ (1267 lines): lib.rs, compat.rs, handshake.rs,
  stream.rs, and connect.rs/tls.rs, which compile only with the connect or TLS features (off for Earful, which uses
  only handshake). No unsafe, no build.rs, no proc macros. With these features it does no DNS, connect, filesystem or
  process access; it only drives the AsyncRead/AsyncWrite stream the caller passes. compat.rs maps tokio polling to
  std Read/Write through AtomicWaker proxies; the Stream/Sink impls delegate to tungstenite and pass its size limits
  through. Logging is trace/debug of states only.

### Pending audit notes

- **data-encoding 2.11.1** (`safe-to-deploy`, AI-agent audit, 2026-12-20, human review pending): full-version audit
  of the crate, which is one file, `src/lib.rs` (2,810 lines).
  - **Package:** identical to upstream commit 834737d, tag v2.11.1 (`lib/src/lib.rs` and `lib/Cargo.toml`).
    `build = false`, no proc macros, no dependencies, no file, network, process or environment access. Features
    `std` and `alloc` (the defaults) are on.
  - **Use:** only through tungstenite, and only with the `BASE64` constant.
    - The service: `BASE64.decode` of the client's `Sec-WebSocket-Key`, and `BASE64.encode` of the
      `Sec-WebSocket-Accept` (a SHA-1 digest).
    - Earful's CLI (`client.rs`, `client_async_with_config`): `BASE64.encode` of its own random key
      (`generate_key`) and of the accept key it expects (`derive_accept_key`), both fixed-size local data.
    - The client's key is the only input from outside. tungstenite checks it is 24 bytes before decoding it
      (finding T5). Earful does not call the crate directly.
  - **The 6 unsafe sites:**
    - `chunk_unchecked` and `chunk_mut_unchecked` build sub-slices without a bounds check; their only check is a
      `debug_assert`. They are called from `encode_mut`, `decode_mut` and `encode_wrap_mut` for block `i < n`,
      where `n` is the input length divided by the block size, so the input side is in bounds. The output side
      relies on the output length matching the input length. Every public entry point checks that with a release
      `assert_eq!` (`encode_mut`, `decode_mut`), and the padded and wrapped decoders keep it through their position
      arithmetic, which I followed for the padded `BASE64` path tungstenite reaches.
    - Four `from_utf8_unchecked` / `as_mut_vec` sites in `encode_mut_str`, `encode_append`, `encode_write_buffer`
      and `encode` rely on every output byte being an ASCII symbol or padding. `Specification::encoding` checks
      that symbols, padding and wrap separators are ASCII. The built-in constants (`BASE64` and the others) are
      fixed tables that meet it. In `encode_append`, a panic between `as_mut_vec` and the end leaves only zeros or
      ASCII, so still valid UTF-8.
    - These sites are sound for the built-in encodings.
    - **A known upstream limitation, outside the public API:** the doc-hidden constructors skip the table checks
      (ia0/data-encoding#75, #149). The maintainer says it is not a soundness issue of the public API, and the fix
      is a breaking change kept for v3; 2.11.1 is still the latest release (2026-12-20). tungstenite uses only the
      `BASE64` constant, and nothing in Earful's tree uses the hidden constructors.
  - **Decoding:** a symbol outside the alphabet, a wrong length, bad padding or non-zero trailing bits return a
    `DecodeError`. With a valid encoding, no input makes `decode` panic or write outside its output.
  - **Not covered:** the `Specification` builder's own error paths beyond the ASCII checks, and the ignore and
    translate decoding paths, which `BASE64` does not use (read, not traced line by line).
  - **Governance:** maintainer ia0 (Julien Cretin), sole publisher; Scorecard 6.0 on 2026-11-16 (Fuzzing 10); no
    RustSec advisories.
  - **Vetting until approval:** cargo vet already counts this audit as audited. `vet-check`'s
    `vet.audit-approval` only keeps the pending marker in place until a code owner approves; it sets no deadline
    for audits (`PENDING_UNTIL` covers exemptions). As ADR 0020 says, review does not accept a crate on a pending
    audit alone.
  - **Re-audit:** on any version change; re-check the limitation above when v3 arrives, or when the use changes
    (another encoding, or a crate that builds encodings itself).
