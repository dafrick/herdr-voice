//! The rules. Each is a [`Rule`] in [`RULES`]: an ID, a level, a source and a check over a [`Context`].
//! To add one: write a passing and a failing fixture first (tests/rules.rs), then the check, then its README row.

use std::collections::HashMap;

use serde::Serialize;
use serde_json::{Map, Value};

use crate::config::{Config, ListEntry};
use crate::run::{Outcome, Runner, Spec};

/// A flag no command has; every command must reject it.
pub const UNKNOWN_FLAG: &str = "--clerical-no-such-flag";

const ADR_0004: &str =
    "https://github.com/dafrick/herdr-voice/blob/main/docs/adrs/0004-discoverable-commands.md";

/// The requirement level the rule has in its source. Every rule left on blocks, whatever its level.
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Must,
}

impl Level {
    pub fn as_str(self) -> &'static str {
        match self {
            Level::Must => "must",
        }
    }
}

pub struct Rule {
    pub id: &'static str,
    pub level: Level,
    pub source: &'static str,
    pub summary: &'static str,
    pub check: fn(&mut Context) -> Result<Vec<Problem>, String>,
}

/// One way the checked command broke a rule.
#[derive(Debug, Serialize)]
pub struct Problem {
    pub rule: &'static str,
    pub command: String,
    pub message: String,
}

/// The rules in the order they run. `proc.no-leftover` runs last, after the teardown.
pub static RULES: &[Rule] = &[
    Rule {
        id: "input.no-prompt",
        level: Level::Must,
        source: "https://clig.dev/#interactivity",
        summary: "Never waits for input: with stdin an open, empty pipe and in a terminal, each run ends before the timeout.",
        check: no_prompt,
    },
    Rule {
        id: "exit.unknown-flag",
        level: Level::Must,
        source: "https://axi.md (principle 6)",
        summary: "An unknown flag is a usage error: the command and every subcommand exit 2.",
        check: unknown_flag,
    },
    Rule {
        id: "exit.success",
        level: Level::Must,
        source: "https://clig.dev/#the-basics",
        summary: "Every listed subcommand exits 0, with and without --json.",
        check: success,
    },
    Rule {
        id: "out.json-valid",
        level: Level::Must,
        source: "https://clig.dev/#output",
        summary: "--json prints valid JSON on stdout, with and without a terminal.",
        check: json_valid,
    },
    Rule {
        id: "out.toon-valid",
        level: Level::Must,
        source: "https://axi.md (principle 1)",
        summary: "Without a terminal, output is TOON that parses to an object or a list, not plain text.",
        check: toon_valid,
    },
    Rule {
        id: "out.stdout-data",
        level: Level::Must,
        source: "https://clig.dev/#the-basics",
        summary: "Data goes to stdout: a successful run prints something there and puts no JSON data on stderr.",
        check: stdout_data,
    },
    Rule {
        id: "err.structured",
        level: Level::Must,
        source: ADR_0004,
        summary: "A failure prints a structured error (an `error` field) on stdout in the selected format, and one line on stderr.",
        check: structured_error,
    },
    Rule {
        id: "out.no-ansi",
        level: Level::Must,
        source: "https://clig.dev/#output",
        summary: "No ANSI escape codes without a terminal, nor in a terminal with NO_COLOR set.",
        check: no_ansi,
    },
    Rule {
        id: "help.example",
        level: Level::Must,
        source: "https://clig.dev/#help",
        summary: "--help on the command and on every listed subcommand exits 0 and shows at least one example.",
        check: help_example,
    },
    Rule {
        id: "home.bare-run",
        level: Level::Must,
        source: "https://axi.md (principle 8)",
        summary: "The bare command exits 0 and shows a home view (status, next commands), not its help.",
        check: home_view,
    },
    Rule {
        id: "list.empty-state",
        level: Level::Must,
        source: "https://axi.md (principle 5)",
        summary: "An empty list says so (\"0 results\"), with and without a terminal.",
        check: list_empty_state,
    },
    Rule {
        id: "list.fields",
        level: Level::Must,
        source: "https://axi.md (principle 2)",
        summary: "List items show a few fields by default, and --fields <a,b> shows the fields asked for.",
        check: list_fields,
    },
    Rule {
        id: "list.truncate",
        level: Level::Must,
        source: "https://axi.md (principle 3)",
        summary: "Lists cut long text by default and say so, and --full shows all of it.",
        check: list_truncate,
    },
    Rule {
        id: "list.totals",
        level: Level::Must,
        source: "https://axi.md (principle 4)",
        summary: "List output includes a total.",
        check: list_totals,
    },
    Rule {
        id: "proc.no-leftover",
        level: Level::Must,
        source: ADR_0004,
        summary: "After the teardown, no process started by a run is still running.",
        check: no_leftover,
    },
];

