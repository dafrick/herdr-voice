# Contributing to Earful

This guide is for anyone who changes Earful, person or agent. The rules for the whole repo (how a change is made,
commands, conventions) are in the [root CONTRIBUTING.md](../../CONTRIBUTING.md); this file adds what only Earful
needs.

## Where things are

| Path | What it holds |
|---|---|
| `Cargo.toml`, `Cargo.lock` | The Cargo workspace for the three crates below. |
| `crates/earful-proto/` | Protocol types, the method and event tables, schema generation (`earful-schema`) and the compatibility comparison. |
| `crates/earful/` | Engine, sinks, server and CLI; builds the `earful` binary. The service shell: `serve.rs` (lock, connection file, run), `server.rs` (handshake, `hello`, dispatch table, stop and idle exit), `events.rs` (the hub engines publish to), `runtime.rs` and `paths.rs` (runtime folder, XDG paths), `config.rs`, `jsonrpc.rs`; the CLI: `cli.rs`, `client.rs`, `output.rs`. |
| `crates/earful/tests/service.rs` | The service shell end to end, running the binary with private XDG folders. |
| `clerical.toml` | The config `just cli-check` checks the `earful` CLI with. |
| `crates/earful-client/` | Rust client for the protocol. |
| `clients/ts/` | `@earful/client`, the TypeScript client: `src/generated/` comes from the schema, `src/client.ts` is written by hand. |
| `schema/` | `earful.openrpc.json`, the protocol schema, generated and checked in. |

`earful-client` is a placeholder for now.

## Published interface

Other modules may use only these paths of Earful, never its source files (ADR 0003). `module-check` reads this
list.

- `schema/`
- `clients/ts/`

## Commands

Earful's recipes live in `justfile` here and are imported by the root `justfile`. Run `just` from the repo
root: in this folder `just` finds only this file. `just earful-build` builds the workspace and `just earful-test`
runs its tests; both also work from this folder, as every module must build and test on its own (ADR 0003).
`just cli-check` (root) runs clerical against the `earful` binary with [`clerical.toml`](clerical.toml); a new
subcommand that only reads, or has `--dry-run`, goes in that file.

**Running it by hand.** Every path comes from `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME` and `HOME`, so point them at a
scratch folder to keep your real Earful out of it, for example
`XDG_RUNTIME_DIR=$PWD/.dev/run XDG_CONFIG_HOME=$PWD/.dev/config earful service connect`. Tests must do the same
(`tests/common/mod.rs` does); they never touch the real `$HOME`.

**Adding a method.** The dispatch table is `Connection::dispatch` in `server.rs`: match the method's `NAME` and
decode its params with `call::<M>`. Methods not matched there answer "not implemented in this Earful build yet".
Engines publish state, levels, model progress and results through `events::Hub`; they never write state files.
Engines that must cancel on `service stop --now` watch `server::Handle::stopping`.

## Changing the protocol

The protocol is defined in `crates/earful-proto` and nowhere else (ADR 0010).

1. Change the types in `src/types.rs`, or add a method or event to the tables in `src/rpc.rs`. Doc comments
   become the schema's descriptions, so write them for client authors.
2. Set `PROTOCOL_VERSION` in `src/lib.rs`: major for anything removed, renamed or given a new type or meaning,
   or a new required request field; minor for additions; patch for descriptions only.
3. Run `just schema-gen`. It writes `schema/earful.openrpc.json` and then `clients/ts/src/generated/`; commit
   both with the change.

Clients must decode enum values they do not know, so a new value is a minor change: every enum the service
sends has a `#[serde(other)] Unknown` variant, left out of the schema with `#[schemars(skip)]`. Add one to any new
enum the service sends. Enums only clients send stay strict. A new shape in a reply or event (another
`anyOf`/`oneOf` variant) is still major. Optional fields are left out, never sent as null. `config.set` patches
use their own types, optional at every depth. Each method has its own params and result type.

`schema-check` and `client-check` fail when the checked-in files differ from what the code generates.
`compat-check` compares the schema with the one at the last `earful-vX.Y.Z` tag and fails when the version bump
is smaller than the change needs; before the first release it is skipped, and in a shallow clone it fails. `just earful-test` runs the Rust tests
and the TypeScript client's tests (a round trip against a fake service).

The TypeScript client's tools come from the repo's `pnpm-lock.yaml` (one pnpm workspace with the root;
`just earful-client-install`). The client has no runtime dependencies and needs only a `WebSocket`. It does not
reconnect: after `closed`, fetch the port and token again (`earful service connect --json`).

## Rules

- The protocol has its own semantic version (ADR 0010), separate from Earful's version.
- Transcription runs locally with Whisper. Audio never leaves the machine and is never stored (ADR 0013).
- Text leaves the machine only through a remote cleanup provider the person explicitly turned on (ADR 0013).
- Text reaches herdr terminals only through herdr-core's documented API, never `hc send` or `terminal.send`
  (ADR 0011, ADR 0012).
- Earful knows no UI and must not depend on any UI module (ADR 0006).

## Releases

Earful is released on its own with tags `earful-vX.Y.Z` (ADR 0003). The release workflow arrives with
`add-repo-foundation`.
