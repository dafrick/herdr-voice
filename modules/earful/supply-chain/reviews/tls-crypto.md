# Review: TLS crypto (aws-lc-rs, aws-lc-sys)

- **Covers:** aws-lc-rs 1.20.0, aws-lc-sys 0.48.0, and AWS-LC v5.16.0 bundled in it.
- **Records:** `audits.toml`: `trusted.aws-lc-rs` (tier 2), `aws-lc-sys` 0.48.0 (approved).
- **Report:** an AI agent's deep audit, dated 2026-12-19. It is not a person's attestation; the decision at the end says what the owner decided.
- **Re-review by:** 2027-06-19 (governance included, even if no version changes), and on any trigger in the [procedure](../README.md#when-to-come-back).

Snapshot date for all figures: 2026-12-19. **[fact]** marks something I checked directly (a command, a diff, a line of code). **[judgement]** marks my assessment.

## 1. Summary

- **Rating: Medium overall.** An exploitable bug is unlikely, but one would be serious: a memory bug in AWS-LC's C or assembly that an on-path attacker can reach before authentication would give code execution in the Earful service, the process that holds the microphone and the transcripts.
- **Recommendation: accept with conditions.** Keep aws-lc-rs as the provider. None of the alternatives meets ADR 0005's post-quantum requirement with less risk.
- **The release matches the sources.** The bundled AWS-LC is byte-identical to the upstream tag v5.16.0, and both crates are byte-identical to the git tag v1.20.0. Only Windows-only binaries ship in the crate.
- **Most urgent fix: the build can silently link a different AWS-LC.** aws-lc-sys auto-detects a system AWS-LC, version 4.2.0 or later, through `OPENSSL_DIR` or pkg-config. Earful never turns this off, so pin the build to the bundled source with `AWS_LC_SYS_USE_SYSTEM=0`.
- **Two records need correcting.** An Nov 2026 aws-lc-rs memory-safety advisory is not in RustSec, so `deps-check` cannot see it. The claim that AWS-LC is "fuzzed continuously (OSS-Fuzz)" is wrong.
- **cargo-vet criteria if approved:** `safe-to-deploy` for both crates.

## 2. How Earful uses it

**[fact]** The features come from `cargo tree -e features --target x86_64-unknown-linux-gnu` on the locked tree.

- **Feature chain:**
  - Earful asks for `rustls` 0.23.49 with `default-features = false, features = ["aws-lc-rs", "prefer-post-quantum", "std"]`. It asks for `ureq` 3.6.0 with `features = ["rustls"]`.
  - ureq's `rustls` feature also turns on `rustls/aws-lc-rs`, `logging` and `tls12`.
  - `rustls/aws_lc_rs` turns on `aws-lc-rs/aws-lc-sys` and `aws-lc-rs/prebuilt-nasm`. `prebuilt-nasm` only matters on Windows.
  - `rustls-webpki/aws-lc-rs` is also on.
- **ring is not built.** `ring` 0.17.14 appears in `Cargo.lock` (as an optional dependency of rustls-webpki), but `cargo tree -i ring` is empty.
- **One call site: `modules/earful/crates/earful/src/models/download.rs`.**
  - `crypto_provider()` (lines 111–119) builds `rustls::crypto::aws_lc_rs::default_provider()` and keeps only the TLS 1.3 cipher suites.
  - The default key-exchange groups stay: X25519MLKEM768 first, then secp384r1, X25519 and secp256r1.
  - `agent()` (lines 203–222) sets the Mozilla roots (`webpki-roots`), `https_only` and timeouts. It sets no redirects in ureq; Earful follows redirects itself and checks every host.
  - Nothing else in Earful touches aws-lc-rs. SHA-256 comes from RustCrypto `sha2`, and random numbers come from `getrandom`.
- **What input reaches the crate:**
  - **The network only.** These are TLS handshakes and records from `huggingface.co`, `*.hf.co` or `cdn-lfs*.huggingface.co`. They can also come from an HTTP or HTTPS CONNECT proxy taken from the environment; an `https://` proxy is a second TLS connection through the same provider.
  - **Who controls it.** Before authentication, any on-path attacker controls it: public Wi-Fi, DNS spoofing, or a hostile proxy. After authentication, Hugging Face or its CDN does.
- **When:** only during a model download. That is a user-started, one-time install (`models.install`), run on a thread inside the long-running service process.
- **What protects the model file even if TLS fails:** **[fact]** Every file is checked against a SHA-256 compiled into the binary (design 6), so a broken TLS layer cannot deliver a tampered model. What TLS alone protects is privacy (which model is fetched) and availability. A memory bug in the TLS stack is different: it runs before the hash check and inside the service.

## 3. Governance

| Signal | aws-lc-rs / aws-lc-sys (crates) | AWS-LC (upstream C library) |
| --- | --- | --- |
| crates.io owners | `justsmth`, `skmcgrail`, `crypto-alg`, team `github:aws:aws-lc-rs-team` **[fact]** | n/a |
| Who publishes | `justsmth` published every release of both crates since January 2026 (aws-lc-sys 0.36.0 to 0.48.0; aws-lc-rs 1.16.0 to 1.20.0). No trusted publishing (`trustpub_data: null`) **[fact]** | Releases are cut by AWS staff (v5.16.0 by `prasden`, 2026-12-08) **[fact]** |
| Commit activity over the last 12 months | aws-lc-rs: `justsmth` made 169 of about 212 commits; next is dependabot with 19 **[fact]** | aws-lc: many contributors (`justsmth` 214, WillChilds-Klein 55, torben-hansen 53, prasden 38, …) **[fact]** |
| Bus factor | **Low**: one engineer does almost all the Rust work and every publish **[judgement]** | High: an AWS team, plus inherited BoringSSL authorship **[judgement]** |
| Organisation | AWS cryptography team (aws/aws-lc-rs) | AWS; forked from BoringSSL in 2020 and still merges from it |
| Release practice | v1.20.0 is an annotated tag, **unsigned**. The commit is GitHub-verified (a web merge). No GitHub release assets, no provenance. Crate checksums match `Cargo.lock` **[fact]** | v5.16.0 is a lightweight tag on a GitHub-verified commit **[fact]** |
| Source vs package | All 114 files of aws-lc-rs and all 83 non-submodule files of aws-lc-sys are identical to git tag v1.20.0 (`e322e42`). The `aws-lc` submodule there is `aadfbaa`, which is exactly AWS-LC tag v5.16.0 **[fact]** | All 2,016 files bundled in `aws-lc-sys/aws-lc/` are byte-identical to v5.16.0 **[fact]** |
| CI | 18 workflows, including cross-compilation, zig (`cargo-zigbuild`, which Earful's release uses), FIPS, system-library tests and bindings generation **[fact]** | CodeBuild CI with sanitizers, Valgrind, fuzzing and formal-verification jobs (`tests/ci/`) **[fact]** |
| Security policy and contact | No `SECURITY.md`; `CONTRIBUTING.md` points to the AWS vulnerability reporting page / aws-security@amazon.com. GitHub private reporting is off **[fact]** | `SECURITY.md` with HackerOne (AWS VDP) and email, plus a written threat model **[fact]** |
| Advisories (RustSec) | aws-lc-sys: RUSTSEC-2026-0044 to 0048 (X.509 name constraints, AES-CCM timing, 2× PKCS7_verify, CRL scope). Patched in 0.38.0 / 0.39.0, released the same day each advisory was published. aws-lc-rs: none in RustSec **[fact]** | Same issues |
| Advisories (GitHub, repo level only) | **GHSA-xv35-xp83-5wrf** (CVE-2026-134056, CWE-787, an out-of-bounds write in aws-lc-rs's own `StreamingDecryptingKey` for CBC/ECB PKCS#7). Fixed in aws-lc-rs 1.17.4 / 1.18.1 and aws-lc-sys 0.45.0 on 2026-09-01; disclosed 2026-11-23. **It is not in RustSec, and the global GitHub advisory DB returns 404 for it** **[fact]** | 6 repo advisories, all from 2026: the 5 above plus the November one **[fact]** |
| Reachable by Earful? | None of these: Earful uses no X.509/PKCS7/CRL code from AWS-LC, no AES-CCM and no streaming block-cipher API **[fact, from the call graph in section 4]** | — |
| Open soundness issues | No open aws-lc-rs issues matching "unsound" or "undefined behavior" **[fact]** | 8 open issues match crash/overflow/segfault. Relevant to Earful: #3967 (2026-12-17), wrong CFI in the x86_64 `sha3_keccak4_f1600` assembly, which crashes DWARF unwinders. This code is compiled into Earful's x86_64 build, and ML-KEM uses Keccak **[fact]**. Effect: low, only when something unwinds through it, such as a profiler **[judgement]** |
| Adoption | aws-lc-rs: 387M downloads in total, 158M in the last 90 days; it is rustls's default provider **[fact]** | Used across AWS (s2n-tls, SDKs) |
| Fuzzing | **No fuzz targets in aws-lc-rs**. rustls's OSS-Fuzz targets use a fake `rustls-fuzzing-provider`, so they never exercise aws-lc-rs **[fact]** | **Not in OSS-Fuzz**: there is no `projects/aws-lc`, and cryptofuzz on OSS-Fuzz builds BoringSSL, not AWS-LC **[fact]**. AWS-LC runs its own libFuzzer+ASan targets (61 entries in `fuzz/`, including `spki`, `bn_mod_exp`, `cert`, `client`) and cryptofuzz in CodeBuild, with a persistent corpus on EFS **[fact]** |
| Formal verification | — | s2n-bignum (HOL Light) for big-number and elliptic-curve assembly (X25519, P-256/384/521 field operations; compiled into Earful's x86_64 build); mlkem-native for ML-KEM; SAW proofs of some primitives (aws-lc-verification). Which builds and flags the proofs cover was not re-checked here **[fact for the presence of the code; scope not verified]** |
| FIPS | FIPS applies only to aws-lc-fips-sys, not to aws-lc-sys **[fact]** | FIPS 140-3 certificates #4631, #4816, #5146, #5298, #5314, #5429, #5595, #5596 (listed in `crypto/fipsmodule/FIPS.md`). They cover the **AWS-LC-FIPS branches built in FIPS mode, not mainline v5.16.0 as aws-lc-sys builds it** **[fact]** |
| OpenSSF Scorecard | No scorecard: the API returns 404 for aws/aws-lc-rs **[fact]** | 404 for aws/aws-lc **[fact]** |

**Notes**

- **AWS's process is strong upstream but thinner on the Rust side.**
  - **Upstream:** **[judgement]** AWS-LC's process is strong for a C library: coordinated disclosure, advisories with CVEs, sanitizer and fuzzing CI, and partial proofs.
  - **On the Rust side:** **[judgement]** one engineer, manual publishing, unsigned tags, no fuzzing, and no RustSec entry for the one advisory that was about the Rust wrapper itself.
  - **Time to fix is good, but disclosure lagged.** The fix shipped 12 weeks before the advisory: silent fix first, then disclosure.
- **Relation to BoringSSL.** **[fact]** AWS-LC is "based on code from the Google BoringSSL project" (README). It keeps BoringSSL's CBS/CBB parsers and EVP layer, and it adds FIPS, post-quantum algorithms (ML-KEM, ML-DSA) and OpenSSL-compatibility APIs (X.509, PKCS7, OCSP). Every AWS-LC CVE of 2026 is in those added compatibility layers, none in the primitives that TLS uses. **[judgement]** BoringSSL's OSS-Fuzz coverage helps the shared code only as far as AWS-LC keeps merging BoringSSL fixes.
- **Three existing claims need correcting:**
  - **[fact]** Design 6 says AWS-LC "is fuzzed continuously (OSS-Fuzz)". That is wrong.
  - **[fact]** The aws-lc-sys exemption note says "AWS_LC_SYS_* variables can redirect to a system AWS-LC". That understates it: detection is on by default (Finding F1).
  - **[fact]** The aws-lc-rs note says "No RustSec advisories". True, but it misses GHSA-xv35-xp83-5wrf.

## 4. Code review

### Scope and depth

- **Mechanically verified, in full:**
  - The bundled AWS-LC tree (2,016 files, about 1.6M lines of C, headers and assembly for every platform) against a fresh `git clone --branch v5.16.0` of aws/aws-lc: 0 missing, 0 different.
  - aws-lc-rs 1.20.0 and the aws-lc-sys 0.48.0 builder, bindings, headers and prebuilt objects against `aws/aws-lc-rs@e322e42` (tag v1.20.0): 0 different, and `Cargo.toml.orig` identical.
  - The feature tree with `cargo tree`.
  - With a short compare script (not in the repo; remediation R6 asks for one).
- **Read in full:**
  - aws-lc-sys `builder/main.rs`: `get_builder`, `initialize` and the bindgen and system checks (lines 802–1065).
  - `builder/system_detect.rs`, all 198 lines.
  - The parts of `builder/system_library.rs` for the version floor and link directives.
  - From `builder/cc_builder.rs`: `check_dependencies`, the compiler checks and the GCC memcmp probe.
  - aws-lc-rs: `build.rs`, `ptr.rs`, `cbs.rs`, and in `agreement.rs` `agree` and `ParsedPublicKey::new`.
  - aws-lc-rs: the EC public-key parsers in `ec/encoding.rs`, `validate_ec_evp_key`, and ECDSA verify.
  - aws-lc-rs `evp_pkey.rs`: parse, verify, agree and clone.
  - aws-lc-rs: RSA verify and public-key parsing, `aead/unbound_key.rs` open, and `kem.rs` decapsulate.
  - rustls 0.23.49: the aws-lc-rs provider's key-exchange glue (`ring/kx.rs`, which the aws-lc provider includes), and `pq/mlkem.rs` and `hybrid.rs` (the share split).
  - rustls-webpki 0.103.17: `aws_lc_rs_algs.rs` `verify_signature`, `verify_cert.rs` `check_signed_chain`, and `PathIter`.
- **Counted, not all read:**
  - aws-lc-rs has 35,479 Rust lines with 395 lines containing `unsafe`. About 232 of them are in the modules a rustls client reaches.
  - I read the unsafe sites on the paths that carry attacker data (about 60), listed above. The rest of the reached modules (hmac, digest, hkdf internals, aead_ctx init) I only sampled.
  - The other modules are not reached by Earful and were not read: cipher/streaming, RSA encryption, key wrap, CMAC, ML-DSA, and others.
- **Not read:**
  - The AWS-LC C and assembly: none of it. This is not an audit of AWS-LC.
  - The 56k lines of pregenerated bindings (`src/x86_64_unknown_linux_gnu_crypto.rs` and the aarch64 one). They were only checked to be bindgen output: 2,694 `extern` blocks, constants and structs, and `link_name = "aws_lc_0_48_0_*"`. They were not regenerated.
  - `cmake_builder.rs`, `nasm_builder.rs` and the FIPS paths.
  - The 26 `builder/prebuilt-nasm/*.obj` files (Windows only).
  - Whether the perlasm-generated assembly in `generated-src/` matches its `.pl` sources. It matches the upstream tag byte for byte, so this is upstream's responsibility.

### Build (aws-lc-sys)

**[fact]**

- **On Earful's targets it is a plain C build.** Earful's targets are `x86_64`/`aarch64-unknown-linux-gnu`; the release adds `.2.35` through cargo-zigbuild. On them, `initialize` sets `PREGENERATED` and `get_builder` picks `CcBuilder`.
  - It compiles 257 portable C files plus the per-architecture assembly with the `cc` crate. On x86_64 that is 137 `.S` files, about 329k lines including s2n-bignum. `crypto/fipsmodule/bcm.c` pulls in another 117 files (53k lines).
  - In all, about 140k lines of C and 330k of assembly are compiled. The 1.6M figure counts every platform's assembly.
  - No libssl is built, so AWS-LC's TLS code is not compiled.
  - It links statically, with symbols prefixed `aws_lc_0_48_0_`. Earful's release is linked by zig.
- **Build tools needed:** a C compiler. CMake is needed only for the FIPS build, sanitizers, `NO_ASM`, unknown targets, or `AWS_LC_SYS_CMAKE_BUILDER=1`. Go is needed only for FIPS, NASM only on Windows (or the prebuilt objects there), and Perl only with `AWS_LC_SYS_NO_PREGENERATED_SRC`. bindgen is needed only with the `bindgen` feature or targets without pregenerated bindings.
- **What the build script runs:** compiler feature probes (compile only), and on GCC a memcmp-miscompilation probe that it compiles **and runs** on the build host (`cc_builder.rs:843–955`). It also runs `cmake --version`/`nasm -version` probes on fallback paths, and pkg-config (see F1). No network access.
- **Environment it reads:** about 25 `AWS_LC_SYS_*` variables (`main.rs:950–990`), plus `OPENSSL_DIR`, `OPENSSL_INCLUDE_DIR`, `OPENSSL_LIB_DIR`, `PKG_CONFIG_*`, `CC`/`CFLAGS` and `AWS_LC_SYS_CFLAGS`/`AWS_LC_SYS_CC`. `AWS_LC_SYS_INCLUDES` adds include directories that can shadow headers.

### Is aws-lc-rs a binding that "does not parse network input itself"?

ADR 0020 (PR #31) accepts aws-lc-rs at tier 2 because "it passes TLS data to AWS-LC without parsing it itself". Below is every path by which a rustls 0.23 client with this provider hands bytes from the network to aws-lc-rs. **[fact]** for the call chains; **[judgement]** for the conclusion.

| # | rustls / webpki path | aws-lc-rs entry | AWS-LC code reached | Input controlled by | Before authentication? |
| --- | --- | --- | --- | --- | --- |
| 1 | ServerHello key share, X25519MLKEM768: `pq/hybrid.rs:178–183` checks the exact length (1088 + 32) and splits it | `kem::DecapsulationKey::decapsulate` (`kem.rs:325`); `agreement::agree_ephemeral` for the X25519 half | `EVP_PKEY_decapsulate` (mlkem-native); for X25519, first `EVP_parse_public_key` (a DER parser), then `EVP_PKEY_new_raw_public_key`, then `EVP_PKEY_derive` | on-path attacker | yes |
| 2 | X25519 / P-384 / P-256 key share (default groups; a HelloRetryRequest can steer the client to them): `ring/kx.rs:92,111–116` checks `len == 32` or a leading `0x04` | `ParsedPublicKey::new` (`agreement.rs:747–800`) | `EVP_parse_public_key`, then `EC_POINT_oct2point` and `EC_KEY_check_key` (checks the point is on the curve), then ECDH | on-path attacker | yes |
| 3 | Every encrypted record: handshake records (keys derived from the attacker's own key share) and application data (every byte of each model) | `UnboundKey::open_within` (`aead/unbound_key.rs:55–81`) via `tls13.rs:275,339` | `EVP_AEAD_CTX_open`: AES-GCM (assembly) / ChaCha20-Poly1305 | on-path attacker, then the server | yes (handshake records) |
| 4 | Transcript hash and key schedule | `digest`, `hmac`, `hkdf` | SHA-256/384, HMAC, HKDF over the handshake bytes the attacker chose | on-path attacker | yes |
| 5 | Certificate chain: webpki parses X.509 in Rust, then for each signature calls `verify_signature` (`aws_lc_rs_algs.rs:24–49`), which allows EC keys starting with `0x02/0x03/0x04` | `signature::UnparsedPublicKey::verify` → `parse_ec_public_key` / `parse_rsa_public_key`, then `EvpPkey::verify` (`evp_pkey.rs:439–487`); the RSA size range is checked before verifying (`rsa/signature.rs:733`) | `EVP_DigestVerify`: the ECDSA DER signature parser, RSA PKCS#1 v1.5 / PSS padding checks, and the hash of the TBS certificate | on-path attacker (signature and message bytes). **Public keys are always authenticated**: `check_signed_chain` starts from the trust anchor's key and walks downward (`verify_cert.rs:161–187`, `PathIter` 905–920); at most 100 signatures | yes (signature bytes) |
| 6 | TLS 1.3 CertificateVerify | same as 5, with the leaf's key | same as 5 | the server, or an attacker with a valid certificate | after the chain check |

**Conclusion [judgement]:**

- **What holds.** aws-lc-rs does not parse protocol structures: rustls parses TLS and webpki parses X.509, both in safe Rust.
- **What does not hold: it handles attacker data.** aws-lc-rs carries every cryptographic input an unauthenticated attacker can choose, and the C beneath it parses some of that: DER SubjectPublicKeyInfo, EC points, ECDSA DER signatures, ML-KEM ciphertexts.
- **It has some logic of its own:**
  - It decides formats itself: it tries SPKI DER, then raw bytes, then SEC1 (`agreement.rs:753–790`, `ec/encoding.rs:270–271`, `rsa/key.rs:533`).
  - It does the length arithmetic for every AEAD call.
- **That logic has failed before.** The November 2026 advisory was an out-of-bounds write in exactly this kind of length logic, in a module Earful does not use.
- **So:** tier 2 is defensible under ADR 0020's binding clause, but only if the snapshot is worded narrowly. Most of the assurance rests on AWS-LC's primitives, which is where it belongs.

### Findings

| ID | Where | Severity | Reached by Earful? | Finding |
| --- | --- | --- | --- | --- |
| F1 | aws-lc-sys `builder/main.rs:834–851`, `builder/system_detect.rs:47,54–96,157–195`, `builder/system_library.rs:522` | **Medium** (build integrity) | Every build, unless `AWS_LC_SYS_USE_SYSTEM=0` is set; Earful never sets it | **A system AWS-LC is auto-detected and linked by default.** Unless `AWS_LC_SYS_USE_SYSTEM=0`, the build script tries `OPENSSL_DIR`, then `OPENSSL_INCLUDE_DIR`/`OPENSSL_LIB_DIR`, then pkg-config modules `openssl`, `aws-lc`, `libcrypto` and `libcrypto-awslc`. It links the first install whose `base.h` says AWS-LC ≥ **4.2.0**, possibly as a shared library, with only a `cargo:warning`. The rest of this audit (source match with v5.16.0, static link) then no longer describes the binary. **Earful's setup:** `nix/earful.nix:91` (`dontCargoUseSystemLibs`) correctly stops nixpkgs from *forcing* `USE_SYSTEM=1` (checked in the pinned nixpkgs, `cargo-setup-hook.sh:94–162`), but detection still runs. `scripts/release.ts:111–114` (`buildSteering`) strips `CMAKE`/`GGML`/`WHISPER`/`*FLAGS` but not `AWS_LC_SYS_*` or `OPENSSL_*`. Today the Nix sandbox and the dev shell most likely have no AWS-LC on the pkg-config path, so detection falls through to the source build. I did not confirm this from a build log, because building was out of scope. |
| F2 | Supply chain | Medium (governance) | — | **The advisory feed has a gap.** GHSA-xv35-xp83-5wrf (an out-of-bounds write in aws-lc-rs) exists only as a repo-level GitHub advisory. `deps-check` (cargo-deny on RustSec) cannot see that kind. Earful's versions are patched, and the bug was in `cipher::streaming`, which Earful does not reach. |
| F3 | Releases | Low–Medium (governance) | — | **Publishing rests on one person.** One person publishes every release by hand: no trusted publishing, unsigned tags, no provenance. The 9.8 MB crate carries 56k lines of generated bindings and 26 binary `.obj` files that no outside party reproduces. A compromised publisher token would get through ADR 0020's tier 2. The byte comparison against git (done here) is the main check, and it passes for 1.20.0 / 0.48.0. |
| F4 | `agreement.rs:753–790` | Low (hardening) | Yes (paths 1 and 2) | **Key shares accept more formats than TLS allows.** `ParsedPublicKey::new` tries each peer key share first as a DER SubjectPublicKeyInfo, then as raw bytes or SEC1 (compressed and "hybrid" points included). rustls enforces RFC 8446's encodings first (length 32, or a leading `0x04`), so none of this leniency is reachable in Earful. It does mean attacker bytes always go through AWS-LC's SPKI DER parser first, which is bounded and fuzzed upstream (`fuzz/spki.cc`). |
| F5 | `ec/encoding.rs:270–271` | Info | Yes (path 5) | `parse_rfc5280_public_key(...).or(parse_sec1_public_point(...))` evaluates both parsers every time (`or`, not `or_else`). Wasted work only. |
| F6 | `aead/unbound_key.rs:371` | Info | Yes (path 3) | `in_out.len() - tag_len` is unchecked, but every caller has already checked it with `checked_sub` (`open_within`, lines 63–66). It is safe now but brittle if a new caller appears. |
| F7 | `cbs.rs:9–13` | Info | Yes | `build_CBS` returns a `CBS` holding a raw pointer with no lifetime tie to `data`. Every current use is local and sound; this is a pattern to watch. |
| F8 | `kem.rs:327` | Info | Yes (path 1) | The ML-KEM shared secret is built in a plain `Vec` and moved into a `SharedSecret` that is zeroed on drop. No copy is left behind while the lengths are equal, which they always are. `agree()` uses `Zeroizing` for the same job (`evp_pkey.rs:525–551`). |
| F9 | `Send`/`Sync` impls (47 in total; on reached paths `AeadCtx`, `DecapsulationKey`, `ParsedPublicKey`, `PrivateKey`, `hmac::Key`) | Info | Yes | These rely on AWS-LC objects being read-only during use and on atomic reference counts. Each operation creates a fresh `EVP_PKEY_CTX`, and every Earful connection is on one thread. No issue found. |
| F10 | AWS-LC #3967 (upstream) | Low | x86_64 build | Wrong CFI in the x86_64 `sha3_keccak4_f1600` assembly can crash a DWARF unwinder (a profiler or crash reporter) that interrupts it. Watch for the fix in the next aws-lc-sys. |

**Positive checks [fact]:**

- Peer EC points pass `EC_KEY_check_key`, so invalid-curve points are rejected (`ec.rs:65–85`).
- RSA keys pass `RSA_check_key`, and the modulus size is checked before verifying.
- The AEAD `open` functions check lengths with checked arithmetic and the per-nonce limit.
- The raw-pointer wrappers (`LcPtr` and `DetachableLcPtr`) free memory in `Drop` and are `detach()`ed only after C has taken ownership (`ec/encoding.rs:69–75`).
- The aws-lc-rs `build.rs` only sets cfgs and forwards `DEP_*` metadata. Its "testing functions" switch panics outside dev, debug and test profiles.
- No file, network, process or environment access in aws-lc-rs at run time.

## 5. Risk assessment

- **Likelihood: low.** **[judgement]**
  - The reachable C is the most-studied part of any TLS library: ECDH, ML-KEM, AES-GCM/ChaCha20-Poly1305, SHA-2/HKDF, and ECDSA/RSA verification with authenticated keys.
  - Parts of it are formally proven (s2n-bignum curve arithmetic, mlkem-native).
  - All parsing at the protocol level is in safe Rust (rustls and webpki).
  - Downloads are rare, started by the user, and to fixed hosts.
  - AWS-LC's 2026 CVEs were all in code Earful does not reach.
  - The build-integrity risk (F1) is low as things stand, but nothing in the repo enforces it.
- **Impact: high for a memory-safety bug, low for anything else.** **[judgement]**
  - A memory bug an on-path attacker can trigger during the handshake would mean code execution inside the Earful service. That process captures audio and holds transcripts and history, so it could leak audio or text.
  - A logic bug in TLS cannot tamper with a model, because of the pinned SHA-256. At worst it exposes which model is fetched, or makes the download fail.
  - A crash ends the download, and possibly the service, which is then restarted on demand.
- **Overall: Medium.** The chance is low, but because the code runs before authentication and inside the service process, a single bug would be severe. The cheapest ways to lower the rating are to pin the build to the audited source (F1), trim the C reachable before authentication (fewer key-exchange groups), and isolate downloads in a separate process.

## 6. Recommendation

**Accept with conditions.**

- **Conditions:**
  1. Pin the build to the bundled AWS-LC: `AWS_LC_SYS_USE_SYSTEM=0` everywhere Earful is built (remediation R1).
  2. Watch the GitHub repo advisories of aws/aws-lc-rs and aws/aws-lc, not only RustSec (R2).
  3. Correct the records (R3):
     - design 6: remove the OSS-Fuzz claim;
     - the two exemption notes: system detection, and GHSA-xv35;
     - the ADR 0020 snapshot: "parses no protocol structures; passes attacker-chosen key shares, signatures and ciphertexts to AWS-LC".
- **Tiers:**
  - aws-lc-rs at tier 2, with the reached modules and unsafe sites listed in section 4 recorded as what was reviewed.
  - aws-lc-sys at tier 3: an AI-agent audit, pending human review, of the Rust, the build script and the packaging, with the byte-for-byte source match from this report.
  - AWS-LC as a tier 1 upstream, on accurate evidence: partial proofs, AWS's CI fuzzing (not OSS-Fuzz), and FIPS validation of its FIPS branches, not of this build.
- **cargo-vet criteria:** `safe-to-deploy` for aws-lc-rs 1.20.0 and aws-lc-sys 0.48.0.
- **Why not replace it.** **[judgement]** This compares the other providers on Earful's needs: TLS 1.3 client, hybrid post-quantum key exchange (ADR 0005), a static Linux build for the baseline x86-64 CPU and for aarch64.

| Option | Unsafe / C surface | Build | Governance | Fit for Earful |
| --- | --- | --- | --- | --- |
| **rustls + aws-lc-rs (current)** | 395 unsafe lines (Rust); about 140k lines of C plus 330k of assembly compiled on x86_64 | `cc` only on Linux; CMake/Go only for FIPS | AWS team upstream; one main maintainer for the Rust; no fuzzing of the wrapper | Meets every requirement, including X25519MLKEM768 |
| rustls + ring 0.17.14 | 230 unsafe lines, 24.7k Rust lines; 31k lines of C plus 156k of pregenerated assembly (every platform; 106 files, some prebuilt `.o` for Windows) | `cc` only | One owner (briansmith); the rustls team has access; last release 2025-03-11; RUSTSEC-2025-0009 (DoS) | **No ML-KEM**, so it fails ADR 0005. Adding RustCrypto `ml-kem` as a custom key-exchange group would be our own security glue, which ADR 0005 forbids. Smaller C surface, otherwise similar |
| rustls + aws-lc-rs `fips` (aws-lc-fips-sys) | Same, as a FIPS branch | Needs CMake, Go and bindgen | Covered by a FIPS certificate | No security gain for Earful; more build complexity |
| rustls-graviola 0.4.6 | Rust plus formally proven s2n-bignum assembly; has X25519MLKEM768 | Pure Rust plus assembly | One maintainer (ctz); about 0.8M downloads in 90 days; young | **x86_64 requires AVX2/ADX/BMI2**, which conflicts with Earful's baseline build without AVX. Worth watching |
| rustls-rustcrypto | Pure Rust | Simple | No stable release yet | Not production-ready |
| rustls-symcrypt / rustls-openssl | System SymCrypt / OpenSSL 3 | Dynamic system library | Microsoft / one maintainer; small adoption | A system library breaks the self-contained glibc-2.35 release; post-quantum depends on the distribution's OpenSSL version (3.5+) |
| native-tls (OpenSSL) | Replaces rustls: the TLS state machine **and** X.509 parsing move into C | Dynamic libssl, versions vary by distribution | Mature, many CVEs over time | **Worse**: it moves protocol parsing of network input from safe Rust into C; post-quantum not guaranteed |

## 7. Remediation

| # | Action | Effort | Reduces | Priority |
| --- | --- | --- | --- | --- |
| R1 | Set `AWS_LC_SYS_USE_SYSTEM = "0"` in `.cargo/config.toml` `[env]`. Also set it explicitly in `scripts/release.ts` `buildEnv`, because `[env]` does not override a variable that is already set, and in `nix/earful.nix` `env`. Add `/^AWS_LC_(FIPS_)?SYS_/` and `/^OPENSSL_(DIR\|INCLUDE_DIR\|LIB_DIR)/` to `buildSteering`. Keep `PKG_CONFIG_PATH`, which alsa-sys needs. With `USE_SYSTEM=0`, a stray `AWS_LC_SYS_SYSTEM_DIR` makes the build fail instead of linking (`main.rs:815–821`). Optionally fail CI if the build output contains `Auto-detected system-installed AWS-LC`. | S | F1: the binary is guaranteed to contain the audited v5.16.0 source, statically linked | **P1** |
| R2 | Add a weekly check (or a `deps-check` step) that lists `gh api repos/aws/aws-lc-rs/security-advisories` and `repos/aws/aws-lc/security-advisories` and fails on any advisory affecting a locked version. Draft a RustSec advisory-db PR for GHSA-xv35-xp83-5wrf (packages aws-lc-rs and aws-lc-sys; patched `>= 1.17.4, < 1.18.0` or `>= 1.18.1` for aws-lc-rs, `>= 0.45.0` for aws-lc-sys; CWE-787). | S | F2: blind spot in advisories | **P1** |
| R3 | Correct the records: design 6 (OSS-Fuzz → "AWS's own libFuzzer/cryptofuzz CI; BoringSSL, its origin, is on OSS-Fuzz"), the two exemption notes, the ADR 0020 snapshot wording, and the tier 1 evidence for AWS-LC (FIPS covers the FIPS branches, proofs are partial). | S | Decisions made on wrong evidence | **P1** |
| R4 | In `crypto_provider()`, keep only `X25519MLKEM768` and `X25519` in `kx_groups`. Test the handshake against `huggingface.co` and `us.aws.cdn.hf.co` first; both are expected to support X25519. | S | The pre-authentication C surface: no P-256/P-384 point decoding or ECDH (path 2) | P2 |
| R5 | Run each model download in a child process (Earful re-execs itself with a hidden subcommand). The child does DNS, TLS and HTTP and writes the bytes to a pipe or a single pre-opened `.partial` file descriptor, confined with seccomp (sockets, read, write, exit; no `execve`, no `open`) and Landlock (no file access). The parent checks size and SHA-256 as today. | M | Impact of any memory bug in AWS-LC, aws-lc-rs, rustls or ureq: limited to the download, not the microphone, transcripts or keyring | P2 |
| R6 | Record aws-lc-sys as a tier 3 AI-agent audit (pending human review) and aws-lc-rs as tier 2 with the scope listed in section 4. Add the compare script to the repo and run it on every bump: crate against git tag, submodule commit against the AWS-LC release tag, bundled tree against the tag. | M | Keeps the source-match evidence current; turns the exemptions into tiers | P2 |
| R7 | On an idle machine or in CI, regenerate the x86_64 and aarch64 Linux bindings with bindgen 0.73 from the v5.16.0 headers (`AWS_LC_SYS_PREGENERATING_BINDINGS=1` in a clean checkout) and diff them against the shipped `src/*_crypto.rs`. | M | F3: a wrong struct layout or signature in the generated FFI | P3 |
| R8 | Upstream issue drafts (none filed). (a) aws-lc-rs: adopt crates.io trusted publishing, signed tags, a `SECURITY.md` and GitHub private reporting. (b) aws-lc-sys: make system auto-detection opt-in, or require the exact bundled version and say so loudly. (c) aws-lc-rs: add cargo-fuzz targets for the wrapper (AEAD in place, streaming ciphers, key parsing); the GHSA-xv35 bug was exactly this kind of length logic. (d) AWS-LC: join OSS-Fuzz (it already has 61 libFuzzer targets). (e) aws-lc-rs: give `agreement::UnparsedPublicKey` a strict-format constructor for protocol use (F4). | S each to draft | F2–F4, and the bus factor over time | P3 |
| R9 | Re-audit triggers: any aws-lc-sys bump (rerun R6 and check the new AWS-LC tag's advisories); a change of crates.io owner or publisher; any new GHSA in either repo; rustls changing its provider defaults or Earful turning on `fips` or `bindgen`; a Windows release (the prebuilt `.obj` files then matter); and the fix for AWS-LC #3967. | S | Unnoticed drift | P3 |

## 8. Sources

- Crates: https://crates.io/crates/aws-lc-rs/1.20.0, https://crates.io/crates/aws-lc-sys/0.48.0 (API: `/api/v1/crates/<name>/<version>`, `/owners`, `/versions`)
- aws-lc-rs tag v1.20.0: https://github.com/aws/aws-lc-rs/tree/v1.20.0 (commit `e322e42f8a70793b80699be5cfba8addb5ab66f1`, submodule `aws-lc-sys/aws-lc` → `aadfbaa4c5d9ca44715cba9848157354c56c21bb`)
- AWS-LC v5.16.0: https://github.com/aws/aws-lc/releases/tag/v5.16.0
- AWS-LC security policy: https://github.com/aws/aws-lc/blob/main/SECURITY.md; FIPS certificates: https://github.com/aws/aws-lc/blob/main/crypto/fipsmodule/FIPS.md
- Repo advisories: https://github.com/aws/aws-lc-rs/security/advisories, https://github.com/aws/aws-lc/security/advisories (GHSA-xv35-xp83-5wrf, GHSA-h63c-583w-4qfw, GHSA-65p9-r9h6-22vj, GHSA-vw5v-4f2q-w9xf, GHSA-hfpc-8r3f-gw53, GHSA-394x-vwmw-crm3, GHSA-9f94-5g5w-gf6r)
- RustSec: https://github.com/rustsec/advisory-db/tree/main/crates/aws-lc-sys (RUSTSEC-2026-0044 … 0048), https://github.com/rustsec/advisory-db/tree/main/crates/ring
- OSS-Fuzz (no aws-lc project): https://github.com/google/oss-fuzz/tree/master/projects (cryptofuzz builds BoringSSL: `projects/cryptofuzz/build.sh`); rustls fuzzing: https://github.com/google/oss-fuzz/tree/master/projects/rustls
- OpenSSF Scorecard API (404 for both repos): https://api.securityscorecards.dev/projects/github.com/aws/aws-lc-rs
- AWS-LC open issue #3967: https://github.com/aws/aws-lc/issues/3967
- nixpkgs cargo setup hook at the pinned revision: https://github.com/NixOS/nixpkgs/blob/58ac2f0e900fb9d4929b18f4e4c5864aeabeb978/pkgs/build-support/rust/hooks/cargo-setup-hook.sh
- graviola: https://github.com/ctz/graviola; ring: https://crates.io/crates/ring/0.17.14
- Earful: `modules/earful/crates/earful/src/models/download.rs`, `nix/earful.nix`, `scripts/release.ts`, `.cargo/config.toml`, `modules/earful/supply-chain/config.toml`, `openspec/changes/add-voice-dictation/design.md` (design 6), ADR 0005, PR #31 (ADR 0020)

## Decision

- **Status:** Pending: the owner's review.
- **By:** —
- **Date:** —
- **Conditions:** —
- **Comments:** —

### Records decided on their own

The owner decided these records on their own, as recommended in the exemption review of 2026-12-19; their notes in
`audits.toml` and `config.toml` hold the audit and its conditions. The report above stays pending:

- `audits.aws-lc-sys` 0.48.0: **approved** by @dafrick on 2026-12-19.