pub fn find(id: &str) -> Option<&'static Rule> {
    RULES.iter().find(|r| r.id == id)
}

/// One command to check: the bare command (no args) or a listed subcommand.
struct Target {
    args: Vec<String>,
    /// Only `--help` and the unknown-flag run apply.
    needs_args: bool,
}

/// What the rules share: the runner, the config and the outcomes of runs so far, so each run happens once.
pub struct Context<'a> {
    pub runner: &'a Runner,
    pub config: &'a Config,
    cache: HashMap<Spec, Outcome>,
}

impl<'a> Context<'a> {
    pub fn new(runner: &'a Runner, config: &'a Config) -> Context<'a> {
        Context {
            runner,
            config,
            cache: HashMap::new(),
        }
    }

    fn run(&mut self, args: &[String], extra: &[&str], tty: bool) -> Result<Outcome, String> {
        let mut args = args.to_vec();
        args.extend(extra.iter().map(|s| s.to_string()));
        // In a terminal, NO_COLOR is always set, so color there is a failure too.
        let spec = Spec {
            args,
            tty,
            no_color: tty,
        };
        if let Some(outcome) = self.cache.get(&spec) {
            return Ok(outcome.clone());
        }
        let outcome = self.runner.run(&spec)?;
        self.cache.insert(spec, outcome.clone());
        Ok(outcome)
    }

    fn targets(&self) -> Vec<Target> {
        let mut targets = vec![Target {
            args: Vec::new(),
            needs_args: false,
        }];
        targets.extend(self.config.command.iter().map(|c| Target {
            args: c.args.clone(),
            needs_args: c.needs_args,
        }));
        targets
    }

    fn runnable(&self) -> Vec<Vec<String>> {
        self.targets()
            .into_iter()
            .filter(|t| !t.needs_args)
            .map(|t| t.args)
            .collect()
    }

    fn problem(&self, rule: &'static str, args: &[String], message: String) -> Problem {
        Problem {
            rule,
            command: self.runner.display(args),
            message,
        }
    }

    fn lists(&self) -> &'a [ListEntry] {
        &self.config.list
    }
}

fn exited(o: &Outcome) -> String {
    match o.code {
        Some(code) => format!("exited {code}"),
        None => "was killed by a signal".to_owned(),
    }
}

fn no_prompt(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let secs = cx.config.timeout;
    let mut problems = Vec::new();
    for t in cx.targets() {
        let runs: &[(&[&str], bool, &str)] = if t.needs_args {
            &[(&["--help"], false, "without a terminal")]
        } else {
            &[
                (&[], false, "without a terminal"),
                (&["--json"], false, "with --json without a terminal"),
                (&[], true, "in a terminal"),
                (&["--json"], true, "with --json in a terminal"),
            ]
        };
        for (extra, tty, place) in runs {
            if cx.run(&t.args, extra, *tty)?.timed_out {
                let msg =
                    format!("still running after {secs}s {place}; it must not wait for input");
                problems.push(cx.problem("input.no-prompt", &t.args, msg));
                break;
            }
        }
    }
    Ok(problems)
}

fn unknown_flag(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for t in cx.targets() {
        let o = cx.run(&t.args, &[UNKNOWN_FLAG], false)?;
        if !o.timed_out && o.code != Some(2) {
            let msg = format!(
                "{} with {UNKNOWN_FLAG}; an unknown flag must exit 2",
                exited(&o)
            );
            problems.push(cx.problem("exit.unknown-flag", &t.args, msg));
        }
    }
    Ok(problems)
}

