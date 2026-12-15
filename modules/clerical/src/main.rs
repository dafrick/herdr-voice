//! clerical: a general checker for command-line tools (ADR 0004, design 2d). Its own CLI follows its rules.
#![forbid(unsafe_code)]

mod check;
mod config;
mod output;
mod rules;
mod run;

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use clap::error::ErrorKind;
use clap::{ColorChoice, Parser, Subcommand};
use serde_json::{Map, Value, json};

use output::{Format, ListView};

const MAIN_HELP: &str = "\
Examples:
  clerical check --config clerical.toml -- earful
  clerical rules list.

Output is text in a terminal, TOON otherwise, and JSON with --json.
Exit codes: 0 success, 1 error (a rule failed, or the config or command could not be used), 2 usage error.";

const CHECK_HELP: &str = "\
Examples:
  clerical check --config clerical.toml -- earful
  clerical check --config clerical.toml --json -- ./target/debug/mytool --verbose

The config lists the subcommands clerical may run and turns rules off, each with a reason (see the README).
Exit codes: 0 every rule passed, 1 a rule failed or the config or command could not be used, 2 usage error.";

const RULES_HELP: &str = "\
Examples:
  clerical rules
  clerical rules out. --fields id,source --full";

#[derive(Parser)]
#[command(
    name = "clerical",
    version,
    about = "Check that a command-line tool behaves well for people and agents.",
    color = ColorChoice::Never,
    disable_help_subcommand = true,
    after_help = MAIN_HELP,
)]
struct Cli {
    /// Print JSON (the stable format for scripts)
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    cmd: Option<Cmd>,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run every rule against a command and list the failures
    #[command(after_help = CHECK_HELP)]
    Check {
        /// The config file (TOML)
        #[arg(long, value_name = "FILE")]
        config: PathBuf,
        /// Fields to show per failure: rule, command, message, level, source
        #[arg(long, value_delimiter = ',', value_name = "A,B")]
        fields: Option<Vec<String>>,
        /// Do not cut long messages
        #[arg(long)]
        full: bool,
        /// The command to check, after `--`
        #[arg(last = true, required = true, value_name = "COMMAND")]
        command: Vec<String>,
    },
    /// List the rules with their level and source
    #[command(after_help = RULES_HELP)]
    Rules {
        /// Only rules whose ID starts with this
        prefix: Option<String>,
        /// Fields to show per rule: id, level, summary, source
        #[arg(long, value_delimiter = ',', value_name = "A,B")]
        fields: Option<Vec<String>>,
        /// Do not cut long text
        #[arg(long)]
        full: bool,
    },
}

/// Why clerical stops, with what to do: a usage error (exit 2) or any other error (exit 1).
enum Failure {
    Usage(String, String),
    Error(String, String),
}

fn main() -> ExitCode {
    // A run of the checked command starts as clerical in helper mode (see run.rs).
    if let Some(code) = run::exec_helper() {
        return code;
    }
    let args: Vec<String> = std::env::args_os()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    // Known before parsing, so a usage error comes in the format asked for.
    let json = args
        .iter()
        .take_while(|a| *a != "--")
        .any(|a| a == "--json");
    let format = Format::pick(json);
    let result = match Cli::try_parse_from(&args) {
        Ok(cli) => run(cli, format),
        Err(e) if matches!(e.kind(), ErrorKind::DisplayHelp | ErrorKind::DisplayVersion) => {
            print!("{e}");
            Ok(ExitCode::SUCCESS)
        }
        Err(e) => {
            // All of clap's message: the first line, then its tip and usage as the detail.
            let text = e.to_string();
            let message = text.strip_prefix("error: ").unwrap_or(&text).to_owned();
            Err(Failure::Usage(
                message,
                "run `clerical --help` to see usage".to_owned(),
            ))
        }
    };
    match result {
        Ok(code) => code,
        Err(Failure::Usage(message, hint)) => {
            output::error(format, &message, &hint);
            ExitCode::from(2)
        }
        Err(Failure::Error(message, hint)) => {
            output::error(format, &message, &hint);
            ExitCode::from(1)
        }
    }
}

fn run(cli: Cli, format: Format) -> Result<ExitCode, Failure> {
    match cli.cmd {
        None => {
            home(format);
            Ok(ExitCode::SUCCESS)
        }
        Some(Cmd::Rules {
            prefix,
            fields,
            full,
        }) => {
            rule_list(
                format,
                prefix.as_deref().unwrap_or(""),
                fields.as_deref(),
                full,
            )?;
            Ok(ExitCode::SUCCESS)
        }
        Some(Cmd::Check {
            config,
            fields,
            full,
            command,
        }) => check(format, &config, command, fields.as_deref(), full),
    }
}

