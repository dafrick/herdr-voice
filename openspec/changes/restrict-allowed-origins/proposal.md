# Proposal

## Why

A security review found that any client with the token could add a web page origin to `clients.allowed_origins`
through `config.set`. An allowed origin is fully trusted: a page from it that gets the token can do anything a
client can, so letting a client add one lets it hand that trust on to a web page without the person editing their
config. The review also asked that the `return` sink's text being unsanitised, and what an allowed origin means,
be written down for client authors.

## What Changes

- `config.set` refuses a patch that names `clients` with `invalid_config` (field `clients.allowed_origins`).
- `earful config set clients.allowed_origins=[...]` writes the config file itself, without the service; the
  origins apply when the service next starts, and the command says so. Other keys in the same command still go
  through the service.
- When the service writes the config file for a `config.set`, it keeps the `clients` the file holds, so origins
  written by the CLI or by hand are not lost before the next start.
- Protocol 1.4.1: the schema's descriptions say that `config.set` refuses `clients`, that an allowed origin is
  fully trusted, and that the `return` sink's text is not fully sanitised (bidirectional controls stay). No type changes.
- Earful's README says what every token holder can do (also read and insert any kept result), what an allowed
  origin means, and that `return` clients must sanitise the text themselves.

## Capabilities

### New Capabilities

- `earful/client-trust`: who may change who can connect, and what clients must do with unsanitised text.

### Modified Capabilities

None.

## Impact

`modules/earful/crates/earful/src/config.rs`, `cli/settings.rs`, `earful-proto` (descriptions, protocol 1.4.1),
the schema, the generated clients and the mod's protocol table, Earful's README, change log and tests.