fn success(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for args in cx.runnable().into_iter().filter(|a| !a.is_empty()) {
        for extra in [&[][..], &["--json"][..]] {
            let o = cx.run(&args, extra, false)?;
            if !o.timed_out && o.code != Some(0) {
                let with = if extra.is_empty() {
                    String::new()
                } else {
                    " with --json".to_owned()
                };
                let msg = format!("{}{with}; a listed subcommand must succeed", exited(&o));
                problems.push(cx.problem("exit.success", &args, msg));
                break;
            }
        }
    }
    Ok(problems)
}

fn json_valid(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for args in cx.runnable() {
        for (tty, place) in [(false, "without a terminal"), (true, "in a terminal")] {
            let o = cx.run(&args, &["--json"], tty)?;
            if o.timed_out {
                continue;
            }
            if let Err(e) = serde_json::from_str::<Value>(o.stdout.trim()) {
                let msg = format!("--json printed invalid JSON {place}: {e}");
                problems.push(cx.problem("out.json-valid", &args, msg));
                break;
            }
        }
    }
    Ok(problems)
}

/// Parse TOON; `Some` only for an object or a list (data), not a lone string.
fn toon_data(text: &str) -> Result<Value, String> {
    let value: Value = toon_format::decode_strict(text.trim_end()).map_err(|e| e.to_string())?;
    match value {
        Value::Object(_) | Value::Array(_) => Ok(value),
        _ => Err("it is plain text, not an object or a list".to_owned()),
    }
}

fn toon_valid(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for args in cx.runnable() {
        let o = cx.run(&args, &[], false)?;
        if o.timed_out || o.stdout.trim().is_empty() {
            continue;
        }
        if let Err(e) = toon_data(&o.stdout) {
            let msg = format!("output without a terminal is not TOON: {e}");
            problems.push(cx.problem("out.toon-valid", &args, msg));
        }
    }
    Ok(problems)
}

fn stdout_data(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for args in cx.runnable() {
        for extra in [&[][..], &["--json"][..]] {
            let o = cx.run(&args, extra, false)?;
            if o.timed_out || o.code != Some(0) {
                continue;
            }
            let with = if extra.is_empty() { "" } else { " with --json" };
            let msg = if o.stdout.trim().is_empty() {
                let lines = o.stderr.lines().filter(|l| !l.trim().is_empty()).count();
                Some(format!(
                    "printed nothing on stdout{with} ({lines} lines on stderr); data must go to stdout"
                ))
            } else if matches!(
                serde_json::from_str::<Value>(o.stderr.trim()),
                Ok(Value::Object(_) | Value::Array(_))
            ) {
                Some(format!(
                    "printed JSON data on stderr{with}; stderr is for messages"
                ))
            } else {
                None
            };
            if let Some(msg) = msg {
                problems.push(cx.problem("out.stdout-data", &args, msg));
                break;
            }
        }
    }
    Ok(problems)
}

fn has_error_field(value: &Value) -> bool {
    value
        .as_object()
        .and_then(|o| o.get("error"))
        .is_some_and(|e| !e.is_null())
}

fn structured_error(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for t in cx.targets() {
        for (extra, format) in [
            (&[UNKNOWN_FLAG][..], "TOON"),
            (&["--json", UNKNOWN_FLAG][..], "JSON"),
        ] {
            let o = cx.run(&t.args, extra, false)?;
            if o.timed_out || o.code == Some(0) {
                continue;
            }
            let parsed = if format == "JSON" {
                serde_json::from_str::<Value>(o.stdout.trim()).ok()
            } else {
                toon_data(&o.stdout).ok()
            };
            let stderr_lines = o.stderr.lines().filter(|l| !l.trim().is_empty()).count();
            let msg = if !parsed.as_ref().is_some_and(has_error_field) {
                Some(format!(
                    "on failure ({UNKNOWN_FLAG}), stdout holds no {format} object with an `error` field"
                ))
            } else if stderr_lines != 1 {
                Some(format!(
                    "on failure ({UNKNOWN_FLAG}), printed {stderr_lines} lines on stderr; expected one"
                ))
            } else {
                None
            };
            if let Some(msg) = msg {
                problems.push(cx.problem("err.structured", &t.args, msg));
                break;
            }
        }
    }
    Ok(problems)
}