fn home(format: Format) {
    let about = "Checks that a command-line tool behaves well for people and agents.";
    let data = json!({
        "name": "clerical",
        "version": env!("CARGO_PKG_VERSION"),
        "about": about,
        "rules": rules::RULES.len(),
    });
    let text = format!(
        "clerical {}: {about}\n{} rules.\n",
        env!("CARGO_PKG_VERSION"),
        rules::RULES.len()
    );
    let next = [
        "clerical check --config clerical.toml -- <command>",
        "clerical rules",
        "clerical --help",
    ];
    output::emit(format, data, &text, &next.map(String::from));
}

const RULE_VIEW: ListView = ListView {
    available: &["id", "level", "summary", "source"],
    default: &["id", "level", "summary"],
    limit: 60,
};

fn rule_list(
    format: Format,
    prefix: &str,
    fields: Option<&[String]>,
    full: bool,
) -> Result<(), Failure> {
    let items: Vec<Map<String, Value>> = rules::RULES
        .iter()
        .filter(|r| r.id.starts_with(prefix))
        .map(|r| object(json!({ "id": r.id, "level": r.level.as_str(), "summary": r.summary, "source": r.source })))
        .collect();
    let total = items.len();
    let shown = RULE_VIEW
        .shape(items, fields, full)
        .map_err(|e| Failure::Usage(e, "run `clerical rules --help`".to_owned()))?;
    let cut = !full && shown.iter().any(|i| i.to_string().contains(", --full)"));
    let mut data = json!({ "rules": shown, "total": total });
    let mut next = Vec::new();
    let text = if total == 0 {
        if format != Format::Json {
            data["message"] = json!("0 results");
        }
        next.push("clerical rules".to_owned());
        format!("0 results: no rule ID starts with {prefix:?}.\n")
    } else {
        if cut {
            next.push(
                ["clerical rules", prefix, "--full"]
                    .iter()
                    .filter(|s| !s.is_empty())
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(" "),
            );
        }
        if fields.is_none() {
            next.push("clerical rules --fields id,source".to_owned());
        }
        format!("{}{total} rules\n", output::table(&shown))
    };
    output::emit(format, data, &text, &next);
    Ok(())
}

const FAILURE_VIEW: ListView = ListView {
    available: &["rule", "command", "message", "level", "source"],
    default: &["rule", "command", "message"],
    limit: 120,
};

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

fn check(
    format: Format,
    config_path: &Path,
    command: Vec<String>,
    fields: Option<&[String]>,
    full: bool,
) -> Result<ExitCode, Failure> {
    let usage = |e| Failure::Usage(e, "run `clerical check --help`".to_owned());
    // Check --fields before running anything, so a typo costs no time.
    FAILURE_VIEW
        .shape(Vec::new(), fields, full)
        .map_err(usage)?;
    let config = config::Config::load(config_path).map_err(|e| {
        Failure::Error(
            e,
            "fix the config; the clerical README describes it".to_owned(),
        )
    })?;
    let report = check::check(&config, command)
        .map_err(|e| Failure::Error(e, "check that the command exists and runs".to_owned()))?;

    let items: Vec<Map<String, Value>> = report
        .failures
        .iter()
        .map(|p| {
            let (level, source) = rules::find(p.rule).map(|r| (r.level.as_str(), r.source)).unwrap_or_default();
            object(json!({
                "rule": p.rule, "command": p.command, "message": p.message, "level": level, "source": source,
            }))
        })
        .collect();
    let total = items.len();
    let shown = FAILURE_VIEW.shape(items, fields, full).map_err(usage)?;
    let mut data = json!({
        "command": report.command,
        "failures": shown,
        "total": total,
        "rules_run": report.rules_run,
        "off": report.off,
    });

    if total > 0 {
        let hint = "fix each failure; `clerical rules <rule> --fields id,source` shows where the rule comes from";
        data["error"] = json!({ "message": failures(total), "hint": hint });
    }

    let mut text = String::new();
    if total == 0 {
        let summary = format!(
            "0 failures: all {} rules passed for {}",
            report.rules_run, report.command
        );
        text.push_str(&summary);
        text.push('\n');
        if format != Format::Json {
            data["message"] = json!(summary);
        }
    } else {
        text.push_str(&output::table(&shown));
        text.push_str(&format!(
            "{} in {} rules for {}\n",
            failures(total),
            report.rules_run,
            report.command
        ));
    }
    for off in &report.off {
        text.push_str(&format!("Off: {} ({})\n", off.rule, off.reason));
    }
    let next: Vec<String> = report
        .failures
        .first()
        .map(|first| {
            format!(
                "clerical rules {} --fields id,summary,source --full",
                first.rule
            )
        })
        .into_iter()
        .collect();
    output::emit(format, data, &text, &next);
    if total == 0 {
        Ok(ExitCode::SUCCESS)
    } else {
        eprintln!("clerical: {}", failures(total));
        Ok(ExitCode::from(1))
    }
}

fn failures(n: usize) -> String {
    if n == 1 {
        "1 failure".to_owned()
    } else {
        format!("{n} failures")
    }
}
