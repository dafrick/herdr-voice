//! `clerical check`: run every rule that is on against a command.

use serde::Serialize;

use crate::config::Config;
use crate::rules::{self, Context, Problem, RULES};
use crate::run::Runner;

#[derive(Serialize)]
pub struct Off {
    pub rule: String,
    pub reason: String,
}

pub struct Report {
    /// The checked command, as typed.
    pub command: String,
    pub failures: Vec<Problem>,
    pub rules_run: usize,
    pub off: Vec<Off>,
}

pub fn check(config: &Config, command: Vec<String>) -> Result<Report, String> {
    let runner = Runner::new(command, config.timeout());
    let result = run_rules(config, &runner);
    if result.is_err() {
        // Stop whatever the runs so far started before reporting the error.
        runner.stop_leftovers();
    }
    let (failures, rules_run) = result?;
    let off = config
        .off
        .iter()
        .map(|(rule, reason)| Off {
            rule: rule.clone(),
            reason: reason.clone(),
        })
        .collect();
    Ok(Report {
        command: runner.display(&[]),
        failures,
        rules_run,
        off,
    })
}

fn run_rules(config: &Config, runner: &Runner) -> Result<(Vec<Problem>, usize), String> {
    let mut cx = Context::new(runner, config);
    let mut failures = Vec::new();
    let mut rules_run = 0;
    for rule in RULES.iter().filter(|r| !config.is_off(r.id)) {
        failures.extend((rule.check)(&mut cx)?);
        rules_run += 1;
    }
    if config.is_off("proc.no-leftover") {
        // The rule is off, but the teardown still runs and nothing is left running.
        rules::teardown(&mut cx)?;
        runner.stop_leftovers();
    }
    Ok((failures, rules_run))
}
