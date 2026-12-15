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

/// The rules in the order they run. `input.no-prompt` runs late, so it sees every run the others made;
/// `proc.no-leftover` runs last, after the teardown.
pub static RULES: &[Rule] = &[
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
        summary: "--help on the command and on every listed subcommand exits 0 and has an examples section.",
        check: help_example,
    },
    Rule {
        id: "home.bare-run",
        level: Level::Must,
        source: "https://axi.md (principle 8)",
        summary: "The bare command exits 0 and shows a home view (status, next commands), not its help or a usage line.",
        check: home_view,
    },
    Rule {
        id: "list.empty-state",
        level: Level::Must,
        source: "https://axi.md (principle 5)",
        summary: "An empty list says so (\"0 results\" as a whole phrase), with and without a terminal.",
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
        summary: "Lists cut long text by default, state its full size and mention --full, which shows all of it.",
        check: list_truncate,
    },
    Rule {
        id: "list.totals",
        level: Level::Must,
        source: "https://axi.md (principle 4)",
        summary: "List output includes a total, at the pointer the config names.",
        check: list_totals,
    },
    Rule {
        id: "input.no-prompt",
        level: Level::Must,
        source: "https://clig.dev/#interactivity",
        summary: "Never waits for input: every run ends before the timeout, with stdin an open, empty pipe or a terminal.",
        check: no_prompt,
    },
    Rule {
        id: "proc.no-leftover",
        level: Level::Must,
        source: ADR_0004,
        summary: "After the teardown, no process from a run (its session, process group or marker) is still running.",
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
    /// Every run so far, in order.
    order: Vec<Spec>,
}

