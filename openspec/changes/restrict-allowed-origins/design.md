# Design

## Context

`config.set` applies a `ConfigPatch` to the service's settings and writes the whole config file
(`config::Store::set`). `earful config set` is a client of the service like any other: it sends `config.set`. The
origin check reads `clients.allowed_origins` from the service's settings at each handshake (`server.rs`).

## Decisions

### 1. The store refuses `clients`

`Store::set` refuses a patch whose `clients` is present, before anything else (`config::refuse_clients`), so every
caller of the store, now and later, gets the same answer; the server maps it to `invalid_config` like any other
invalid setting. An empty `clients: {}` is refused too, so a client cannot probe what is allowed.

### 2. The CLI writes the file

The person's own command still sets origins: `earful config set` takes `clients.*` out of the patch and checks it
against the file (`config::load`, `apply`, `validate`), sends the rest, if any, to the service, and only then
writes the origins to the file with the same private, atomic `save`, after reading it again. So a refusal from the
service (`busy`, an invalid value) saves nothing. The service is not restarted for it; the command says the
origins apply when Earful next starts, as it does for `backend`. Removing an origin is the change that matters for
security, so when the new list leaves out one the file held, it also says that the removed origin stays allowed
until Earful restarts, and to run `earful service stop` now. It leaves the stop to the person, as for `backend`. The CLI is no more trusted than another client in what it can send the service,
but it runs as the person, who can edit the file anyway.

### 3. The file keeps its origins

The service's settings keep the origins it started with. When it writes the file for a `config.set`, it takes
`clients` from the file as it is then (when the file reads as valid), so an edit made meanwhile survives. Two
writers at the same instant can still lose one change; that was already so for two edits by hand.

### 4. Protocol 1.4.1

Only descriptions change, which `compat-check` counts as a patch bump. Clients do not need to change: none sent
`clients` (the mod never did).

## Risks

- A script that set origins through `config.set` now gets `invalid_config`; the message says to use the config
  file or `earful config set`.
