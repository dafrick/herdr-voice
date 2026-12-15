# clerical

clerical checks that a command-line tool behaves well for people and agents: no prompts, the right exit codes,
data on stdout, valid `--json`, help with examples. Its rules come from [clig.dev](https://clig.dev) and the
[AXI principles](https://axi.md), with the conflicts between them settled by ADR 0004. It is general and does not
depend on anything else in this repo.

## Usage

```sh
clerical check --config clerical.toml -- earful
clerical check --config clerical.toml --json -- ./target/debug/mytool --verbose
clerical rules               # every rule: ID, level, summary
clerical rules list. --fields id,source --full
```

`check` runs the command many times: bare, with `--help`, `--json`, an unknown flag, and each subcommand the
config lists. It runs each once without a terminal (stdin is an open, empty pipe, so a command that waits for
input hangs until the timeout) and, where a rule needs it, once in a pseudo-terminal with `NO_COLOR=1`. Every
run starts in a new session; in a pseudo-terminal, that terminal is its controlling terminal, so a prompt on
`/dev/tty` (as password prompts do) hangs too. Any run that does not end before the timeout fails
`input.no-prompt`, whichever rule made it. Every run gets `TERM=xterm-256color` and no other color variables.

After the checks it runs the teardown, then fails `proc.no-leftover` for any process still running from a run:
one in a run's session or process group, or one that carries the run's marker variable (`CLERICAL_RUN`). It
then stops them. Limits: a process that leaves the session and clears its environment (a double fork into a
new session with `env -i`), or one that a service manager such as systemd starts, is not found; the teardown
must stop those (for Earful, `earful service stop --now`). Finding processes reads `/proc`, so on other systems
the rule fails with "unsupported platform"; turn it off there with a reason.

The words after `--` are the command; clerical adds its arguments after them.

### Output and exit codes

clerical follows the rules it checks. In a terminal it prints text; otherwise TOON; with `--json`, JSON (the
stable format). The failures are a list with `rule`, `command` and `message` by default; `--fields` adds `level`
and `source`, and `--full` stops long messages being cut. With failures, the output also has an `error` field
and stderr has one line. An error has `message` and `hint`, and `detail` when there is more (for a usage error,
clap's tip and usage lines).

| Exit code | Meaning |
|---|---|
| 0 | Every rule that is on passed. |
| 1 | A rule failed, or the config or the command could not be used. |
| 2 | Usage error, such as an unknown flag. |

### Config

A TOML file. Keys without a default are required in their table; unknown keys are an error.

```toml
timeout = 5                                # seconds a run may take (default 5; more than 0, at most 300)
teardown = ["earful", "service", "stop", "--now"]   # runs once, after the checks

[[command]]                                # a subcommand clerical may run: read-only, or
args = ["status"]                          # safe because its args include --dry-run

[[command]]
args = ["send"]
needs_args = true                          # only --help and the unknown flag are checked

[[list]]                                   # a command that prints a list
args = ["session", "list"]                 # must give a list with items
empty_args = ["session", "list", "--since", "2999-01-01"]   # gives an empty list
items = "/sessions"                        # JSON pointer to the list in --json output ("" for a root array)
total = "/total"                           # JSON pointer to the total in --json output
fields = ["id", "text"]                    # asked for with --fields; every item must have them
long_args = ["session", "list"]            # gives long text (default: args)
max_fields = 5                             # most fields per item by default (default 5)
max_text = 100                             # longest text by default, in characters (default 100)
empty_text = "0 results"                   # what an empty list must say (default "0 results")

[off]                                      # rules turned off, each with a reason
"home.bare-run" = "the placeholder has no home view yet"
```

The bare command is always checked.

## Rules

Every rule left on blocks; there are no warnings. Level is the requirement level in the source (all are MUST in
ADR 0004).

| ID | Level | What it checks | Source |
|---|---|---|---|
| `exit.unknown-flag` | must | An unknown flag exits 2, on the command and every listed subcommand. | [AXI 6: Structured errors & exit codes](https://axi.md) |
| `exit.success` | must | Every listed subcommand exits 0, with and without `--json`. | [clig.dev: The Basics](https://clig.dev/#the-basics) |
| `out.json-valid` | must | `--json` prints valid JSON, without a terminal and in one. | [clig.dev: Output](https://clig.dev/#output) |
| `out.toon-valid` | must | Without a terminal, output is TOON that parses to an object or a list. | [AXI 1: Token-efficient output](https://axi.md) |
| `out.stdout-data` | must | A successful run prints on stdout and puts no JSON data on stderr. | [clig.dev: The Basics](https://clig.dev/#the-basics) |
| `err.structured` | must | A failure prints an object with an `error` field on stdout (TOON, or JSON with `--json`) and one line on stderr. | [ADR 0004: Errors](../../docs/adrs/0004-discoverable-commands.md#decision) |
| `out.no-ansi` | must | No ANSI escape codes without a terminal, or in one with `NO_COLOR` set. | [clig.dev: Output](https://clig.dev/#output) |
| `help.example` | must | `--help` exits 0 and has an examples section: a line starting with "Example" (any case) with an example after its colon or on a following line. The word alone in a sentence does not count. | [clig.dev: Help](https://clig.dev/#help) |
| `home.bare-run` | must | The bare command shows a home view: it exits 0 (so not 2), does not print its help, and prints at least one line that is not a usage line (`Usage: …`). | [AXI 8: Content first](https://axi.md) |
| `list.empty-state` | must | An empty list says `empty_text` as a whole phrase (`10 results` does not count), without a terminal and in one. | [AXI 5: Definitive empty states](https://axi.md) |
| `list.fields` | must | The list at `items` is not empty, its items show at most `max_fields` fields, and `--fields` gives the ones asked for. | [AXI 2: Minimal default schemas](https://axi.md) |
| `list.truncate` | must | By default, text is at most `max_text` long; text that `--full` shows longer counts as cut and must state its full size (in characters or bytes); something must be cut; the output mentions `--full`. | [AXI 3: Content truncation](https://axi.md) |
| `list.totals` | must | `--json` list output has a number at `total`. | [AXI 4: Pre-computed aggregates](https://axi.md) |
| `input.no-prompt` | must | Every run, made by any rule, ends before the timeout, without a terminal and in one. | [clig.dev: Interactivity](https://clig.dev/#interactivity) |
| `proc.no-leftover` | must | After the teardown, no process a run started is still running; the teardown itself succeeds. | [ADR 0004: Changes](../../docs/adrs/0004-discoverable-commands.md#decision) |

`clerical rules --fields id,source` prints the same from the binary. AXI has no section links; the number is the
principle's number on axi.md.

## More

- Why it exists: ADR 0004 in [`docs/adrs/`](../../docs/adrs/).
- How to work on it, and how to add a rule: [CONTRIBUTING.md](CONTRIBUTING.md).