impl<'a> Context<'a> {
    pub fn new(runner: &'a Runner, config: &'a Config) -> Context<'a> {
        Context {
            runner,
            config,
            cache: HashMap::new(),
            order: Vec::new(),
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
        self.cache.insert(spec.clone(), outcome.clone());
        self.order.push(spec);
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

/// Lines with text in them.
fn lines(text: &str) -> usize {
    text.lines().filter(|l| !l.trim().is_empty()).count()
}

/// Every run that timed out fails, whichever rule made it. The rule's own runs cover each target without a
/// terminal and in one, with and without `--json`, so a prompt is caught even when other rules are off.
fn no_prompt(cx: &mut Context) -> Result<Vec<Problem>, String> {
    for t in cx.targets() {
        if t.needs_args {
            cx.run(&t.args, &["--help"], false)?;
        } else {
            for extra in [&[][..], &["--json"][..]] {
                cx.run(&t.args, extra, false)?;
                cx.run(&t.args, extra, true)?;
            }
        }
    }
    let secs = cx.config.timeout;
    let mut problems = Vec::new();
    for spec in &cx.order {
        if cx.cache[spec].timed_out {
            let place = if spec.tty {
                "in a terminal"
            } else {
                "without a terminal"
            };
            let msg = format!("still running after {secs}s {place}; it must not wait for input");
            problems.push(cx.problem("input.no-prompt", &spec.args, msg));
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
                let with = if extra.is_empty() { "" } else { " with --json" };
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

/// Parse TOON; `Ok` only for an object or a list (data), not a lone string.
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
                let n = lines(&o.stderr);
                Some(format!(
                    "printed nothing on stdout{with} ({n} lines on stderr); data must go to stdout"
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
            let stderr_lines = lines(&o.stderr);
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

/// An examples section: a line that starts with "Example" (any case), such as `Examples:` or `EXAMPLE`, with
/// an example after its colon or on the next line with text.
fn has_examples(help: &str) -> bool {
    let all: Vec<&str> = help.lines().collect();
    all.iter().enumerate().any(|(i, line)| {
        let line = line.trim();
        if !line.to_lowercase().starts_with("example") {
            return false;
        }
        let after_colon = line
            .split_once(':')
            .map(|(_, rest)| rest.trim())
            .unwrap_or("");
        !after_colon.is_empty() || all[i + 1..].iter().any(|l| !l.trim().is_empty())
    })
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
        } else if !has_examples(&o.stdout) {
            Some(
                "--help on stdout has no examples section (a line starting with \"Examples\")"
                    .to_owned(),
            )
        } else {
            None
        };
        if let Some(msg) = msg {
            problems.push(cx.problem("help.example", &t.args, msg));
        }
    }
    Ok(problems)
}

/// A home view exits 0, is not the help, and has a line that is not a usage line.
fn home_view(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let bare = cx.run(&[], &[], false)?;
    let help = cx.run(&[], &["--help"], false)?;
    if bare.timed_out {
        return Ok(Vec::new());
    }
    let content = bare
        .stdout
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.to_lowercase().starts_with("usage"))
        .count();
    let msg = if bare.code != Some(0) {
        format!("{} when run bare; it must show a home view", exited(&bare))
    } else if bare.stdout.trim() == help.stdout.trim() && !help.stdout.trim().is_empty() {
        "printed its help when run bare; it must show a home view (status, next commands)"
            .to_owned()
    } else if content == 0 {
        "printed nothing but a usage line when run bare; it must show a home view (status, next commands)".to_owned()
    } else {
        return Ok(Vec::new());
    };
    Ok(vec![cx.problem("home.bare-run", &[], msg)])
}

/// `phrase` appears in `text`, ignoring case, not as part of a longer word or number ("10 results").
fn has_phrase(text: &str, phrase: &str) -> bool {
    let (text, phrase) = (text.to_lowercase(), phrase.to_lowercase());
    let word = |c: Option<char>| c.is_some_and(|c| c.is_alphanumeric() || c == '_');
    text.match_indices(&phrase).any(|(at, _)| {
        !word(text[..at].chars().next_back()) && !word(text[at + phrase.len()..].chars().next())
    })
}

fn list_empty_state(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for list in cx.lists() {
        for (tty, place) in [(false, "without a terminal"), (true, "in a terminal")] {
            let o = cx.run(&list.empty_args, &[], tty)?;
            if o.timed_out {
                continue;
            }
            let msg = if o.code != Some(0) {
                Some(format!("{} for an empty list {place}", exited(&o)))
            } else if !has_phrase(&o.stdout, &list.empty_text) {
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

/// The result of a list command run with `--json`.
enum ListRun {
    /// The whole output and its items (at the config's `items` pointer).
    Data(Value, Vec<Map<String, Value>>),
    /// What is wrong with the output.
    Problem(String),
    /// The run timed out; `input.no-prompt` reports it.
    TimedOut,
}

fn list_json(
    cx: &mut Context,
    list: &ListEntry,
    args: &[String],
    extra: &[&str],
) -> Result<ListRun, String> {
    let mut all = vec!["--json"];
    all.extend_from_slice(extra);
    let o = cx.run(args, &all, false)?;
    let shown = all.join(" ");
    if o.timed_out {
        return Ok(ListRun::TimedOut);
    }
    if o.code != Some(0) {
        return Ok(ListRun::Problem(format!("{shown} {}", exited(&o))));
    }
    let value = match serde_json::from_str::<Value>(o.stdout.trim()) {
        Ok(v) => v,
        Err(e) => {
            return Ok(ListRun::Problem(format!(
                "{shown} printed invalid JSON: {e}"
            )));
        }
    };
    let items = match value.pointer(&list.items) {
        Some(Value::Array(a)) if a.iter().all(Value::is_object) => {
            a.iter().filter_map(|i| i.as_object().cloned()).collect()
        }
        _ => {
            let at = if list.items.is_empty() {
                "the root"
            } else {
                &list.items
            };
            return Ok(ListRun::Problem(format!(
                "{shown} has no list of objects at {at}"
            )));
        }
    };
    Ok(ListRun::Data(value, items))
}

/// Run `list_json` and hand its items to `then`, which returns a problem or `None`.
fn with_items(
    cx: &mut Context,
    list: &ListEntry,
    args: &[String],
    extra: &[&str],
    then: impl FnOnce(&Value, Vec<Map<String, Value>>) -> Option<String>,
) -> Result<Option<Option<String>>, String> {
    Ok(match list_json(cx, list, args, extra)? {
        ListRun::Data(value, items) => Some(then(&value, items)),
        ListRun::Problem(p) => Some(Some(p)),
        ListRun::TimedOut => None,
    })
}

fn list_fields(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for list in cx.lists() {
        let default = with_items(cx, list, &list.args, &[], |_, items| {
            let most = items.iter().map(Map::len).max();
            match most {
                None => Some("the list is empty; args must give a list with items".to_owned()),
                Some(n) if n > list.max_fields => Some(format!(
                    "items show {n} fields by default; at most {}",
                    list.max_fields
                )),
                _ => None,
            }
        })?;
        let fields = list.fields.join(",");
        let msg = match default {
            Some(Some(p)) => Some(p),
            None => None,
            Some(None) => with_items(cx, list, &list.args, &["--fields", &fields], |_, items| {
                items.iter().find_map(|item| {
                    let missing = list.fields.iter().find(|f| !item.contains_key(*f))?;
                    Some(format!("--fields {fields}: an item has no field {missing}"))
                })
            })?
            .flatten(),
        };
        if let Some(msg) = msg {
            problems.push(cx.problem("list.fields", &list.args, msg));
        }
    }
    Ok(problems)
}

fn chars(value: &Value) -> usize {
    match value {
        Value::String(s) => s.chars().count(),
        _ => 0,
    }
}

/// Text was cut where an item's field is a longer string with `--full`. Each cut must stay within `max_text`
/// and say the full size; at least one field must be cut, or the check proves nothing.
fn list_truncate(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for list in cx.lists() {
        let args = list.long_args.clone().unwrap_or_else(|| list.args.clone());
        let short = match list_json(cx, list, &args, &[])? {
            ListRun::Data(_, items) => items,
            ListRun::Problem(p) => {
                problems.push(cx.problem("list.truncate", &args, p));
                continue;
            }
            ListRun::TimedOut => continue,
        };
        let msg = with_items(cx, list, &args, &["--full"], |_, full| {
            let too_long = short
                .iter()
                .flat_map(|i| i.values())
                .map(chars)
                .max()
                .unwrap_or(0);
            if too_long > list.max_text {
                return Some(format!(
                    "an item shows {too_long} characters of text by default; at most {}",
                    list.max_text
                ));
            }
            let mut cut = 0;
            for (s, f) in short.iter().zip(&full) {
                for (key, value) in s {
                    let Some(whole) = f.get(key).filter(|w| chars(w) > chars(value)) else {
                        continue;
                    };
                    cut += 1;
                    let text = value.as_str().unwrap_or("");
                    let size = chars(whole);
                    let bytes = whole.as_str().map_or(0, str::len);
                    if !text.contains(&size.to_string()) && !text.contains(&bytes.to_string()) {
                        return Some(format!(
                            "cut text in {key} does not say its full size ({size} characters)"
                        ));
                    }
                }
            }
            (cut == 0).then(|| {
                "--full shows no longer text than the default; give long_args with long text"
                    .to_owned()
            })
        })?
        .flatten();
        let msg = match msg {
            Some(m) => Some(m),
            None => {
                let plain = cx.run(&args, &[], false)?;
                (!plain.timed_out && !plain.stdout.contains("--full"))
                    .then(|| "cuts text without a terminal but does not mention --full".to_owned())
            }
        };
        if let Some(msg) = msg {
            problems.push(cx.problem("list.truncate", &args, msg));
        }
    }
    Ok(problems)
}

fn list_totals(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = Vec::new();
    for list in cx.lists() {
        let msg = with_items(cx, list, &list.args, &[], |value, _| {
            (!value.pointer(&list.total).is_some_and(Value::is_number))
                .then(|| format!("--json has no total: no number at {}", list.total))
        })?
        .flatten();
        if let Some(msg) = msg {
            problems.push(cx.problem("list.totals", &list.args, msg));
        }
    }
    Ok(problems)
}

/// Runs the teardown, then looks for processes any run left behind and stops them.
fn no_leftover(cx: &mut Context) -> Result<Vec<Problem>, String> {
    let mut problems = teardown(cx)?;
    match cx.runner.leftovers() {
        Ok(left) => {
            for (pid, cmdline) in left {
                let msg = format!("process {pid} ({cmdline}) was still running after the teardown");
                problems.push(cx.problem("proc.no-leftover", &[], msg));
            }
        }
        Err(e) => {
            let msg = format!("{e}; turn proc.no-leftover off in the config with a reason");
            problems.push(cx.problem("proc.no-leftover", &[], msg));
        }
    }
    cx.runner.stop_leftovers();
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
