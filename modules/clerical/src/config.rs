//! The config file: which subcommands clerical may run, list fixtures, teardown and rules turned off.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use serde::Deserialize;

use crate::rules;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// Seconds one run may take before clerical stops it and counts it as waiting for input.
    #[serde(default = "default_timeout")]
    pub timeout: f64,
    /// A command run once after every check, to stop what the checks started.
    #[serde(default)]
    pub teardown: Vec<String>,
    /// Subcommands clerical may run: read-only ones, or ones safe with `--dry-run` in their args.
    #[serde(default)]
    pub command: Vec<CommandEntry>,
    /// Commands that print a list, with the arguments that give an empty one.
    #[serde(default)]
    pub list: Vec<ListEntry>,
    /// Rules turned off, each with a reason: `"rule.id" = "reason"`.
    #[serde(default)]
    pub off: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommandEntry {
    pub args: Vec<String>,
    /// The subcommand cannot run without more arguments: only its `--help` and unknown-flag runs are checked.
    #[serde(default)]
    pub needs_args: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ListEntry {
    pub args: Vec<String>,
    /// Arguments that give an empty list.
    pub empty_args: Vec<String>,
    /// Where the list is in the `--json` output, as a JSON pointer (`/items`; `""` for a root array).
    pub items: String,
    /// Where the total is in the `--json` output, as a JSON pointer (`/total`).
    pub total: String,
    /// Field names to ask for with `--fields`; each must appear on every item.
    pub fields: Vec<String>,
    /// Arguments that give a list with long text (default: `args`).
    #[serde(default)]
    pub long_args: Option<Vec<String>>,
    /// The most fields an item may show by default.
    #[serde(default = "default_max_fields")]
    pub max_fields: usize,
    /// The longest text an item may show by default, in characters.
    #[serde(default = "default_max_text")]
    pub max_text: usize,
    /// What an empty list must say, ignoring case.
    #[serde(default = "default_empty_text")]
    pub empty_text: String,
}

/// Longer than any check should take; a bigger value is a mistake in the config.
const MAX_TIMEOUT: f64 = 300.0;

fn default_timeout() -> f64 {
    5.0
}
fn default_max_fields() -> usize {
    5
}
fn default_max_text() -> usize {
    100
}
fn default_empty_text() -> String {
    "0 results".to_owned()
}

impl Config {
    pub fn load(path: &Path) -> Result<Config, String> {
        let text = std::fs::read_to_string(path)
            .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        let config: Config = toml::from_str(&text).map_err(|e| {
            let msg = e.message().to_owned();
            format!("{} is not a valid config: {msg}", path.display())
        })?;
        config
            .validate()
            .map_err(|e| format!("{}: {e}", path.display()))?;
        Ok(config)
    }

    fn validate(&self) -> Result<(), String> {
        if !(self.timeout > 0.0 && self.timeout <= MAX_TIMEOUT) {
            return Err(format!(
                "timeout must be more than 0 and at most {MAX_TIMEOUT} seconds"
            ));
        }
        for (id, reason) in &self.off {
            if rules::find(id).is_none() {
                return Err(format!("off: no rule named {id}"));
            }
            if reason.trim().is_empty() {
                return Err(format!("off: {id} needs a reason"));
            }
        }
        if self.command.iter().any(|c| c.args.is_empty()) {
            return Err(
                "command: args must not be empty (the bare command is always checked)".to_owned(),
            );
        }
        for l in &self.list {
            if l.fields.is_empty() {
                return Err("list: fields must name at least one field".to_owned());
            }
            for pointer in [&l.items, &l.total] {
                if !(pointer.is_empty() || pointer.starts_with('/')) {
                    return Err(format!(
                        "list: {pointer:?} is not a JSON pointer (it starts with /)"
                    ));
                }
            }
            if l.total.is_empty() {
                return Err("list: total must point to a field, such as \"/total\"".to_owned());
            }
        }
        Ok(())
    }

    pub fn timeout(&self) -> Duration {
        Duration::from_secs_f64(self.timeout)
    }

    pub fn is_off(&self, id: &str) -> bool {
        self.off.contains_key(id)
    }
}
