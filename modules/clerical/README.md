# clerical

clerical checks that a command-line tool behaves well for people and agents: no prompts, the right exit codes,
data on stdout, valid `--json`, help with examples. Its rules come from [clig.dev](https://clig.dev) and the AXI
principles. It is general and does not depend on anything else in this repo.

Status: placeholder. The rules arrive with `add-repo-foundation` (design 2d); today the binary only prints a
message.

## Usage (planned)

```sh
clerical check --config clerical.toml -- earful
```

The config lists the subcommands clerical may run and turns rules off, each with a reason.

## More

- Why it exists: ADR 0004 in [`docs/adrs/`](../../docs/adrs/).
