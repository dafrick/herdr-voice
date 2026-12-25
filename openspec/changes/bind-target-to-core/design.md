# Design

## Context

- `HcConnector` (`sink/herdr/conn.rs`) spawns `hc connect` with Earful's environment; `core_socket()` resolves the
  socket the way herdr-core does (`HC_SOCKET`, the config's `socket`, `<session>.sock` in the runtime folder).
- The service is started once, by whichever client ran `earful service connect` first, and serves every client.
- A mod can run `hc` with herdr-app's environment (`hc()` in `herdr.d.ts`); it cannot read its environment.
- Targets arrive in `dictation.start` and `result.deliver` from any client with the token.

## Decisions

### 1. The target names its core by socket path

`Target.core: {socket: string}`, optional, an absolute path of at most 107 bytes: a Unix socket address holds 108
bytes with its NUL (`sun_path`), so a longer path could never be connected to. A path, not a session name,
because herdr-core's own rules turn a session into a socket in several ways (`HC_SOCKET`, the config file, runtime
or state folder), and the client's side already resolved them. An opaque id from herdr-core would be better; herdr
has none yet (open question 1).

### 2. Earful checks the socket before it connects

Before using a target's `core`, the sink checks, without following links, that the socket is a Unix socket owned by
Earful's user, and that every folder from the socket's up to `/` is owned by that user or root and is either not
writable by group or others or sticky (as `/tmp` is). Checking only the socket's own folder would leave a gap:
a folder higher up that others can write and that is not sticky lets them rename the socket's folder and put
another in its place between the check and `hc connect`. Then it runs `hc connect` with `HC_SOCKET=<socket>` (and
nothing else changed). A socket that fails the check is refused like a missing terminal.

The check and the connect are still two steps on a path. If `hc connect` can report its peer (open question 3),
Earful also checks after connecting that the core runs as its user (`SO_PEERCRED`), which closes the gap fully. This keeps a client from pointing Earful at a socket another user controls; a client with the
token could already deliver to any of the person's own terminals, so the person's own cores are fair targets.

### 3. Start and delivery both use the target's core

`check` at `dictation.start` and `deliver` at the end use the same core, so a dictation never starts against one
core and lands in another. `result.deliver` takes a target with its own `core`.

### 4. The mod finds its core

The mod asks its herdr for the core it uses (open question 2: which `hc` output names the socket without starting
a core) once per connection. If no `hc` command says it, the fallback is for the mod to read `HC_SOCKET`, or
`HC_SESSION` and the folders herdr-core uses, with `sh` as it reads the XDG folders, and to resolve the socket
by herdr-core's rules (the same as `core_socket()` in Earful). It adds `core` to every herdr target when `hello`
says protocol 1.5 or newer. Against an older service it sends no `core`.

### 5. Compatibility

Additive minor (ADR 0010): old clients send no `core` and get today's behaviour; old services ignore it, which the
mod avoids by sending it only to 1.5. Refusing targets without `core` would be a major change and waits.

## Open questions

1. Can herdr-core give a stable core id (and a way to connect by it) instead of a socket path? Ask upstream.
2. Which `hc` command prints the socket of the running core without starting one (`hc server status --json`?).
   To be tried in a sandbox before the work starts; design 4 has the fallback.
3. Can `hc connect` report the peer's uid, so Earful can check the core after connecting (design 2)?

## Risks

- Two cores on one machine stay possible for a person who runs a second session; the check must not refuse their
  own second core (it is theirs: decision 2).
- Remote terminals (`box/t7`) go through the named core, which reaches the machine; nothing changes for them.
