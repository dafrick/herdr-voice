//! The release's `earful` runs every command itself (isolate-speech-engine design 9): `serve` no longer hands over to
//! another build of the service, whatever `libexec/` holds, `EARFUL_VARIANT` or `backend` says; they choose the worker
//! build instead (`earful::worker::choice`, tested there and in `tests/install.rs`).

use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use sha2::Digest;

#[path = "common/scratch.rs"]
mod scratch;
use scratch::Scratch;

const BIN: &str = env!("CARGO_BIN_EXE_earful");

/// A folder laid out like a release: `earful` and the given fake builds in `libexec/`.
///
/// Every executable here is written by a child process. Written from this one, a child that another test forks
/// at that moment inherits the open file until it execs, and running the file then fails with "text file busy"
/// (ETXTBSY). Renaming would not help: the open file is the same inode.
fn release(name: &str, fakes: &[(&str, &str)]) -> Scratch {
    let root = Scratch::new(&format!("earful-release-{name}"));
    fs::create_dir_all(root.join("libexec")).unwrap();
    let copied = Command::new("cp")
        .arg(BIN)
        .arg(root.join("earful"))
        .status()
        .unwrap();
    assert!(copied.success());
    for (file, body) in fakes {
        let mut child = Command::new("sh")
            .args(["-c", "cat > \"$1\" && chmod 755 \"$1\"", "sh"])
            .arg(root.join("libexec").join(file))
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        write!(stdin, "#!/bin/sh\n{body}\n").unwrap();
        drop(stdin);
        assert!(child.wait().unwrap().success());
    }
    root
}

/// Runs the release's `earful` with its own config folder (`root/config`) and `env`; returns stdout.
fn run(root: &Path, args: &[&str], env: &[(&str, &str)]) -> String {
    let out = Command::new(root.join("earful"))
        .args(args)
        .env_remove("EARFUL_PROBE_VULKAN")
        .env_remove("EARFUL_VARIANT")
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("XDG_DATA_HOME", root.join("data"))
        .envs(env.iter().copied())
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    String::from_utf8(out.stdout).unwrap()
}

/// Service builds of an older release in `libexec/`, each printing its name if it ever runs.
const OLD_BUILDS: &[(&str, &str)] = &[
    ("earful-vulkan", "echo \"vulkan $*\""),
    ("earful-v3", "echo \"v3 $*\""),
];

#[test]
fn serve_never_hands_over_to_another_build_of_the_service() {
    let root = release("no-hand-over", OLD_BUILDS);
    for (variant, backend) in [
        ("", "auto"),
        ("", "gpu"),
        ("", "cpu"),
        ("v3", "auto"),
        ("vulkan", "auto"),
    ] {
        let dir = root.join("config/earful");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("config.toml"),
            format!("backend = \"{backend}\"\n"),
        )
        .unwrap();
        let env: &[(&str, &str)] = if variant.is_empty() {
            &[]
        } else {
            &[("EARFUL_VARIANT", variant)]
        };
        let out = run(&root, &["serve", "--help"], env);
        assert!(
            out.contains("Run the service in the foreground"),
            "{variant} {backend}: {out}"
        );
    }
}

#[test]
fn the_vulkan_probe_variable_is_no_longer_a_command() {
    // `EARFUL_PROBE_VULKAN=1` made a build only probe for a GPU; the Vulkan worker's own start is the probe now.
    let root = release("no-probe", OLD_BUILDS);
    with_worker(&root);
    let out = run(
        &root,
        &["version", "--json"],
        &[("EARFUL_PROBE_VULKAN", "1")],
    );
    assert!(out.contains("\"protocol\""), "{out}");
}

/// Adds the test-mode worker (`just earful-test` builds it into `target/test-worker/`) to the release at `root`, with
/// its hash list, since `version` runs it (isolate-speech-engine design 5, 13).
fn with_worker(root: &Path) {
    let worker = root.join("libexec").join("earful-transcribe");
    let built =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/test-worker/earful-transcribe");
    assert!(
        Command::new("cp")
            .arg(built)
            .arg(&worker)
            .status()
            .unwrap()
            .success()
    );
    let hash: String = sha2::Sha256::digest(fs::read(&worker).unwrap())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    fs::write(
        root.join("libexec").join("earful-transcribe.sha256"),
        format!("{hash}  earful-transcribe\n"),
    )
    .unwrap();
}
