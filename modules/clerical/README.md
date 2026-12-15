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
input hangs until the timeout) and, where a rule needs it, once in a pseudo-terminal with `NO_COLOR=1`. Every run
gets `TERM=xterm-256color` and no other color variables. After the checks it runs the teardown, then fails
`proc.no-leftover` for any process a run started that is still running, and stops it. Finding those processes
reads `/proc`, so that part works on Linux only.

The words after `--` are the command; clerical adds its arguments after them.

### Output and exit codes

clerical follows the rules it checks. In a terminal it prints text; otherwise TOON; with `--json`, JSON (the
stable format). The failures are a list with `rule`, `command` and `message` by default; `--fields` adds `level`
and `source`, and `--full` stops long messages being cut. With failures, the output also has an `error` field
and stderr has one line.

| Exit code | Meaning |
|---|---|
| 0 | Every rule that is on passed. |
| 1 | A rule failed, or the config or the command could not be used. |
| 2 | Usage error, such as an unknown flag. |

### Config

A TOML file. Every key is optional; unknown keys are an error.

```toml
timeout = 5                                # seconds a run may take (default 5)
teardown = ["earful", "service", "stop", "--now"]   # runs once, after the checks

[[command]]                                # a subcommand clerical may run: read-only, or
args = ["status"]                          # safe because its args include --dry-run

[[command]]
args = ["send"]
needs_args = true                          # only --help and the unknown flag are checked

[[list]]                                   # a command that prints a list
args = ["session", "list"]
empty_args = ["session", "list", "--since", "2999-01-01"]   # gives an empty list
fields = ["id", "text"]                    # asked for with --fields; every item must have them
long_args = ["session", "list"]            # gives long text (default: args)
max_fields = 5                             # most fields per item by default (default 5)
max_text = 100                             # longest text by default, in characters (default 100)
empty_text = "0 results"                   # what an empty list must say (default "0 results")

[off]                                      # rules turned off, each with a reason
"home.bare-run" = "the placeholder has no home view yet"
```

The bare command is always checked. List commands are checked through `--json`: the list is the root array or
the first top-level field that is an array of objects, and the total is a number field whose name contains
`total` or `count`.

## Rules

Every rule left on blocks; there are no warnings. Level is the requirement level in the source (all are MUST in
ADR 0004).

| ID | Level | What it checks | Source |
|---|---|---|---|
| `input.no-prompt` | must | Each run ends before the timeout, without a terminal and in one. | [clig.dev: Interactivity](https://clig.dev/#interactivity) |
| `exit.unknown-flag` | must | An unknown flag exits 2, on the command and every listed subcommand. | [AXI 6: Structured errors & exit codes](https://axi.md) |
| `exit.success` | must | Every listed subcommand exits 0, with and without `--json`. | [clig.dev: The Basics](https://clig.dev/#the-basics) |
| `out.json-valid` | must | `--json` prints valid JSON, without a terminal and in one. | [clig.dev: Output](https://clig.dev/#output) |
| `out.toon-valid` | must | Without a terminal, output is TOON that parses to an object or a list. | [AXI 1: Token-efficient output](https://axi.md) |
| `out.stdout-data` | must | A successful run prints on stdout and puts no JSON data on stderr. | [clig.dev: The Basics](https://clig.dev/#the-basics) |
| `err.structured` | must | A failure prints an object with an `error` field on stdout (TOON, or JSON with `--json`) and one line on stderr. | [ADR 0004: Errors](../../docs/adrs/0004-discoverable-commands.md#decision) |
| `out.no-ansi` | must | No ANSI escape codes without a terminal, or in one with `NO_COLOR` set. | [clig.dev: Output](https://clig.dev/#output) |
| `help.example` | must | `--help` exits 0 and shows an example, on the command and every listed subcommand. | [clig.dev: Help](https://clig.dev/#help) |
| `home.bare-run` | must | The bare command exits 0 and prints something other than its help. | [AXI 8: Content first](https://axi.md) |
| `list.empty-state` | must | An empty list says `empty_text`, without a terminal and in one. | [AXI 5: Definitive empty states](https://axi.md) |
| `list.fields` | must | Items show at most `max_fields` fields; `--fields` gives the ones asked for. | [AXI 2: Minimal default schemas](https://axi.md) |
| `list.truncate` | must | Text is at most `max_text` long by default, `--full` shows more, and the output mentions `--full`. | [AXI 3: Content truncation](https://axi.md) |
| `list.totals` | must | `--json` list output has a total. | [AXI 4: Pre-computed aggregates](https://axi.md) |
| `proc.no-leftover` | must | After the teardown, no process a run started is still running; the teardown itself succeeds. | [ADR 0004: Changes](../../docs/adrs/0004-discoverable-commands.md#decision) |

`clerical rules --fields id,source` prints the same from the binary. AXI has no section links; the number is the
principle's number on axi.md.

## More

- Why it exists: ADR 0004 in [`docs/adrs/`](../../docs/adrs/).
- How to work on it, and how to add a rule: [CONTRIBUTING.md](CONTRIBUTING.md).