fn no_ansi(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for t in cx.targets() {
        let mut runs: Vec<(&[&str], bool, &str)> =
            vec![(&["--help"], false, "in --help without a terminal")];
        if !t.needs_args {
            runs.push((&[], false, "without a terminal"));
            runs.push((&["--json"], false, "with --json without a terminal"));
            runs.push((&[], true, "in a terminal with NO_COLOR set"));
        }
        for (extra, tty, place) in runs {
            let o = cx.run(&t.args, extra, tty)?;
            if o.stdout.contains('\x1b') || o.stderr.contains('\x1b') {
                let msg = format!("printed ANSI escape codes {place}");
                problems.push(cx.problem("out.no-ansi", &t.args, msg));
                break;
            }
        }
    }
    Ok(problems)
}

fn help_example(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for t in cx.targets() {
        let o = cx.run(&t.args, &["--help"], false)?;
        if o.timed_out {
            continue;
        }
        let msg = if o.code != Some(0) {
            Some(format!("--help {}; it must exit 0", exited(&o)))
        } else if !o.stdout.to_lowercase().contains("example") {
            Some("--help shows no example on stdout".to_owned())
        } else {
            None
        };
        if let Some(msg) = msg {
            problems.push(cx.problem("help.example", &t.args, msg));
        }
    }
    Ok(problems)
}

fn home_view(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let bare = cx.run(&[], &[], false)?;
    let help = cx.run(&[], &["--help"], false)?;
    if bare.timed_out {
        return Ok(Vec::new());
    }
    let msg = if bare.code != Some(0) {
        format!("{} when run bare; it must show a home view", exited(&bare))
    } else if bare.stdout.trim().is_empty() {
        "printed nothing when run bare; it must show a home view".to_owned()
    } else if bare.stdout.trim() == help.stdout.trim() {
        "printed its help when run bare; it must show a home view (status, next commands)"
            .to_owned()
    } else {
        return Ok(Vec::new());
    };
    Ok(vec![cx.problem("home.bare-run", &[], msg)])
}

fn list_empty_state(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for list in cx.lists() {
        let want = list.empty_text.to_lowercase();
        for (tty, place) in [(false, "without a terminal"), (true, "in a terminal")] {
            let o = cx.run(&list.empty_args, &[], tty)?;
            if o.timed_out {
                continue;
            }
            let msg = if o.code != Some(0) {
                Some(format!("{} for an empty list {place}", exited(&o)))
            } else if !o.stdout.to_lowercase().contains(&want) {
                Some(format!(
                    "an empty list does not say \"{}\" {place}",
                    list.empty_text
                ))
            } else {
                None
            };
            if let Some(msg) = msg {
                problems.push(cx.problem("list.empty-state", &list.empty_args, msg));
                break;
            }
        }
    }
    Ok(problems)
}

/// The list in `--json` output: the root array, or the first top-level field that is an array of objects.
fn items(value: &Value) -> Option<Vec<&Map<String, Value>>> {
    let array = match value {
        Value::Array(a) => a,
        Value::Object(o) => o.values().find_map(|v| match v {
            Value::Array(a) if a.iter().all(Value::is_object) => Some(a),
            _ => None,
        })?,
        _ => return None,
    };
    array.iter().map(Value::as_object).collect()
}

/// Run a list command with `--json` and return its items, or the problem why there are none.
fn list_json(
    cx: &mut Context,
    args: &[String],
    extra: &[&str],
) -> Result<Result<Value, String>, String> {
    let mut all = vec!["--json"];
    all.extend_from_slice(extra);
    let o = cx.run(args, &all, false)?;
    let shown = all.join(" ");
    if o.timed_out {
        return Ok(Err(format!("{shown} did not finish")));
    }
    if o.code != Some(0) {
        return Ok(Err(format!("{shown} {}", exited(&o))));
    }
    match serde_json::from_str::<Value>(o.stdout.trim()) {
        Ok(v) if items(&v).is_some() => Ok(Ok(v)),
        Ok(_) => Ok(Err(format!("{shown} shows no list (an array of objects)"))),
        Err(e) => Ok(Err(format!("{shown} printed invalid JSON: {e}"))),
    }
}

