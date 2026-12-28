//! The worker built without `test-mode`, as every release is (`scripts/check/release.ts` refuses a release build
//! with it): none of the test-only switches or cues is in it, and its report-only mode (task 3.4) works.
#![cfg(not(feature = "test-mode"))]

mod report;

use std::process::{Command, Stdio};

const WORKER: &str = env!("CARGO_BIN_EXE_earful-transcribe");

#[test]
fn the_test_only_switches_are_unknown_arguments() {
    let pid = std::process::id().to_string();
    let models = std::env::temp_dir();
    let models = models.to_str().unwrap();
    for args in [
        &["--test-script", "/tmp/earful/script.json"][..],
        &["--self-test"],
        &["--landlock-abi", "0", "--report"],
    ] {
        let out = Command::new(WORKER)
            .args(["--service-pid", &pid, "--models", models])
            .args(args)
            .env_clear()
            .stdin(Stdio::null())
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert_eq!(out.status.code(), Some(2), "{args:?}: {stderr}");
        assert!(stderr.contains("unknown argument"), "{args:?}: {stderr}");
    }
}

#[test]
fn the_fault_cues_are_not_in_the_binary() {
    let binary = std::fs::read(WORKER).unwrap();
    for text in [&b"test fault:"[..], b"oversized_reply", b"--test-script"] {
        assert!(
            !binary.windows(text.len()).any(|w| w == text),
            "{}",
            String::from_utf8_lossy(text)
        );
    }
}

#[test]
fn the_report_only_mode_reports_and_never_reads_its_channel() {
    let models = std::env::temp_dir();
    let (report, untouched) = report::report(&models, &[]);
    assert!(untouched, "it read its stdin");
    assert_eq!(report.version, env!("CARGO_PKG_VERSION"));
    assert!(
        report
            .sandbox
            .confined
            .contains(&earful_engine_ipc::message::Confined::Syscalls),
        "{report:?}"
    );
}
