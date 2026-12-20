# Review: downloads (ureq, ureq-proto, rustls, rustls-webpki)

- **Covers:** ureq 3.6.0, ureq-proto 0.7.2, rustls 0.23.49, rustls-webpki 0.103.17.
- **Records:** `audits.toml`: `ureq` 3.6.0 (approved), `ureq-proto` 0.5.3 -> 0.7.2 and `rustls-webpki` 0.103.16 -> 0.103.17 (approved), `trusted.rustls` and `trusted.rustls-webpki` (tier 1).
- **Report:** an AI agent's deep audit, dated 2026-12-19. It is not a person's attestation; the decision at the end says what the owner decided.
- **Re-review by:** 2027-06-19 (governance included, even if no version changes), and on any trigger in the [procedure](../README.md#when-to-come-back).
- **Withheld:** findings not yet fixed or reported upstream are summarised without their details, until they are reported.

Deep audit of Earful's "downloads from the internet" dependencies, as locked in `modules/earful/Cargo.lock` on
2026-12-19: **ureq 3.6.0 + ureq-proto 0.7.2**, **rustls 0.23.49**, **rustls-webpki 0.103.17**. aws-lc-rs/aws-lc-sys
are covered by a separate report. Snapshot figures are as of 2026-12-19 unless dated otherwise.

Each finding below is marked either **[checked]** (I read the code or data myself) or **[judgement]** (my own
assessment).

---

## 1. Summary

- **Ratings.** ureq + ureq-proto: **Low**. rustls: **Low**. rustls-webpki: **Low**. This is the only code in
  Earful that parses bytes from the internet, but Earful checks every download against a SHA-256 and a size that
  are compiled into the binary. A flaw in any of the three can therefore stop or stall a download. It cannot get
  a tampered model installed. Earful has no other network use. All three crates are 100% safe Rust
  (`#![forbid(unsafe_code)]` in ureq, ureq-proto and rustls; webpki has no `unsafe`), so a parser bug that turns
  into code execution is unlikely.
- **Recommendation.** ureq + ureq-proto: **accept with conditions**. The tier 3 audit (this report plus the
  ureq-proto delta audit) needs a person's review, because it is a critical crate that parses outside input
  (ADR 0020), and the exemption should be replaced by an audit. rustls: **accept (tier 1)**: Mozilla's set trusts
  its publisher ctz for this crate. rustls-webpki: **accept (tier 1 for ctz's releases; the 0.103.16 → 0.103.17
  delta audit needs a person's review)**. All three meet `safe-to-deploy`.
- **Top remediation (Earful side, effort S).** On cancel, call `ureq::Agent::shutdown()`, and add a drop guard to
  the install thread. Today a stalled or hostile server (for example one that sends one byte every 29 s) can keep
  an install busy for ever. Cancel can't interrupt it, and a panic leaves the model
  stuck as "downloading" and stops the service from exiting when idle.

---

# Part A: ureq 3.6.0 + ureq-proto 0.7.2

## A.2. How Earful uses it

[checked] All of it is in `modules/earful/crates/earful/src/models/download.rs` (read in full) and is called from
`models/mod.rs:528`.

- **Features.** `ureq = { default-features = false, features = ["rustls"] }`. `cargo tree -e features` (Linux
  x86_64, locked) gives `ureq [_aws-lc-rs,_rustls,_tls,rustls,rustls-no-provider,rustls-webpki-roots]` and
  `ureq-proto [client]`. **Off:** `gzip`, `brotli`, `charset`, `cookies`, `json`, `multipart`, `socks-proxy`,
  `native-tls`, `platform-verifier`. So there is no decompression, no cookie jar and no SOCKS client. The
  ureq-proto `server` module is not compiled.
- **Unique dependencies ureq adds:** ureq-proto, base64, log, percent-encoding, utf8-zero and webpki-roots. http
  and httparse are shared with tungstenite. rustls is a direct dependency of Earful anyway.
- **Agent config** (`download.rs:203-222`):
  - TLS: `TlsProvider::Rustls`, `RootCerts::WebPki`, and Earful's own crypto provider (see Part B).
  - `https_only(true)` in release builds.
  - `http_status_as_error(false)`.
  - `max_redirects(0)` with `max_redirects_will_error(false)`. ureq follows no redirects; Earful follows up to 5
    by hand and checks each one (`get`, `download.rs:406-447`).
  - User-Agent `earful/<ver>`.
  - `timeout_connect`, `timeout_recv_response` and `timeout_per_read` are each 30 s. **No** global, resolve,
    send or per-attempt deadline is set.
  - The proxy comes from Earful's own `proxy_from` (`download.rs:149-190`), which re-implements ureq's environment
    order, skips SOCKS, and fails rather than going direct.
- **URL policy** (`check_url`, `download.rs:234-270`): only `https://` on port 443 to `huggingface.co`, `*.hf.co`
  or `cdn-lfs*.huggingface.co`, with no userinfo. It is applied to the first URL and to every redirect *before*
  the request is sent.
- **Body handling** (`one_attempt`, `download.rs:449-587`):
  - The body is read with `into_reader()`, which has no ureq limit. Earful enforces its own limit: more than
    `entry.size_bytes` → `TooLarge`, and the file is deleted.
  - A 200's `Content-Length`, and a 206's `Content-Range` total, must equal the catalogue size.
  - A resume uses `Range` plus `If-Range` set to the first response's strong ETag or its Last-Modified.
- **Verification** (`finish`, `download.rs:361-369`): the SHA-256 of the whole file must equal the compiled-in
  digest (`models/catalogue.rs`). The URLs are pinned to a Hugging Face commit. Only a verified file is renamed
  into place (`models/mod.rs:place`).
- **What input reaches the crate:**
  1. Hugging Face and its CDN, after TLS authentication: response heads and bodies.
  2. A CONNECT proxy from the environment, before TLS: only the proxy's `CONNECT` reply.
  3. The local user's environment: `*_PROXY` and `NO_PROXY`.

  A network attacker without a valid certificate reaches only the rustls handshake (Part B), never ureq's HTTP
  parser.
- **Threading:** one OS thread per install (`models/mod.rs:297`). There is no `catch_unwind` and no
  `panic = "abort"` profile. The service runs as the user, with no sandbox (no Landlock or seccomp; checked with
  grep).
- **Logging:** Earful installs no `log` logger, so ureq's `debug!` output of headers goes nowhere.

## A.3. Governance

| Signal | ureq | ureq-proto |
|---|---|---|
| crates.io owners | algesten, jsha | algesten, jsha |
| Publisher of locked version | algesten (API token; no trusted publishing) | algesten (API token) |
| Who commits (last 6 months) | algesten 31, others ≤2 each | algesten 16, lthiery 11 |
| All-time contributors | algesten 835, jsha 226, then ≤26 | algesten 244, then ≤11 |
| Organisation backing | none (personal repo) | none |
| Repo created / last push | 2018-06 / 2026-12-19 | 2023-10 / 2026-12-19 |
| Release cadence | 3.1.4 (2025-11) → 3.6.0 (2026-12-05): 11 releases | 0.5.3 → 0.7.2: 10 releases |
| Tags | tag `3.6.0` exists, **unsigned** | tag `0.7.2` exists, **unsigned** |
| crate tarball = git tag | **yes**: `src/` and `Cargo.toml.orig` identical to tag (`.cargo_vcs_info.json` sha matches) | **yes**, same check |
| CI | GitHub Actions `test.yml` | `test.yml` |
| Changelog | yes, per release, with PR links | in-repo history |
| SECURITY.md / private reporting | **none / disabled** | **none / disabled** |
| RustSec / GHSA advisories | **none** ever | none |
| Open security-relevant issues | none found (searched "panic", "security") | none |
| Fuzzing | none in repo, not in OSS-Fuzz | one libFuzzer target (`fuzz/fuzz_targets/client.rs`), not run in CI, not in OSS-Fuzz |
| OpenSSF Scorecard | 5.8 (2026-11-30). Security-Policy 0, Fuzzing 0, Pinned-Deps 0, SAST 0, Code-Review 4, Maintained 10 | no scorecard |
| Adoption | 319.5M downloads, 113.8M recent; 6,074 reverse deps | 174.4M downloads; 7 reverse deps (ureq is the consumer) |
| Imported audits | Bytecode Alliance: 2.9.1 full, 2.9.6→2.10.0, 2.10.0→3.1.4 (all `safe-to-deploy`) | Bytecode Alliance: 0.5.3 full |

All rows are [checked] via `gh api`, the crates.io API, the advisory-db clone and the scorecard API on 2026-12-19.

Notes:

- [judgement] **The bus factor is about 1.** Martin Algesten writes nearly all the code and does every release.
  jsha (Jacob Hoffman-Andrews, ISRG/Let's Encrypt) is a co-owner and a historical contributor, and is the natural
  backstop. The project is very active and responsive, judging by the commit rate and the changelog. It has no
  security process, though: there is no policy, no private reporting and no signed tags, and releases are
  published with a token.
- [checked] **The existing exemption note is accurate.** Bytecode Alliance has the audits it claims. The unaudited
  gap 3.1.4 → 3.6.0 is about 5.5k changed `src` lines by my diff count; the note says about 6.1k, which is the same
  order. [judgement] The imported 2.10.0 → 3.1.4 audit covers a full rewrite (ureq 3 is a new codebase on
  ureq-proto) with the one-line note "no unsafe code". That is weak evidence about parser correctness, so ADR
  0020's tier 3 rule (it parses outside input) applies in any case.
- [checked] Relevant hardening in recent releases (CHANGELOG):
  - 3.5.0: TLS handshake I/O bounded by the connect timeout (#1208); proxy credentials decoded once (#1215).
  - 3.5.2: body limits applied after decoding.
  - 3.6.0: CONNECT deadlines (#1233); aws-lc-rs default (#1248).

## A.4. Code review

### Scope and depth (honest)

- **Read in full:**
  - ureq-proto: `parser.rs`, `chunk.rs`, `body.rs` (client paths and `parse_content_length`),
    `client/recvresp.rs`, `ext.rs` (`has`), `util.rs` (`find_crlf`).
  - ureq: `run.rs` (the whole request and body loop), `tls/rustls.rs`, `unversioned/transport/connect.rs` (CONNECT
    proxy), `unversioned/transport/buf.rs`, `TcpTransport::await_input`, the `Proxy`/`NoProxy` environment and
    matching code in `proxy.rs`, the `Config` and `TlsConfig` defaults, `DefaultResolver`, the pool key, and the
    body-limit API in `body/mod.rs`.
  - Earful: `download.rs`, and the install thread in `models/mod.rs`.
- **Sampled:** ureq-proto `client/mod.rs` (constants and state), ureq `agent.rs` (`shutdown`), the CHANGELOG.
- **Not read:**
  - ureq-proto: `client/amended.rs`, `sendreq.rs`, `redirect.rs` (not reached, since redirects are off),
    `server/*` (not compiled).
  - ureq: `socks.rs`, `multipart.rs`, `cookies.rs`, `native_tls.rs`, `middleware.rs`, most of `timings.rs`,
    `request.rs`, `send_body.rs`, `error.rs`.
- **Not reviewed:** the dependencies httparse 1.10.1 and http 1.6.0. They are trusted via seanmonstar; httparse
  contains SIMD `unsafe` and is the first parser to see response bytes.
- **`unsafe`:** ureq 0 and ureq-proto 0. Both crates have `#![forbid(unsafe_code)]` (`ureq/src/lib.rs:566`,
  `ureq-proto/src/lib.rs:23`). Neither has a `build.rs` or proc macros, and neither does file or process access on
  Earful's paths. The only environment access is `Proxy::try_from_env`, which `Config::default` calls; Earful
  overrides the result.

### What holds up [checked]

- **Response heads.** httparse limits a head to 128 headers (`MAX_RESPONSE_HEADERS`) and ureq caps it at 64 KiB
  (`max_response_header_size`). Header names are re-validated through `HeaderName::from_bytes`, and status codes
  below 100 are an error, not a panic (`parser.rs:59-77`). The `expect("a valid response")` cannot fire: httparse's
  header-value grammar is a subset of what `HeaderValue` accepts.
- **Content-Length** is strict: `1*DIGIT`, list elements must agree, and overflow is an error (`body.rs`,
  `parse_content_length`). With both `Transfer-Encoding: chunked` and `Content-Length`, chunked wins, as RFC 9112
  requires.
- **Truncation of length-delimited and chunked bodies is detected.** An EOF before the length is reached, or
  before the `0` chunk, makes `ended()` return `Error::disconnected` (`run.rs:760-772`).
- **No decompression.** It is compiled out, so `Content-Encoding` has no effect and there are no zip bombs.
- **No partial-redirect hack.** `allow_partial_redirect` is false because `max_redirects` is 0. No ureq redirect
  code runs; the `Location` handling is Earful's own and is checked by `check_url`.
- **CONNECT proxy.**
  - A non-200 reply fails the request.
  - The tunnel is marked `is_tls() == false`, so `RustlsConnector` wraps it, and `run.rs:414` refuses
    (`TlsRequired`) if TLS is somehow not set up.
  - Bytes the proxy sends after its 200 go into the TLS stream, where rustls rejects them because they are not
    authenticated.
  - A proxy therefore cannot inject HTTP responses.
- **Pool.** The key is (scheme, authority, proxy), so connections never cross hosts.
- **Panics.** No `unwrap`, `expect` or `assert` that a peer can trigger was found on the reached paths. The
  `assert!(i > 0)` in `chunk.rs:170` holds, because `Trailer` is entered only when the line is non-empty.

### Findings

| # | Finding | Where | Severity | Reached by Earful? |
|---|---|---|---|---|
| A1 | ureq-proto / ureq body handling: denial of service (a stalled install that cancel cannot stop); details withheld until reported upstream | ureq, ureq-proto | Low (needs the TLS-authenticated origin or a cert-holding MitM) | **Yes** |
| A2 | **Slow-drip has no overall deadline.** Only per-read (30 s), connect and recv-response timeouts are set. A server that sends one byte every 29 s keeps an attempt alive indefinitely (a 1.5 GB model would take decades). DNS resolution has no timeout either: `timeout_resolve` is unset, so `getaddrinfo` runs synchronously. Cancel latency is up to 30 s even in the benign case. | Earful `download.rs:217-219`; ureq `resolver.rs` (sync path) | Low (DoS) | **Yes** |
| A3 | ureq body handling: integrity of a truncated body; details withheld until reported upstream | ureq | Low | Reached, but **mitigated**: the size and SHA-256 checks catch it |
| A4 | ureq-proto parsing: interop and leniency; details withheld until reported upstream | ureq-proto | Info | Yes; no impact with end-to-end TLS |
| A5 | **The CONNECT reply is parsed without `max_response_header_size`.** It is bounded instead by the 128 KiB input buffer (a full buffer reads 0 bytes, which gives "proxy server did not respond") and by the connect timeout. Only the local proxy can send it. | ureq `connect.rs:136-150` | Info | Only with a proxy |
| A6 | **Proxy credentials go in cleartext to an `http://` proxy** (`Proxy-Authorization: Basic`, `connect.rs:119-128`). This is inherent to HTTP proxies. Earful logs only host:port, which is good. | ureq `connect.rs:119-128` | Info | Only if the user sets credentials in `HTTP(S)_PROXY` |
| A7 | **A panic in the install thread leaves the state stuck.** `models/mod.rs:299-326` has no guard: if ureq, rustls or Earful panics inside the download, `running` keeps the id (so the model reads as downloading and can't be removed or reinstalled) and `active` is never decremented (so the idle exit never happens). No peer-triggerable panic was found in A's code, but A1–A3 show that this layer is where surprises land. | Earful `models/mod.rs:297-326` | Low | Yes (Earful code) |
| A8 | **There is a differential between Earful's URL check and ureq's parser.** `check_url` parses the URL by string splitting, while ureq uses `http::Uri`. I tried userinfo, `#@`, a double port, `:0443`, an empty port, a trailing dot, case changes, percent-encoding and scheme-relative and backslash `Location`s. Each one is refused by Earful, or rejected by `http::Uri` as invalid. I found no bypass. [judgement] This is fail-closed, but it is two parsers; a single parse with `http::Uri` before checking would remove the class. | Earful `download.rs:234-286` | Info | Yes |

[checked] I confirmed the existing ureq-proto delta audit's claims about Content-Length strictness, status codes
below 100, header-name validation and 1xx handling in the code above.

## A.5. Risk assessment (ureq + ureq-proto)

- **Likelihood: low.** Only Hugging Face's TLS-authenticated servers, someone holding a mis-issued certificate for
  those hosts, or the user's own proxy (before TLS, CONNECT reply only) can feed ureq's parser. The crates have no
  `unsafe` and have strict Content-Length and header handling.
- **Impact: DoS of model installs.** That means a failed or stalled download, up to `size_bytes` of disk and
  bandwidth, and in case A7 a stuck install and a service that never idles. **A tampered model cannot be
  installed:** the SHA-256 and size are compiled in and checked before the rename, so a ureq bug that returns
  wrong bytes ends in `Checksum`, `TooLarge` or a retry. A memory-safety exploit would need a bug in httparse's
  SIMD code or in aws-lc, which is outside these crates. There is no audio, text or credential exposure: the
  only request data is a public URL, a Range header and the User-Agent.
- **Overall: Low.** ureq is a small, safe-Rust client whose attack surface is cut down by Earful's own choices
  (redirects off, compression off, cookies off, SOCKS off, HTTPS only, a host allowlist, hash pinning). The
  governance gaps are real: one maintainer, no security policy, unsigned tags, token publishing and little
  fuzzing. But the worst a compromised or buggy ureq release can do *through the data path* is break downloads.
  A **malicious release** is a different threat: it runs code at build time and at run time. That is covered by
  cargo-vet's re-review on every update, and it is why the conditions below matter.

## A.6. Recommendation (ureq + ureq-proto)

**Accept with conditions,** as a tier 3 audit at **`safe-to-deploy`**:

1. A code owner reviews this report and the ureq-proto 0.5.3 → 0.7.2 delta audit and approves them (ADR 0020:
   critical crate, parses outside input, agent-written). The `[[exemptions.ureq]]` entry is then replaced by an
   `[[audits.ureq]]` for 3.6.0, or for a delta from 3.1.4.
2. Every ureq or ureq-proto bump is re-audited as a diff. The publisher is not trusted at tier 2, given the bus
   factor and the lack of a security process.
3. Earful gets remediations R1 and R2 (cancel through `Agent::shutdown`, and the install-thread guard) before
   0.1.0 final. They are small, and they turn A1, A2 and A7 from "stuck for ever" into "the user can cancel".

## A.7. Remediation (ureq + ureq-proto)

| # | Action | Effort | Reduces | Priority |
|---|---|---|---|---|
| R1 | On `models.cancel` and service stop, call `agent.shutdown()` (ureq ≥3.5.0) from the cancelling thread; the download thread's blocked `read()` then fails at once. Keep the `Agent` in the install's `Running` entry. | S | A1, A2 (cancel works even mid-read), shutdown latency | P1 |
| R2 | Put a drop guard (or `catch_unwind`) in the install thread that always removes `running[id]`, decrements `active` and publishes `failed`. | S | A7 | P1 |
| R3 | Add a stall watchdog per attempt: abort (through `shutdown()` or the per-attempt agent) when fewer than N KiB arrive in 60 s, and set `timeout_resolve(30 s)`. Don't use `timeout_global`, since large models legitimately take long. | S–M | A1, A2 | P2 |
| R4 | Defence in depth: `into_with_config().limit(entry.size_bytes - have).reader()` instead of `into_reader()`, so ureq enforces the same cap. | S | Second check on body size | P3 |
| R5 | Parse URLs once with `http::Uri` in `check_url` and `resolve` (scheme, `host()`, `port_u16()`, no userinfo), and keep the string tests as regression cases. | S | A8 parser differential | P3 |
| R6 | Sandbox the download: restrict the install thread with Landlock (per thread, writes only to `$XDG_DATA_HOME/earful/models`, no execute), or run the fetch in a child process (`earful __fetch`) with Landlock and seccomp that streams to a pipe. | M (thread) / L (process) | Blast radius of a future RCE in httparse, aws-lc or rustls | P3 |
| R7 | Upstream report (draft, not filed), ureq and ureq-proto: A1, A3 and A4, with fixes. ureq has no security contact, so the owner decides how and when to report them. | S (to file) | A1, A3, A4 for all ureq users | P2 |
| R10 | Upstream asks (draft), ureq and ureq-proto: add a SECURITY.md, enable GitHub private vulnerability reporting, sign tags, use crates.io trusted publishing, and run the existing `fuzz/` target in CI (or apply to OSS-Fuzz). The fuzz target could be extended to the body paths. | S to ask, M to do | Governance gaps; earlier detection | P3 |
| R11 | Config: keep `default-features = false`. Never enable `gzip`, `brotli`, `cookies` or `socks-proxy` without re-audit. Keep `max_redirects(0)`. | – | Attack surface | ongoing |
| R12 | Monitoring: `deps-check` (cargo-deny, RustSec) already blocks advisories. Re-audit triggers: any ureq or ureq-proto bump, a crates.io owner change (for example algesten leaving), and any httparse or http advisory. | S | Late detection | ongoing |

**Alternatives** (figures from crates.io, 2026-12-19; unsafe and tree size are [judgement] from knowledge of the
crates, not measured here):

| Crate | Maintenance / governance | unsafe / native | Size and fit for Earful | Verdict |
|---|---|---|---|---|
| **ureq 3.6.0** (current) | 1 main maintainer; very active; no security policy | none in crate | ~6 extra small crates; blocking API fits the per-install thread | keep |
| **reqwest 0.13.5** | seanmonstar (single owner on crates.io), hyperium ecosystem; 1.06B downloads | crate mostly safe; pulls hyper, h2 (optional), tower, tokio-rustls, url, idna and more, some with `unsafe` | Much larger tree; async (Earful has tokio already); HTTP/2 adds a bigger parser surface | No: more code for no gain |
| **hyper 1.13.1** directly | hyperium org (core team), in OSS-Fuzz; 7 RustSec advisories over its history (2016–2022) | some `unsafe` (buffers) | You build TLS, redirects and proxy yourself; more Earful code (ADR 0005: no homegrown) | No |
| **attohttpc 0.32.0** | single maintainer (sbstp); 43M downloads | small | Similar size to ureq, much less adoption and review | No |
| **minreq 3.0.0** | single maintainer (neonmoe); 8M downloads | small | Smallest, but least reviewed; proxy and TLS options thinner | No |
| **curl 0.4.51** (libcurl) | sagebind; libcurl has a long CVE record | C library, FFI | Big native surface; against ADR 0005's rustls requirement | No |

---

# Part B: rustls 0.23.49

## B.2. How Earful uses it

[checked]

- **Features** (`cargo tree -e features`): `aws-lc-rs`, `aws_lc_rs`, `prefer-post-quantum`, `std`, `logging`,
  `log` and `tls12`. `tls12` is turned on by ureq's dependency, not by Earful.
- **Not enabled:** `brotli`, `zlib` (no certificate decompression), `ring`, `fips`, `read_buf`. `ring` is in
  `Cargo.lock` as an optional dependency of rustls-webpki, but `cargo tree -i ring` for the Linux target prints
  nothing: **ring is not compiled.**
- **Configuration**, built by ureq's `build_config` (`ureq/src/tls/rustls.rs`) from Earful's settings
  (`download.rs:113-119`, `204-208`):
  - **Provider:** aws-lc-rs `default_provider()` with `cipher_suites` cut to the TLS 1.3 suites. The key-exchange
    groups keep the aws-lc-rs order, X25519MLKEM768 first; this is tested (`download.rs:752-765`).
  - **Protocol versions:** ureq passes `ALL_VERSIONS`. rustls offers a version only if a cipher suite exists for
    it (`ClientConfig::supports_version`, `rustls/src/client/client_conn.rs:455-463`, read). With no TLS 1.2
    suites, **only TLS 1.3 is offered or accepted.** There is no RSA key exchange and no CBC.
  - **Root store:** `RootCerts::WebPki`, which is `webpki_roots::TLS_SERVER_ROOTS`, Mozilla's CA set compiled
    into the binary (webpki-roots 1.0.12). The OS store is not used.
  - **Certificate pinning:** **none.** Any publicly trusted CA can issue for huggingface.co or `*.hf.co`. The pin
    is on the content (SHA-256), not on the key.
  - **Revocation and CT:** no CRL, no OCSP, and no Certificate Transparency enforcement. This is the rustls
    default with a plain root store.
  - **Client auth:** none (`with_no_client_auth`).
  - **SNI:** on (`use_sni: true`). The hostname is `authority.host_bare()`, so the certificate is verified for the
    same name `check_url` allowed.
  - **Verification** is never disabled (`disable_verification: false`, the default; Earful doesn't touch it).
  - **Resumption:** the rustls default, an in-memory store of 256 entries. It lives per `Agent`, and Earful makes
    one agent per download, so resumption only spans one install's attempts and redirects. Early data (0-RTT) is
    off, the rustls client default.
  - **ECH:** not used.
- **Input reaching it:** every byte from the network before HTTP: ServerHello, certificates and records, from any
  on-path attacker. **This is the real unauthenticated attack surface of Earful's downloads.**

## B.3. Governance

| Signal | Value |
|---|---|
| crates.io owners | ctz, djc, `github:rustls:publishers` team |
| Publisher of 0.23.49 | ctz (Joe Birr-Pixton), 2026-12-11, token |
| Commits (last 6 months) | ctz 70, djc 13, others |
| Organisation | rustls GitHub org; funded by ISRG/Prossimo and others; independent audit (Cure53, 2020) [judgement: from public record, not re-checked today] |
| Security policy | SECURITY.md: fixes for releases under 2 years old; reporting via GitHub advisories |
| Advisories | 7 GHSA / RustSec. 2024-0336 (complete_io loop, high); 2024-0399 (Acceptor panic); 2026-0285 (handshake messages across key change); 2026-0346 (Debug leaks secrets); 2026-0347 (ECH); 2026-0348 (brotli 1 GiB alloc); 2026-0349 (unauthenticated ServerHello downgrades later connections to classical KX). **All fixed at or before 0.23.46. 0.23.49 is not affected.** |
| Fuzzing | OSS-Fuzz project `rustls` (`google/oss-fuzz/projects/rustls`) |
| Scorecard | none published for rustls/rustls |
| Adoption | 1.29B downloads, 358M recent |
| vet coverage | `trusted.rustls` for ctz (2751). The **Mozilla** set also trusts ctz for rustls (to 2027-10-22), and so does Bytecode Alliance (to 2027-12-09). |
| unsafe | `#![forbid(unsafe_code)]` (`src/lib.rs:330`); `build.rs` only sets the `read_buf` cfg on nightly |

[checked] via the crates.io API, `gh api`, the advisory-db clone and the imported audit files, 2026-12-19.

Notes:

- [judgement] Governance is strong: a team, steady releases, prompt advisories with clear write-ups, OSS-Fuzz,
  and two large organisations' vet sets trusting the publisher. Two of the 2026 advisories mattered to an
  Earful-like client: 2026-0349, a post-quantum downgrade, which is directly relevant to ADR 0005's PQ goal, and
  2026-0285. Both were fixed before the locked version.

## B.4. Code review

- **Scope:** 49.7k lines. I did **not** audit rustls. I read the configuration surface Earful depends on
  (`supports_version`, `Resumption::default`, the feature table, `build.rs`) and ureq's `build_config`. For
  everything else I rely on tier 1 evidence: Mozilla's trust, OSS-Fuzz, and the upstream review history.
- **Findings:**
  - **B1 [checked], Info.** TLS 1.2 is compiled in (ureq turns on `tls12`) but can't be negotiated, because of
    Earful's suite filter. The only guard is the unit test `tls_is_1_3_only_with_hybrid_key_exchange_first`, which
    checks the provider and not a real handshake. If a later ureq built its config differently (for example its
    own suite list), TLS 1.2 could silently come back. Suggestion: an integration test against a TLS 1.2-only
    fixture server that must fail.
  - **B2 [checked], Info.** There is no certificate pinning, revocation or CT. That is acceptable only because
    of the SHA-256 pin (see section B.5).
  - **B3 [checked], Info.** The key-exchange hint store behind RUSTSEC-2026-0349 is per agent. Even before the fix,
    a downgrade could only have reached the retries inside one install. It is fixed in the locked version anyway.

## B.5. Risk assessment (rustls)

- **Likelihood: low.** The code is mature, safe Rust and continuously fuzzed. It is reachable by any network
  attacker before authentication, but only for parsing.
- **Impact of a flaw, given Earful's checks:**
  - **A handshake or record-parsing bug** (panic, loop, allocation) means a failed or stalled download. With A7
    unfixed, a panic leaves the install stuck.
  - **An authentication bypass** (a forged certificate accepted, or a broken transcript check) lets an attacker
    impersonate Hugging Face. They could then:
    - feed any bytes, which **all fail SHA-256 or size**, so they cause DoS but no tampered model;
    - reach the ureq parser (Part A) as an unauthenticated party, which turns A1–A3 into network-attacker DoS;
    - learn which model is being fetched, which is visible from SNI anyway.

    No credentials are sent (no cookies, no auth headers), so nothing leaks.
  - **A loss of confidentiality** (a PQ downgrade or a key-schedule bug) exposes only a public model URL, which
    has no privacy value beyond "this user installed model X".
  - **Code execution** would need a bug in aws-lc (C), which is not in this report.
- **Overall: Low.**

## B.6. Recommendation (rustls)

**Accept, tier 1** (`safe-to-deploy`). The locked version is published by ctz, whom the imported Mozilla set
trusts for rustls. The existing `trusted.rustls` entry should say so in its notes; today it has none. No
conditions are needed beyond the normal triggers.

## B.7. Remediation (rustls)

| # | Action | Effort | Reduces | Priority |
|---|---|---|---|---|
| B-R1 | Integration test: a fixture TLS 1.2-only server (and one offering only X25519) must fail, or must show the negotiated group, so a ureq or rustls bump can't silently weaken ADR 0005. | M | B1 | P2 |
| B-R2 | Add notes to `[[trusted.rustls]]`: "tier 1: Mozilla and Bytecode Alliance trust ctz (2751) for rustls". | S | Record hygiene (ADR 0020) | P3 |
| B-R3 | Optionally, build the `ClientConfig` in Earful and pass it to ureq (`TlsConfig` has no raw-config hook, so this would need a custom `Connector`), pinning `TLS13` and `Resumption::disabled()` explicitly. [judgement] Only worth it if B-R1 ever catches a regression. | M | B1 | P4 |
| B-R4 | Do **not** add certificate pinning. Hugging Face's CDN certificates rotate, and the SHA-256 content pin already makes impersonation useless for tampering. | – | (avoids breakage) | – |
| B-R5 | Monitoring: cargo-deny covers RustSec. Re-assess on a change of publisher (someone other than ctz or djc), and on any rustls advisory in the client handshake or verification. | S | Late detection | ongoing |

---

# Part C: rustls-webpki 0.103.17

## C.2. How Earful uses it

[checked]

- **Features:** `alloc`, `std` and `aws-lc-rs`. Signature verification goes through aws-lc-rs; `ring` is not
  compiled.
- It is used only through rustls's `WebPkiServerVerifier`, which validates the server's chain against
  webpki-roots (Mozilla's set) for the SNI name.
- **No CRLs are configured,** so the CRL code is compiled but not reached. That code is where 3 of the 2026
  advisories were.
- **Input reaching it:** the certificate chain the server sends, before authentication. Any on-path attacker can
  send one.

## C.3. Governance

| Signal | Value |
|---|---|
| crates.io owners | ctz, djc, `github:rustls:publishers` |
| Publisher of 0.103.17 | **cpu** (Daniel McCarney), 2026-11-12, token |
| Commits (last 6 months) | cpu 19, ctz 17, CharoenwitKunna 12, djc 5 |
| Organisation | rustls org (fork of Brian Smith's webpki) |
| Security policy | SECURITY.md present |
| Advisories | RUSTSEC-2023-0053 (path-building CPU DoS); 2026-0049 (CRL distribution-point matching); 2026-0098 and 2026-0099 (name constraints for URI and wildcard names); 2026-0104 (CRL BIT STRING panic, high); 2026-0382 (distrusted emSign intermediates accepted). **All patched at or before 0.103.16.** |
| Fuzzing | via rustls's OSS-Fuzz project [judgement: the rustls targets exercise certificate verification; not re-checked per target] |
| Adoption | 1.14B downloads, 349M recent |
| vet coverage | `trusted.rustls-webpki` for ctz (Mozilla trusts ctz for this crate) covers 0.103.16. **0.103.17 was published by cpu, so it is covered only by our agent-written delta audit 0.103.16 → 0.103.17 (pending human review).** |
| unsafe | no `unsafe` blocks in `src` (10.6k lines). There is no `forbid` attribute, and no `build.rs` |

[checked] 2026-12-19.

## C.4. Code review

- **Scope:** I did not re-audit webpki. I checked the features, that ring is not built, that there is no `unsafe`
  and no `build.rs`, and the advisory history. I read the existing delta-audit note (a new SCT parser on
  `untrusted::Reader`, and a duplicate-SCT rejection) but did not re-read the 448-line diff.
- **Findings:**
  - **C1 [checked], Info.** The advisory rate in 2026 is high (5), and most are CRL or name-constraint edge cases
    that Earful's configuration doesn't reach. The ones that matter to Earful, path building (DoS) and distrusted
    intermediates (acceptance), are fixed in the locked version.
  - **C2 [checked], Process.** 0.103.17 lacks tier 1 cover only because cpu, not ctz, published it. cpu is a
    long-standing co-maintainer who leads in the commit count. [judgement] Adding a `trusted` entry for cpu would be
    a tier 2 decision for the owner. Until then, every cpu-published release needs a delta audit.

## C.5. Risk assessment (rustls-webpki)

- **Likelihood: low** for a bug that matters to Earful. Several bugs have been found, but they were in features
  Earful doesn't use.
- **Impact of a flaw:**
  - **A wrongly accepted certificate** has the same impact as a rustls authentication bypass (section B.5):
    an attacker can impersonate Hugging Face, but **every byte they send fails the SHA-256 and size checks.** The
    result is DoS, plus unauthenticated access to ureq's parser.
  - **A wrongly rejected certificate, or a CPU or panic DoS in path building,** means the download fails.
  - **Code execution:** not plausible in safe Rust. Signature maths runs in aws-lc, which is out of scope here.
- **Overall: Low.**

## C.6. Recommendation (rustls-webpki)

**Accept** at `safe-to-deploy`: tier 1 for ctz-published releases, and for 0.103.17 the existing delta audit,
**once a person approves it** (ADR 0020). As an option, the owner may decide on a tier 2 `trusted` entry for cpu
(user-id from crates.io) with a short end date, which would stop the per-release audits.

## C.7. Remediation (rustls-webpki)

| # | Action | Effort | Reduces | Priority |
|---|---|---|---|---|
| C-R1 | A person reviews and approves the 0.103.16 → 0.103.17 delta audit. | S | Pending-audit status | P1 |
| C-R2 | Owner decision: tier 2 trust for cpu on rustls-webpki (and rustls) with a 1-year end, or keep auditing deltas. | S | Recurring audit load | P3 |
| C-R3 | Keep CRLs and custom verifiers out of Earful. If revocation is ever wanted, re-assess, because that code is where the recent advisories cluster. | – | Attack surface | ongoing |
| C-R4 | Monitoring: cargo-deny/RustSec; re-assess on any path-building or name-validation advisory, or on a publisher change. | S | Late detection | ongoing |

---

## What a flaw in this category can achieve: one table

| Flaw in | Who can trigger it | Best case for attacker | Stopped by |
|---|---|---|---|
| ureq / ureq-proto parsing | HF origin, a cert-holding MitM, or the local proxy (CONNECT reply only) | Stalled or failed install (A1, A2); stuck state on panic (A7) | SHA-256 + size pin; R1–R3 |
| rustls handshake parsing | any on-path attacker | Failed download | – (DoS only) |
| rustls or webpki authentication bypass | any on-path attacker | Impersonate HF → DoS; reach ureq's parser | SHA-256 + size pin (no tampered model) |
| Memory-safety bug (httparse SIMD, aws-lc) | as above | Code execution as the user (theoretical) | Only sandboxing (R6); not covered by the hash pin |
| Malicious release of any of these crates | the publisher or a stolen token | Arbitrary code at build and run time | cargo-vet re-review per bump, publisher-change trigger, pinned `Cargo.lock` |

[judgement] The hash pin makes the integrity story very strong. What is left is availability, which is fixed
cheaply by R1–R3, and the theoretical native-code RCE, which only R6 would contain.

---

## 8. Sources

- Earful (dafrick/herdr-voice, main, shallow clone 2026-12-19):
  - `modules/earful/crates/earful/src/models/download.rs`, `models/mod.rs`, `models/catalogue.rs`;
    `modules/earful/crates/earful/Cargo.toml`, `modules/earful/Cargo.lock`;
    `modules/earful/supply-chain/{config.toml,audits.toml,imports.lock}`;
  - `docs/adrs/0005-security-first.md`; `openspec/changes/add-voice-dictation/design.md` §6;
  - ADR 0020 in PR #31 (`gh pr diff 31 -R dafrick/herdr-voice`).
- Crate sources from crates.io: `ureq/3.6.0`, `ureq-proto/0.7.2`, `ureq/3.1.4` (for the diff
  size), `rustls/0.23.49`, `rustls-webpki/0.103.17`. Git tags: https://github.com/algesten/ureq/tree/3.6.0 and
  https://github.com/algesten/ureq-proto/tree/0.7.2.
- https://github.com/algesten/ureq (CHANGELOG.md, workflows), https://github.com/algesten/ureq-proto (`fuzz/`)
- https://github.com/rustls/rustls (SECURITY.md), https://github.com/rustls/webpki
- crates.io API: `https://crates.io/api/v1/crates/{ureq,ureq-proto,rustls,rustls-webpki,reqwest,hyper,attohttpc,minreq,curl}`
  (owners, versions, reverse_dependencies)
- RustSec advisory DB: https://github.com/rustsec/advisory-db (`crates/rustls`, `crates/rustls-webpki`,
  `crates/http`, `crates/hyper`)
- GitHub advisories: `gh api /advisories?ecosystem=rust&affects=<crate>`
- OpenSSF Scorecard: https://api.securityscorecards.dev/projects/github.com/algesten/ureq
- OSS-Fuzz: https://github.com/google/oss-fuzz/tree/master/projects/rustls
- Imported vet sets: https://raw.githubusercontent.com/bytecodealliance/wasmtime/main/supply-chain/audits.toml,
  https://raw.githubusercontent.com/mozilla/supply-chain/main/audits.toml

## Decision

- **Status:** Pending: the owner's review.
- **By:** —
- **Date:** —
- **Conditions:** —
- **Comments:** —

### Records decided on their own

The owner decided these records on their own; the report above stays pending:

- **Approved** by @dafrick on 2026-12-19: `audits.ureq-proto` 0.5.3 -> 0.7.2, `audits.rustls-webpki` 0.103.16 -> 0.103.17.
- `audits.ureq` 3.6.0: **approved** by @dafrick on 2026-12-19; its notes in `audits.toml` hold the audit and its
  conditions.

## Audit notes

The notes of the approved audits, as the agent wrote them; `audits.toml` keeps only a summary of each.

- **ureq-proto 0.5.3 -> 0.7.2** (`safe-to-deploy`): Both versions #![forbid(unsafe_code)], no build.rs, no I/O
  (sans-IO state machine). Read every changed line of src outside test/ on the client path (about 2.2k of the 4.3k
  diff lines): strict RFC 9110/9112 Content-Length parsing (digits only, list values must agree); TE+CL conflict
  rejected on requests; status codes below 100 now an error instead of a panic; invalid header names rejected; 1xx
  responses consumed; Connection tokens matched case-insensitively; close_reason is an ArrayVec of 6 and a client
  pushes at most 5. The server/ module (feature server, not enabled by ureq) was only skimmed for panics.
- **rustls-webpki 0.103.16 -> 0.103.17** (`safe-to-deploy`): Read the whole diff (448 lines): a new sct module, a
  bounds-checked SCT list parser on untrusted::Reader with no unsafe, panics or allocation outside tests. The
  certificate parser now records the SCT extension (OID 1.3.6.1.4.1.11129.2.4.2, encoding checked) once as an OCTET
  STRING and rejects duplicates (stricter, fails closed). New spki_for_anchor / issuer_spki accessors. No change to
  path building, signature verification, name constraints or revocation.
