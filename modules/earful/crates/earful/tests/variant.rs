//! The release layout's start-up choice (earful::variant): a copy of `earful` with fake builds in `libexec/`.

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

fn run(root: &Path, args: &[&str]) -> String {
    run_env(root, args, &[])
}

fn run_env(root: &Path, args: &[&str], env: &[(&str, &str)]) -> String {
    run_logged(root, args, env).0
}

/// Runs the release's `earful` with its own config folder (`root/config`); returns stdout and stderr.
fn run_logged(root: &Path, args: &[&str], env: &[(&str, &str)]) -> (String, String) {
    let out = Command::new(root.join("earful"))
        .args(args)
        .env_remove("EARFUL_PROBE_VULKAN")
        .env_remove("EARFUL_VARIANT")
        .env("XDG_CONFIG_HOME", root.join("config"))
        .envs(env.iter().copied())
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    (
        String::from_utf8(out.stdout).unwrap(),
        String::from_utf8(out.stderr).unwrap(),
    )
}

/// Writes `config.toml` for the release at `root`.
fn config(root: &Path, text: &str) {
    let dir = root.join("config").join("earful");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("config.toml"), text).unwrap();
}

/// A release with a Vulkan build whose probe passes and records that it ran, and a v3 build.
fn release_with_gpu(name: &str) -> Scratch {
    let probe = "if [ \"$EARFUL_PROBE_VULKAN\" = 1 ]; then touch \"$(dirname \"$0\")/probed\"; exit 0; fi\necho \"vulkan $*\"";
    release(
        name,
        &[("earful-vulkan", probe), ("earful-v3", "echo \"v3 $*\"")],
    )
}

#[test]
fn backend_cpu_runs_a_cpu_build_without_probing() {
    let root = release_with_gpu("backend-cpu");
    config(&root, "backend = \"cpu\"\n");
    let (out, log) = run_logged(&root, &["serve", "--help"], &[]);
    if earful::variant::cpu_has_v3() {
        assert_eq!(out, "v3 serve --help\n");
    } else {
        assert!(out.contains("Run the service in the foreground"), "{out}");
    }
    assert!(log.contains("backend = cpu in config.toml"), "{log}");
    assert!(!root.join("libexec/probed").exists(), "the GPU was probed");
}

#[test]
fn backend_gpu_without_a_device_warns_and_runs_on_the_cpu() {
    let root = release(
        "backend-gpu",
        &[
            ("earful-vulkan", &vulkan(1)),
            ("earful-v3", "echo \"v3 $*\""),
        ],
    );
    config(&root, "backend = \"gpu\"\n");
    let (_, log) = run_logged(&root, &["serve", "--help"], &[]);
    assert!(
        log.contains("earful: warning: running the") && log.contains("no Vulkan device answered"),
        "{log}"
    );
}

#[test]
fn earful_variant_wins_over_the_backend_setting() {
    let root = release_with_gpu("backend-forced");
    config(&root, "backend = \"cpu\"\n");
    let (out, log) = run_logged(&root, &["serve"], &[("EARFUL_VARIANT", "vulkan")]);
    assert_eq!(out, "vulkan serve\n");
    assert!(log.contains("EARFUL_VARIANT asks for it"), "{log}");
}

#[test]
fn a_config_that_is_not_valid_chooses_as_auto() {
    // The service it starts refuses the file, naming the setting; the choice does not say it twice.
    let root = release_with_gpu("backend-invalid");
    config(&root, "backend = \"cpu\"\nlimit_s = 0\n");
    assert_eq!(run(&root, &["serve"]), "vulkan serve\n");
}

/// A Vulkan build whose probe exits `probe`, and that prints its arguments otherwise.
fn vulkan(probe: u8) -> String {
    format!("if [ \"$EARFUL_PROBE_VULKAN\" = 1 ]; then exit {probe}; fi\necho \"vulkan $*\"")
}

#[test]
fn serve_hands_over_to_vulkan_when_a_device_starts() {
    let root = release(
        "vulkan",
        &[
            ("earful-vulkan", &vulkan(0)),
            ("earful-v3", "echo \"v3 $*\""),
        ],
    );
    assert_eq!(
        run(&root, &["serve", "--detach"]),
        "vulkan serve --detach\n"
    );
}

#[test]
fn serve_falls_back_to_the_cpu_build_for_this_cpu_without_vulkan() {
    let root = release(
        "cpu",
        &[
            ("earful-vulkan", &vulkan(127)),
            ("earful-v3", "echo \"v3 $*\""),
        ],
    );
    let out = run(&root, &["serve", "--help"]);
    if earful::variant::cpu_has_v3() {
        assert_eq!(out, "v3 serve --help\n");
    } else {
        assert!(out.contains("Run the service in the foreground"), "{out}");
    }
}

#[test]
fn serve_stays_on_the_entry_point_without_other_builds() {
    let root = release("baseline", &[]);
    assert!(run(&root, &["serve", "--help"]).contains("Run the service in the foreground"));
}

#[test]
fn other_commands_never_hand_over() {
    let root = release(
        "other",
        &[
            ("earful-vulkan", &vulkan(0)),
            ("earful-v3", "echo \"v3 $*\""),
        ],
    );
    with_worker(&root);
    let out = run_env(
        &root,
        &["version", "--json"],
        &[("XDG_DATA_HOME", &root.join("data").to_string_lossy())],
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

#[test]
fn the_chosen_build_starts_without_engine_variables() {
    // switch-to-transcribe-cpp design 4: transcribe.cpp reads `TRANSCRIBE_*` at run time, and
    // `TRANSCRIBE_DUMP_DIR` makes it write data derived from the person's audio to disk.
    let root = release(
        "engine-env",
        &[(
            "earful-v3",
            "echo \"v3 $*\"; env | grep '^TRANSCRIBE_' || true",
        )],
    );
    let out = run_env(
        &root,
        &["serve", "--detach"],
        &[
            ("EARFUL_VARIANT", "v3"),
            ("TRANSCRIBE_DUMP_DIR", "/nonexistent/dump"),
            ("TRANSCRIBE_NO_MMAP", "1"),
        ],
    );
    assert_eq!(out, "v3 serve --detach\n");
}

#[cfg(not(feature = "vulkan"))]
#[test]
fn the_probe_fails_in_a_build_without_vulkan() {
    let out = Command::new(BIN)
        .env("EARFUL_PROBE_VULKAN", "1")
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(out.stdout.is_empty());
}

#[test]
fn earful_variant_forces_a_build() {
    let fakes = [
        ("earful-vulkan", vulkan(0)),
        ("earful-v3", "echo \"v3 $*\"".to_owned()),
    ];
    let fakes: Vec<(&str, &str)> = fakes.iter().map(|(f, b)| (*f, b.as_str())).collect();
    let root = release("forced", &fakes);
    let cpu = run_env(&root, &["serve", "--help"], &[("EARFUL_VARIANT", "cpu")]);
    assert!(cpu.contains("Run the service in the foreground"), "{cpu}");
    assert_eq!(
        run_env(&root, &["serve"], &[("EARFUL_VARIANT", "v3")]),
        "v3 serve\n"
    );
}

#[test]
fn only_probe_vulkan_1_is_a_probe() {
    let root = release("probe-0", &[]);
    with_worker(&root);
    let out = Command::new(root.join("earful"))
        .args(["version", "--json"])
        .env("EARFUL_PROBE_VULKAN", "0")
        .env("XDG_DATA_HOME", root.join("data"))
        .output()
        .unwrap();
    assert!(out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).contains("\"protocol\""));
}
