# Change log

## 0.1.0-rc.1

First pre-release of Earful.

### What Earful is

Earful is a local dictation service. It records from your microphone, turns speech into text on your machine with
Whisper, and hands the text to the app that asked for it. It has no window of its own: other tools talk to it over a
local WebSocket protocol or the `earful` command. The herdr-voice mod for herdr-app is its first user.

### What this pre-release contains

- The `earful` service and command: dictation, model downloads, settings, replacement rules, and delivery to a herdr
  terminal, the clipboard or the client.
- The WebSocket protocol, with its schema (`earful.openrpc.json`) and a TypeScript client.
- One tarball per architecture. It holds several builds, and `earful` picks the best one for your CPU and GPU.
- It is a release candidate. Expect rough edges; some planned tests and checks are not done yet.

### Platforms

- Linux x86_64 and aarch64, glibc 2.35 or newer, with ALSA (`libasound.so.2`).
- Vulkan is used when a GPU supports it. Otherwise Earful runs on the CPU.
- macOS and Windows are not supported yet.

### Supply-chain audits

Every dependency is checked with cargo-vet. This release ships with eight critical crates that are still cargo-vet
exemptions, not fully audited. The owner accepted this on 2026-12-16. Notes on what was reviewed for each are in
`modules/earful/supply-chain/`.

- cpal
- alsa
- alsa-sys
- whisper-rs
- whisper-rs-sys
- aws-lc-rs
- aws-lc-sys
- ureq

Audits written by AI agents are labelled as such ("AI-agent audit (not a human attestation; human review pending)").
They still await human review.
