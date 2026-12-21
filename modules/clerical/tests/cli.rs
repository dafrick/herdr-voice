//! clerical's own CLI: it passes its own checks, and its errors and exit codes follow ADR 0004.

use std::path::Path;
use std::process::{Command, Output};

use serde_json::Value;

const CLERICAL: &str = env!("CARGO_BIN_EXE_clerical");

fn clerical(args: &[&str]) -> Output {
    Command::new(CLERICAL).args(args).output().unwrap()
}

fn json(out: &Output) -> Value {
    let stdout = String::from_utf8_lossy(&out.stdout);
    serde_json::from_str(&stdout).unwrap_or_else(|e| panic!("invalid JSON ({e}):\n{stdout}"))
}

fn scratch_file(name: &str, text: &str) -> String {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("cli-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(name);
    std::fs::write(&path, text).unwrap();
    path.display().to_string()
}

#[test]
fn clerical_passes_its_own_checks() {
    let config = Path::new(env!("CARGO_MANIFEST_DIR")).join("clerical.toml");
    let out = clerical(&[
        "check",
        "--json",
        "--config",
        config.to_str().unwrap(),
        "--",
        CLERICAL,
    ]);
    let report = json(&out);
    assert_eq!(
        report["total"], 0,
        "clerical fails its own checks: {report:#}"
    );
    assert_eq!(out.status.code(), Some(0));
}

#[test]
fn an_unknown_flag_is_a_structured_usage_error() {
    let out = clerical(&["rules", "--nope", "--json"]);
    assert_eq!(out.status.code(), Some(2));
    assert!(
        json(&out)["error"]["message"]
            .as_str()
            .unwrap()
            .contains("--nope")
    );
    assert_eq!(String::from_utf8_lossy(&out.stderr).lines().count(), 1);
}

#[test]
fn an_unknown_field_is_a_usage_error() {
    let out = clerical(&["rules", "--fields", "id,colour", "--json"]);
    assert_eq!(out.status.code(), Some(2));
    assert!(
        json(&out)["error"]["message"]
            .as_str()
            .unwrap()
            .contains("colour")
    );
}

#[test]
fn a_rule_turned_off_without_a_reason_is_a_config_error() {
    let config = scratch_file("no-reason.toml", "[off]\n\"help.example\" = \"\"\n");
    let out = clerical(&["check", "--json", "--config", &config, "--", CLERICAL]);
    assert_eq!(out.status.code(), Some(1));
    assert!(
        json(&out)["error"]["message"]
            .as_str()
            .unwrap()
            .contains("needs a reason")
    );
}

#[test]
fn turning_off_an_unknown_rule_is_a_config_error() {
    let config = scratch_file(
        "unknown-rule.toml",
        "[off]\n\"no.such-rule\" = \"because\"\n",
    );
    let out = clerical(&["check", "--json", "--config", &config, "--", CLERICAL]);
    assert_eq!(out.status.code(), Some(1));
    assert!(
        json(&out)["error"]["message"]
            .as_str()
            .unwrap()
            .contains("no rule named no.such-rule")
    );
}

#[test]
fn a_command_that_does_not_exist_is_an_error() {
    let config = scratch_file("empty.toml", "");
    let out = clerical(&[
        "check",
        "--json",
        "--config",
        &config,
        "--",
        "/no/such/command",
    ]);
    assert_eq!(out.status.code(), Some(1));
    assert!(
        json(&out)["error"]["message"]
            .as_str()
            .unwrap()
            .contains("cannot run /no/such/command")
    );
}

#[test]
fn failures_are_a_structured_error_with_a_list() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/fixture-cli");
    // timing: the hang ceiling; a passing run never waits that long
    let config = scratch_file("fixture.toml", "timeout = 60\n");
    let out = Command::new(CLERICAL)
        .args(["check", "--config", &config, "--"])
        .arg(&fixture)
        .env("FIXTURE_FAULT", "no-example")
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    // Without a terminal and without --json: TOON with the failures, an error and a next step.
    let stdout = String::from_utf8_lossy(&out.stdout);
    let toon: Value = toon_format::decode_strict(stdout.trim_end()).unwrap();
    assert_eq!(toon["failures"][0]["rule"], "help.example");
    assert_eq!(toon["error"]["message"], "1 failure");
    assert!(
        toon["next"][0]
            .as_str()
            .unwrap()
            .starts_with("clerical rules help.example")
    );
    assert_eq!(String::from_utf8_lossy(&out.stderr).lines().count(), 1);
}

#[test]
fn an_absurd_timeout_is_a_config_error() {
    let config = scratch_file("timeout.toml", "timeout = 100000\n");
    let out = clerical(&["check", "--json", "--config", &config, "--", CLERICAL]);
    assert_eq!(out.status.code(), Some(1));
    assert!(
        json(&out)["error"]["message"]
            .as_str()
            .unwrap()
            .contains("timeout")
    );
}

#[test]
fn a_usage_error_keeps_all_of_clap_s_message() {
    let out = clerical(&["check", "--json"]);
    assert_eq!(out.status.code(), Some(2));
    let error = &json(&out)["error"];
    assert!(
        error["message"].as_str().unwrap().contains("required"),
        "{error:#}"
    );
    assert!(
        error["detail"].as_str().unwrap().contains("Usage:"),
        "{error:#}"
    );
    assert_eq!(String::from_utf8_lossy(&out.stderr).lines().count(), 1);
}