fn list_fields(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for list in cx.lists() {
        let check = |cx: &mut Context| -> Result<Option<String>, String> {
            let value = match list_json(cx, &list.args, &[])? {
                Ok(v) => v,
                Err(e) => return Ok(Some(e)),
            };
            if let Some(most) = items(&value)
                .unwrap_or_default()
                .iter()
                .map(|i| i.len())
                .max()
                && most > list.max_fields
            {
                return Ok(Some(format!(
                    "items show {most} fields by default; at most {}",
                    list.max_fields
                )));
            }
            let fields = list.fields.join(",");
            let value = match list_json(cx, &list.args, &["--fields", &fields])? {
                Ok(v) => v,
                Err(e) => return Ok(Some(e)),
            };
            for item in items(&value).unwrap_or_default() {
                if let Some(missing) = list.fields.iter().find(|f| !item.contains_key(*f)) {
                    return Ok(Some(format!(
                        "--fields {fields}: an item has no field {missing}"
                    )));
                }
            }
            Ok(None)
        };
        if let Some(msg) = check(cx)? {
            problems.push(cx.problem("list.fields", &list.args, msg));
        }
    }
    Ok(problems)
}

/// The length in characters of the longest string anywhere in `value`.
fn longest(value: &Value) -> usize {
    match value {
        Value::String(s) => s.chars().count(),
        Value::Array(a) => a.iter().map(longest).max().unwrap_or(0),
        Value::Object(o) => o.values().map(longest).max().unwrap_or(0),
        _ => 0,
    }
}

fn list_truncate(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for list in cx.lists() {
        let args = list.long_args.clone().unwrap_or_else(|| list.args.clone());
        let check = |cx: &mut Context| -> Result<Option<String>, String> {
            let short = match list_json(cx, &args, &[])? {
                Ok(v) => longest(&v),
                Err(e) => return Ok(Some(e)),
            };
            if short > list.max_text {
                return Ok(Some(format!(
                    "an item shows {short} characters of text by default; at most {}",
                    list.max_text
                )));
            }
            let full = match list_json(cx, &args, &["--full"])? {
                Ok(v) => longest(&v),
                Err(e) => return Ok(Some(e)),
            };
            if full <= short {
                return Ok(Some(format!(
                    "--full shows no longer text than the default ({full} characters); give long_args with long text"
                )));
            }
            let plain = cx.run(&args, &[], false)?;
            if !plain.timed_out && !plain.stdout.contains("--full") {
                return Ok(Some(
                    "cuts text without a terminal but does not mention --full".to_owned(),
                ));
            }
            Ok(None)
        };
        if let Some(msg) = check(cx)? {
            problems.push(cx.problem("list.truncate", &args, msg));
        }
    }
    Ok(problems)
}

fn list_totals(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for list in cx.lists() {
        let msg = match list_json(cx, &list.args, &[])? {
            Err(e) => Some(e),
            Ok(Value::Object(o)) => {
                let has_total = o.iter().any(|(k, v)| {
                    let k = k.to_lowercase();
                    v.is_number() && (k.contains("total") || k.contains("count"))
                });
                (!has_total)
                    .then(|| "--json has no total (a number field named total or count)".to_owned())
            }
            Ok(_) => Some("--json is a bare list; it needs an object with a total".to_owned()),
        };
        if let Some(msg) = msg {
            problems.push(cx.problem("list.totals", &list.args, msg));
        }
    }
    Ok(problems)
}

/// Runs the teardown, then looks for processes any run left behind and stops them.
fn no_leftover(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = teardown(cx)?;
    let left = cx.runner.leftovers();
    cx.runner
        .kill(&left.iter().map(|(pid, _)| *pid).collect::<Vec<_>>());
    for (pid, cmdline) in left {
        let msg = format!("process {pid} ({cmdline}) was still running after the teardown");
        problems.push(cx.problem("proc.no-leftover", &[], msg));
    }
    Ok(problems)
}

/// Run the config's teardown command, if any. Its failure is reported under `proc.no-leftover`.
pub fn teardown(cx: &mut Context) -> Result<Vec<Problem>, String> {
    if cx.config.teardown.is_empty() {
        return Ok(Vec::new());
    }
    let o = cx.runner.run_other(&cx.config.teardown)?;
    if o.code == Some(0) {
        return Ok(Vec::new());
    }
    let shown = cx.config.teardown.join(" ");
    let what = if o.timed_out {
        "did not finish".to_owned()
    } else {
        exited(&o)
    };
    Ok(vec![Problem {
        rule: "proc.no-leftover",
        command: shown,
        message: format!("the teardown {what}"),
    }])
}
