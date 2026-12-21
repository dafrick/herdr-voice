//! Every rule against the fixture CLI: it passes with no fault and fails, with that rule, for each fault.
//! The fixture is `tests/fixtures/fixture-cli`; `FIXTURE_FAULT` breaks one behaviour at a time.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::Value;

const CLERICAL: &str = env!("CARGO_BIN_EXE_clerical");

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/fixture-cli")
}

/// A fresh folder for one test: its config and the fixture's state.
fn scratch(name: &str) -> PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("rules-{name}-{n}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// The faults whose runs wait for input, so only the timeout ends them: they get a short one. Every other run gets
/// the hang ceiling, which a passing run never waits for.
const WAIT_FOR_INPUT: [&str; 3] = ["prompt", "tty-prompt", "devtty-prompt"];

/// The fixture's config with a timeout of `timeout` seconds.
fn fixture_config_with(timeout: u32, extra: &str) -> String {
    format!(
        r#"timeout = {timeout}
teardown = ["{fixture}", "stop"]

[[command]]
args = ["status"]

[[command]]
args = ["items"]

[[command]]
args = ["get"]
needs_args = true

[[list]]
args = ["items"]
empty_args = ["items", "none"]
items = "/items"
total = "/total"
fields = ["id", "title", "body"]
{extra}"#,
        fixture = fixture().display()
    )
}

struct Checked {
    code: i32,
    failed: BTreeSet<String>,
    json: Value,
}

/// Run `clerical check --json` on the fixture with an optional fault and extra config.
fn check(fault: Option<&str>, extra_config: &str) -> Checked {
    let dir = scratch(fault.unwrap_or("none"));
    let config = dir.join("clerical.toml");
    let timeout = if fault.is_some_and(|f| WAIT_FOR_INPUT.contains(&f)) {
        // timing: only the timeout ends a run that waits for input, so it is short; the fault is what is checked
        1
    } else {
        60
    };
    std::fs::write(&config, fixture_config_with(timeout, extra_config)).unwrap();
    let mut cmd = Command::new(CLERICAL);
    cmd.arg("check")
        .arg("--json")
        .arg("--config")
        .arg(&config)
        .arg("--")
        .arg(fixture());
    cmd.env("FIXTURE_STATE", &dir).env_remove("FIXTURE_FAULT");
    if let Some(fault) = fault {
        cmd.env("FIXTURE_FAULT", fault);
    }
    let out = cmd.output().unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    let json: Value = serde_json::from_str(&stdout)
        .unwrap_or_else(|e| panic!("clerical --json printed invalid JSON ({e}):\n{stdout}"));
    let failed = json["failures"]
        .as_array()
        .unwrap_or_else(|| panic!("no failures array:\n{stdout}"))
        .iter()
        .map(|f| f["rule"].as_str().unwrap().to_owned())
        .collect();
    Checked {
        code: out.status.code().unwrap_or(-1),
        failed,
        json,
    }
}

/// The fault makes exactly this rule fail, and clerical exits 1.
fn fails_only(fault: &str, rule: &str) {
    fails_with(fault, &[rule]);
}

/// The fault makes exactly these rules fail, and clerical exits 1.
fn fails_with(fault: &str, rules: &[&str]) {
    let got = check(Some(fault), "");
    assert_eq!(
        got.failed,
        rules.iter().map(|r| r.to_string()).collect::<BTreeSet<_>>(),
        "fault {fault}: expected only {rules:?} to fail; got {:#}",
        got.json
    );
    assert_eq!(got.code, 1, "fault {fault}: exit code");
}

#[test]
fn fixture_without_faults_passes_every_rule() {
    let got = check(None, "");
    assert!(
        got.failed.is_empty(),
        "expected no failures; got {:#}",
        got.json
    );
    assert_eq!(got.code, 0);
    assert_eq!(got.json["total"], 0);
}

#[test]
fn input_no_prompt_fails_on_a_prompt() {
    fails_only("prompt", "input.no-prompt");
}

#[test]
fn input_no_prompt_fails_on_a_prompt_only_in_a_terminal() {
    fails_only("tty-prompt", "input.no-prompt");
}

#[test]
fn exit_unknown_flag_fails_on_exit_1() {
    fails_only("unknown-flag-exit", "exit.unknown-flag");
}

#[test]
fn exit_success_fails_when_a_listed_command_fails() {
    fails_only("fail-status", "exit.success");
}

#[test]
fn out_json_valid_fails_on_broken_json() {
    fails_only("bad-json", "out.json-valid");
}

#[test]
fn out_toon_valid_fails_on_broken_toon() {
    fails_only("bad-toon", "out.toon-valid");
}

#[test]
fn out_stdout_data_fails_when_data_goes_to_stderr() {
    fails_only("stderr-data", "out.stdout-data");
}

#[test]
fn err_structured_fails_on_a_plain_error() {
    fails_only("unstructured-error", "err.structured");
}

#[test]
fn out_no_ansi_fails_on_color_without_a_terminal() {
    fails_only("ansi", "out.no-ansi");
}

#[test]
fn out_no_ansi_fails_on_color_despite_no_color() {
    fails_only("ansi-no-color", "out.no-ansi");
}

#[test]
fn help_example_fails_without_an_example() {
    fails_only("no-example", "help.example");
}

#[test]
fn home_bare_run_fails_when_the_bare_command_prints_help() {
    // Help text is neither JSON nor TOON, so those rules fail on the bare run as well.
    fails_with(
        "help-home",
        &["home.bare-run", "out.json-valid", "out.toon-valid"],
    );
}

#[test]
fn list_empty_state_fails_without_zero_results() {
    fails_only("no-empty-state", "list.empty-state");
}

#[test]
fn list_fields_fails_on_too_many_default_fields() {
    fails_only("many-fields", "list.fields");
}

#[test]
fn list_fields_fails_without_a_fields_flag() {
    fails_only("no-fields-flag", "list.fields");
}

#[test]
fn list_truncate_fails_on_untruncated_text() {
    fails_only("no-truncate", "list.truncate");
}

#[test]
fn list_totals_fails_without_a_total() {
    fails_only("no-totals", "list.totals");
}

#[test]
fn proc_no_leftover_fails_when_teardown_leaves_a_process() {
    fails_only("leftover", "proc.no-leftover");
}

#[test]
fn a_rule_turned_off_with_a_reason_is_reported_and_not_run() {
    let got = check(
        Some("no-example"),
        "\n[off]\n\"help.example\" = \"the fixture has no examples yet\"\n",
    );
    assert!(got.failed.is_empty(), "got {:#}", got.json);
    assert_eq!(got.code, 0);
    assert_eq!(got.json["off"][0]["rule"], "help.example");
    assert_eq!(
        got.json["off"][0]["reason"],
        "the fixture has no examples yet"
    );
}

#[test]
fn input_no_prompt_fails_on_a_prompt_on_the_controlling_terminal() {
    fails_only("devtty-prompt", "input.no-prompt");
}

/// Run with FIXTURE_HANG: the fixture waits for input whenever `arg` is among its arguments.
fn hangs_on(arg: &str) {
    let dir = scratch("hang");
    let config = dir.join("clerical.toml");
    // timing: the timeout is what these runs are about: a short one, which the hang always reaches
    std::fs::write(&config, fixture_config_with(1, "")).unwrap();
    let out = Command::new(CLERICAL)
        .args(["check", "--json", "--config"])
        .arg(&config)
        .arg("--")
        .arg(fixture())
        .env("FIXTURE_STATE", &dir)
        .env("FIXTURE_HANG", arg)
        .env_remove("FIXTURE_FAULT")
        .output()
        .unwrap();
    let json: Value = serde_json::from_slice(&out.stdout).unwrap();
    let failed: BTreeSet<String> = json["failures"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["rule"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        failed,
        BTreeSet::from(["input.no-prompt".to_owned()]),
        "hang on {arg}: {json:#}"
    );
    let shown = json["failures"].to_string();
    assert!(
        shown.contains(arg) || arg == "bare",
        "hang on {arg}: the failure names the run: {json:#}"
    );
    assert_eq!(out.status.code(), Some(1));
}

#[test]
fn input_no_prompt_fails_on_a_timeout_in_the_bare_run() {
    hangs_on("bare");
}

#[test]
fn input_no_prompt_fails_on_a_timeout_in_the_unknown_flag_run() {
    hangs_on("--clerical-no-such-flag");
}

#[test]
fn input_no_prompt_fails_on_a_timeout_in_the_help_run() {
    hangs_on("--help");
}

#[test]
fn input_no_prompt_fails_on_a_timeout_in_the_json_run() {
    hangs_on("--json");
}

#[test]
fn input_no_prompt_fails_on_a_timeout_in_the_empty_list_run() {
    hangs_on("none");
}

#[test]
fn input_no_prompt_fails_on_a_timeout_in_the_fields_run() {
    hangs_on("--fields");
}

#[test]
fn input_no_prompt_fails_on_a_timeout_in_the_full_run() {
    hangs_on("--full");
}

#[test]
fn home_bare_run_fails_on_a_bare_usage_line() {
    fails_only("usage-home", "home.bare-run");
}

#[test]
fn help_example_fails_on_the_word_without_an_examples_section() {
    fails_only("example-word", "help.example");
}

#[test]
fn list_empty_state_fails_on_ten_results() {
    fails_only("ten-results", "list.empty-state");
}

#[test]
fn list_fields_fails_when_the_default_list_is_empty() {
    // With no items there is nothing to cut either.
    fails_with("empty-default", &["list.fields", "list.truncate"]);
}

#[test]
fn list_truncate_fails_without_the_size() {
    fails_only("no-size", "list.truncate");
}

#[test]
fn proc_no_leftover_finds_a_process_that_cleared_its_environment() {
    fails_only("leftover-noenv", "proc.no-leftover");
}
