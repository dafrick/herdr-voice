# Design

## Context

The service logs with `eprintln!` in about twenty places. `earful serve` started by hand shows the lines in the
terminal. A service that `earful service connect` starts has its stderr closed (`client.rs`, `spawn_service`).
The speech engine worker's stderr already reaches the service's log, cut, rate-limited and cleaned
(`worker/stderr.rs`). ADR 0013 and the speech-transcription spec forbid audio or transcript text in logs, and
`session/quiet.rs` keeps the messages of panics in text-holding code out of them.

## Decisions

### 1. One file, written beside stderr

`earful serve` opens `earful.log` in `$XDG_STATE_HOME/earful/` (XDG's place for logs; `$HOME/.local/state` when it
is unset or relative) before anything else, and `log::line` writes each line to stderr and to the file, with the UTC
time to the second in front. The folder is made 0700, or narrowed to it when it is this user's own and wider, and checked like the runtime
folder (owner, mode, no link); the file is opened without following a link (`O_NOFOLLOW`) and must be a regular
file of this user's with one name, mode 0600. When it cannot be opened, the service says so
on stderr and runs without a file: a log is no reason to refuse dictation.

A line that would take the file past 1 MiB first moves it to `earful.log.1`, replacing the older one, so the two
never hold more than 2 MiB. A file already past the cap moves when the next service opens it. Two services that
race at start both append; the one that loses the lock exits at once.

- *Alternative: point stderr itself at the file (`dup2`).* It would also catch what C libraries print, but `serve`
  by hand would lose its terminal output, or need a thread copying a pipe to both, which, if it stalled, would block
  every write to stderr.
- *Alternative: the client passes a file as the service's stderr.* Only clients that start the service would log,
  and a long-lived service could not cap the file.

The log is no state file (principle 7): nothing reads it, and the protocol carries all state.

### 2. What a line may hold

States, names, numbers and errors: the build chosen, a device name, a client's name, a sink's error, the proxy's
host. Never dictated text (raw, replaced or kept), the token or audio (ADR 0013). The existing lines meet this:

- a sink's detail is an error, not the text;
- the worker's stderr goes to stderr only, not to the file (`log::engine`): a worker holds the transcript, and
  one that misbehaves could print it. Why a worker would not start, which it says before it has any audio,
  reaches the file in the service's own line;
- connection lines name the client;
- download lines name the file and the proxy without credentials.

A test runs dictations with distinctive words through the clipboard and `return` sinks, with a replacement rule,
and checks that neither the words nor the token are in the file. A panic outside `quiet::guarded` code is written
to the file as "a thread panicked at `<file>:<line>`; its message is not logged here", without its message, which
could hold a formatted value; stderr keeps Rust's usual report. A panic inside it is logged, to both, as "`name`
panicked; its message is not logged". Further tests cover the paths where the text and a logged line are
closest: a dictation kept because the clipboard fails (its detail is logged), a clipboard that panics with the
text in its message, and a herdr terminal that closes before the text arrives, falling back to the clipboard or
keeping the text.

### 3. Where people find it

`earful version --json` has `log`, the file's path, or null when there is no state folder. It needs no running
service, and the mod already runs it for its install check. The README names the default path in plain words.

### 4. Uninstall

The mod's uninstall, when asked to delete Earful's data, also deletes `$XDG_STATE_HOME/earful` (found as
`dataHome` is), after the service stops, and lists it in the report as Earful's log; when the person keeps the data, the report lists the log as kept.

## Risks / Trade-offs

- **What C libraries print** (ALSA, the Vulkan loader in the probe) still goes only to stderr. The service's own
  lines say what failed.
- **A future line could hold text.** Review and the tests above catch it; `log::line`'s documentation says the
  rule.
- **A misbehaving worker** (a future engine print, or one a model compromised) holds the transcript. Its stderr
  stays out of the file, so what it prints is gone when the service exits, as before this change. What else it
  says that the service logs comes before it has audio (a refusal, its GPU's name); its `failed` message, bounded
  and cleaned, goes only into the outcome's detail. A new line that logged something the worker sends after
  `ready` would reopen this; review checks for it.
