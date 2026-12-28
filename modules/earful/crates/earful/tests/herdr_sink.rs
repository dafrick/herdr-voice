//! The herdr-terminal sink against a real herdr-core (task 6.3): a shell and a fake agent in terminals of an
//! isolated core, and a terminal on a second core joined as a machine.
//!
//! Every core here has its own `HC_SESSION`, `HOME` and XDG folders under the temp folder, and every `hc` runs
//! with a cleared environment, so the machine's own herdr-core is never reached. Needs `hc` on PATH (the dev
//! shell has it on Linux); without it the tests are skipped, except in CI, where they fail.
// Empty without the `sink-herdr` feature (on by default), which provides the herdr-terminal sink.
#![cfg(feature = "sink-herdr")]

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// The hang ceiling, shared with the other tests.
#[path = "common/hang.rs"]
#[expect(dead_code, reason = "this test uses only part of the hang helpers")]
mod hang;
/// The watchdog that stops a core whatever ends the test (#158).
#[path = "common/reaper.rs"]
#[expect(dead_code, reason = "this test uses only part of the watchdog")]
mod reaper;
/// A test's own folder in TMPDIR, removed when dropped (#219).
#[path = "common/scratch.rs"]
mod scratch;

use earful::sink::herdr::{HcConnector, HerdrSink};
use earful::sink::{CheckError, Clipboard, ClipboardError, DeliverOptions, Sink};
use earful_proto::types::{Delivery, Note, NoteCode, OutcomeCode, Reason, Target};
use serde_json::Value;

/// A fake agent: raw mode, optionally bracketed paste, a prompt, then every byte it reads into `$1`. A resize
/// (SIGWINCH) is written to `$1.winch`.
const AGENT: &str = r#"out=$1
stty raw -echo
trap 'echo winch >> "$out.winch"' WINCH
[ "$2" = bracketed ] && printf '\033[?2004h'
printf 'agent> '
exec 3<&0
cat <&3 > "$out" &
pid=$!
while kill -0 "$pid" 2>/dev/null; do wait "$pid"; done
"#;

/// An interactive bash (`$2`) with a known prompt; `$1 = off` turns its bracketed paste off.
const SHELL: &str = r#"printf 'set enable-bracketed-paste %s\n' "$1" > "$HOME/inputrc"
export INPUTRC="$HOME/inputrc" PS1='snk$ '
exec "$2" --norc --noprofile -i
"#;

/// A bash with readline (the dev shell's own bash has none, so it never turns bracketed paste on): the first of
/// the usual places whose `bind` works. Skipped when there is none, except in CI.
fn interactive_bash() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = [
        "/bin/bash",
        "/usr/bin/bash",
        "/run/current-system/sw/bin/bash",
    ]
    .map(PathBuf::from)
    .to_vec();
    if let Ok(sh) = std::fs::canonicalize("/bin/sh") {
        candidates.extend(sh.parent().map(|d| d.join("bash")));
    }
    if let Some(path) = std::env::var_os("PATH") {
        candidates.extend(std::env::split_paths(&path).map(|d| d.join("bash")));
    }
    let found = candidates.into_iter().find(|bash| {
        Command::new(bash)
            .args(["--norc", "--noprofile", "-c", "bind -V"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    });
    if found.is_none() {
        assert!(
            std::env::var_os("CI").is_none(),
            "no bash with readline found"
        );
        eprintln!("skipped: no bash with readline found");
    }
    found
}

/// Where cores' folders go: the temp folder, or `/tmp` when the temp folder is so long that herdr-core's
/// holder socket (`run/herdr-core/snk.holder.<8 hex>.sock` under a core's folder) would pass the 107-byte limit
/// of a Unix socket path.
fn scratch_base() -> PathBuf {
    let temp = std::env::temp_dir();
    let longest = temp.join("snk-hc-4294967295-4294967295/run/herdr-core/snk.holder.00000000.sock");
    if longest.as_os_str().len() <= 100 {
        return temp;
    }
    let tmp = PathBuf::from("/tmp");
    assert!(
        tmp.is_dir(),
        "the temp folder {} is too long for socket paths and there is no /tmp",
        temp.display()
    );
    tmp
}

/// Whether any process of ours has `needle` in its environment (a core started for that folder would).
fn process_with_env(needle: &str) -> bool {
    let Ok(procs) = std::fs::read_dir("/proc") else {
        return false;
    };
    procs.flatten().any(|p| {
        let me = std::process::id().to_string();
        p.file_name() != me.as_str()
            && std::fs::read(p.path().join("environ"))
                .is_ok_and(|env| env.windows(needle.len()).any(|w| w == needle.as_bytes()))
    })
}

fn find_hc() -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|d| d.join("hc"))
        .find(|p| p.is_file())
}

/// An isolated herdr-core, stopped and removed on drop. Its watchdog kills whatever of it is left, and removes its
/// folder, when the test ends in any way, even one where no Drop runs (#158).
struct Core {
    root: PathBuf,
    hc: PathBuf,
    _reaper: reaper::Reaper,
}

impl Core {
    /// A new core, or `None` (skip) without `hc` outside CI.
    fn start() -> Option<Core> {
        let core = Core::stopped()?;
        core.json(&["server", "start"]);
        Some(core)
    }

    /// The folders and scripts of a core that is not started.
    fn stopped() -> Option<Core> {
        let Some(hc) = find_hc() else {
            assert!(
                std::env::var_os("CI").is_none(),
                "hc is not on PATH; CI runs these tests in the dev shell"
            );
            eprintln!("skipped: hc is not on PATH (the Linux dev shell has it)");
            return None;
        };
        static N: AtomicU32 = AtomicU32::new(0);
        let name = format!(
            "snk-hc-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        );
        let root = scratch_base().join(name);
        let _ = std::fs::remove_dir_all(&root);
        for dir in ["run", "state", "config", "home"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("agent.sh"), AGENT).unwrap();
        std::fs::write(root.join("shell.sh"), SHELL).unwrap();
        let reaper = reaper::Reaper::new("XDG_RUNTIME_DIR", path(&root.join("run")), Some(&root));
        Some(Core {
            root,
            hc,
            _reaper: reaper,
        })
    }

    /// The socket this core listens on.
    fn socket(&self) -> PathBuf {
        self.root.join("run/herdr-core/snk.sock")
    }

    /// The environment every `hc` of this core gets, and nothing else.
    fn env(&self) -> Vec<(OsString, OsString)> {
        let r = &self.root;
        let path = std::env::var_os("PATH").unwrap_or_default();
        [
            ("PATH", path),
            ("HOME", r.join("home").into()),
            ("SHELL", "/bin/sh".into()),
            ("HC_SESSION", "snk".into()),
            ("XDG_RUNTIME_DIR", r.join("run").into()),
            ("XDG_STATE_HOME", r.join("state").into()),
            ("XDG_CONFIG_HOME", r.join("config").into()),
            ("HERDR_TELEMETRY", "0".into()),
            ("DO_NOT_TRACK", "1".into()),
        ]
        .into_iter()
        .map(|(k, v)| (k.into(), v))
        .collect()
    }

    fn hc(&self, args: &[&str]) -> Output {
        Command::new(&self.hc)
            .env_clear()
            .envs(self.env())
            .args(args)
            .stdin(Stdio::null())
            .output()
            .unwrap()
    }

    fn json(&self, args: &[&str]) -> Value {
        let out = self.hc(&[&["--json"], args].concat());
        assert!(
            out.status.success(),
            "hc {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).unwrap()
    }

    fn connector(&self) -> HcConnector {
        HcConnector {
            program: self.hc.clone(),
            clear_env: true,
            env: self.env(),
        }
    }

    fn file(&self, name: &str) -> PathBuf {
        self.root.join(name)
    }

    /// Run `argv` in a new terminal (on `machine` when given) and wait until its screen shows `ready` (`hc read`
    /// trims trailing spaces).
    fn run(&self, machine: Option<&str>, argv: &[&str], ready: &str) -> String {
        let mut args = vec!["run", "--bg", "--no-notify"];
        if let Some(m) = machine {
            args.extend(["--on", m]);
        }
        args.extend(argv);
        let address = self.json(&args)["address"].as_str().unwrap().to_owned();
        wait_until(&format!("{address} shows {ready:?}"), || {
            self.screen(&address).contains(ready)
        });
        address
    }

    /// A fake agent; returns its address and the file it records into.
    fn agent(&self, machine: Option<&str>, name: &str, bracketed: bool) -> (String, PathBuf) {
        let out = self.file(name);
        let script = self.file("agent.sh");
        let mode = if bracketed { "bracketed" } else { "plain" };
        let address = self.run(machine, &["sh", path(&script), path(&out), mode], "agent>");
        (address, out)
    }

    /// An interactive bash with bracketed paste on or off.
    fn bash(&self, bash: &Path, bracketed: bool) -> String {
        let script = self.file("shell.sh");
        let mode = if bracketed { "on" } else { "off" };
        let address = self.run(None, &["sh", path(&script), mode, path(bash)], "snk$");
        // Readline may turn bracketed paste on just after drawing the prompt.
        std::thread::sleep(Duration::from_millis(500));
        address
    }

    fn screen(&self, address: &str) -> String {
        String::from_utf8_lossy(&self.hc(&["read", address]).stdout).into_owned()
    }

    fn size(&self, address: &str) -> (u64, u64) {
        let t = self.json(&["get", address]);
        (t["cols"].as_u64().unwrap(), t["rows"].as_u64().unwrap())
    }
}

impl Drop for Core {
    fn drop(&mut self) {
        let _ = self.hc(&["server", "stop"]);
        // The watchdog (dropped after this) kills what is left and removes the folder.
    }
}

fn path(p: &Path) -> &str {
    p.to_str().unwrap()
}

/// Polls `done` until it holds, up to `HANG`.
fn wait_until(what: &str, done: impl FnMut() -> bool) {
    assert!(hang::wait(done), "timed out waiting until {what}");
}

/// Wait until `file` holds at least `want` bytes, and return what it holds.
fn recorded(file: &Path, want: usize) -> Vec<u8> {
    wait_until(&format!("{} has {want} bytes", file.display()), || {
        std::fs::metadata(file).is_ok_and(|m| m.len() as usize >= want)
    });
    // Anything else (a stray Enter) would arrive with it; give it a moment.
    std::thread::sleep(Duration::from_millis(200));
    std::fs::read(file).unwrap()
}

#[derive(Default)]
struct TestClipboard {
    copied: Mutex<Vec<String>>,
    broken: bool,
}

impl Clipboard for TestClipboard {
    fn set_text(&self, text: &str) -> Result<(), ClipboardError> {
        if self.broken {
            return Err(ClipboardError::Unavailable("none in this test".into()));
        }
        self.copied.lock().unwrap().push(text.into());
        Ok(())
    }
}

fn sink(core: &Core) -> (HerdrSink, Arc<TestClipboard>) {
    let clipboard = Arc::new(TestClipboard::default());
    (
        HerdrSink::new(core.connector(), clipboard.clone()),
        clipboard,
    )
}

fn target(address: &str) -> Target {
    match address.split_once('/') {
        Some((machine, terminal)) => Target {
            terminal: terminal.into(),
            machine: Some(machine.into()),
        },
        None => Target {
            terminal: address.into(),
            machine: None,
        },
    }
}

fn deliver(sink: &HerdrSink, address: &str, text: &str) -> Delivery {
    let target = target(address);
    assert_eq!(sink.check(Some(&target)), Ok(()), "check at start");
    sink.deliver(
        text,
        &DeliverOptions {
            target: Some(&target),
        },
    )
}

fn inserted(notes: Vec<Note>) -> Delivery {
    Delivery {
        code: OutcomeCode::Inserted,
        reason: None,
        notes,
        detail: None,
    }
}

fn joined() -> Note {
    Note {
        code: NoteCode::JoinedLines,
        reason: None,
    }
}

#[test]
fn a_fake_agent_gets_one_bracketed_paste_and_no_enter() {
    let Some(core) = Core::start() else { return };
    let (sink, clipboard) = sink(&core);
    let (agent, out) = core.agent(None, "agent.bin", true);
    let size = core.size(&agent);

    let text = "Fix the parser\nand add a test\x1b[201~\x1b[31m\x07\r\n";
    assert_eq!(deliver(&sink, &agent, text), inserted(vec![joined()]));

    let want = "\x1b[200~Fix the parser and add a test[201~[31m\x1b[201~";
    let got = recorded(&out, want.len());
    assert_eq!(String::from_utf8_lossy(&got), want);
    assert!(
        !got.contains(&b'\r') && !got.contains(&b'\n'),
        "no line break"
    );
    assert_eq!(core.size(&agent), size, "not resized");
    assert!(
        !core.file("agent.bin.winch").exists(),
        "the program saw no resize"
    );
    assert!(clipboard.copied.lock().unwrap().is_empty());
}

#[test]
fn without_bracketed_paste_the_agent_gets_one_typed_line() {
    let Some(core) = Core::start() else { return };
    let (sink, _) = sink(&core);
    let (agent, out) = core.agent(None, "plain.bin", false);

    assert_eq!(
        deliver(&sink, &agent, "one\ntwo\tthree"),
        inserted(vec![joined()])
    );
    let got = recorded(&out, "one two three".len());
    assert_eq!(String::from_utf8_lossy(&got), "one two three");

    assert_eq!(
        deliver(&sink, &agent, " four"),
        inserted(vec![]),
        "one line: no note"
    );
    let got = recorded(&out, "one two three four".len());
    assert!(!got.contains(&b'\r') && !got.contains(&b'\n'), "{got:?}");
    assert!(!core.file("plain.bin.winch").exists());
}

#[test]
fn a_shell_with_bracketed_paste_gets_one_line_it_does_not_run() {
    let Some(core) = Core::start() else { return };
    let Some(bash) = interactive_bash() else {
        return;
    };
    let (sink, _) = sink(&core);
    let shell = core.bash(&bash, true);
    let size = core.size(&shell);

    assert_eq!(
        deliver(&sink, &shell, "echo snk-ran-$((6*7))\necho second"),
        inserted(vec![joined()])
    );
    wait_until("the paste shows", || {
        core.screen(&shell).contains("echo second")
    });
    std::thread::sleep(Duration::from_millis(300));
    let screen = core.screen(&shell);
    assert!(
        screen.contains("snk$ echo snk-ran-$((6*7)) echo second"),
        "{screen}"
    );
    assert!(!screen.contains("snk-ran-42"), "the shell ran it: {screen}");
    assert_eq!(core.size(&shell), size);
}

#[test]
fn a_shell_without_bracketed_paste_gets_one_line_it_does_not_run() {
    let Some(core) = Core::start() else { return };
    let Some(bash) = interactive_bash() else {
        return;
    };
    let (sink, _) = sink(&core);
    let shell = core.bash(&bash, false);

    assert_eq!(
        deliver(&sink, &shell, "echo snk-ran-$((6*7))\necho second"),
        inserted(vec![joined()])
    );
    wait_until("the line shows", || {
        core.screen(&shell).contains("echo second")
    });
    std::thread::sleep(Duration::from_millis(300));
    let screen = core.screen(&shell);
    assert!(
        screen.contains("snk$ echo snk-ran-$((6*7)) echo second"),
        "{screen}"
    );
    assert!(!screen.contains("snk-ran-42"), "the shell ran it: {screen}");
}

#[test]
fn a_terminal_that_is_gone_falls_back_to_the_clipboard() {
    let Some(core) = Core::start() else { return };
    let (sink, clipboard) = sink(&core);
    let (agent, _) = core.agent(None, "gone.bin", true);
    let t = target(&agent);
    assert_eq!(sink.check(Some(&t)), Ok(()));
    core.json(&["kill", &agent]);

    let d = sink.deliver("two\nlines", &DeliverOptions { target: Some(&t) });
    assert_eq!(
        d,
        Delivery {
            code: OutcomeCode::FallbackCopied,
            reason: Some(Reason::TargetGone),
            notes: vec![],
            detail: None,
        }
    );
    assert_eq!(*clipboard.copied.lock().unwrap(), vec!["two lines"]);

    let broken = HerdrSink::new(
        core.connector(),
        Arc::new(TestClipboard {
            broken: true,
            ..Default::default()
        }),
    );
    let d = broken.deliver("two\nlines", &DeliverOptions { target: Some(&t) });
    assert_eq!(
        d,
        Delivery {
            code: OutcomeCode::Kept,
            reason: Some(Reason::TargetGone),
            notes: vec![],
            detail: Some("the clipboard is not available: none in this test".into()),
        }
    );
}

#[test]
fn unknown_terminals_are_refused_at_start() {
    let Some(core) = Core::start() else { return };
    let (sink, _) = sink(&core);
    assert_eq!(
        sink.check(Some(&target("t99"))),
        Err(CheckError::TargetNotFound)
    );
    assert_eq!(
        sink.check(Some(&target("nowhere/t1"))),
        Err(CheckError::TargetNotFound)
    );
    let missing = HerdrSink::new(
        HcConnector {
            program: core.file("no-hc-here"),
            clear_env: true,
            env: core.env(),
        },
        Arc::new(TestClipboard::default()),
    );
    assert_eq!(
        missing.check(Some(&target("t1"))),
        Err(CheckError::SinkUnavailable)
    );
}

#[test]
fn a_terminal_on_a_joined_machine_gets_the_paste() {
    // The remote first, so the local core goes first at the end: stopped later, it would start the remote's core
    // again to reconnect (#158).
    let Some(remote) = Core::start() else { return };
    let Some(local) = Core::start() else { return };
    // The "machine" is the second core, reached through a command that runs hc's shell line in its environment.
    let env: Vec<String> = remote
        .env()
        .iter()
        .map(|(k, v)| format!("{}='{}'", k.to_string_lossy(), v.to_string_lossy()))
        .collect();
    let via = format!(
        "eval \"line=\\${{$#}}\"\nexec env -i {} sh -c \"$line\"\n",
        env.join(" ")
    );
    std::fs::write(local.file("via.sh"), via).unwrap();
    let via = format!("sh {}", path(&local.file("via.sh")));
    local.json(&["machine", "add", "--name", "box", "--temp", "--via", &via]);
    wait_until("box is connected", || {
        local.json(&["machine", "ls"])["machines"][0]["state"] == "connected"
    });

    let (agent, out) = local.agent(Some("box"), "remote.bin", true);
    assert!(agent.starts_with("box/"), "{agent}");
    let (sink, _) = sink(&local);
    assert_eq!(
        deliver(&sink, &agent, "over\nthere"),
        inserted(vec![joined()])
    );
    let want = "\x1b[200~over there\x1b[201~";
    assert_eq!(String::from_utf8_lossy(&recorded(&out, want.len())), want);
    assert!(!local.file("remote.bin.winch").exists());
}

#[test]
fn without_a_running_core_none_is_started() {
    let Some(core) = Core::stopped() else { return };
    let (sink, clipboard) = sink(&core);
    let t = target("t1");
    assert_eq!(sink.check(Some(&t)), Err(CheckError::TargetNotFound));
    let d = sink.deliver("hello", &DeliverOptions { target: Some(&t) });
    assert_eq!(
        d,
        Delivery {
            code: OutcomeCode::FallbackCopied,
            reason: Some(Reason::TargetGone),
            notes: vec![],
            detail: None,
        }
    );
    assert_eq!(*clipboard.copied.lock().unwrap(), vec!["hello"]);
    std::thread::sleep(Duration::from_millis(300));
    assert!(!core.socket().exists(), "a core was started");
    assert!(
        !process_with_env(path(&core.root)),
        "a process was started for this core"
    );
    // The check itself works: a core that is started is seen.
    core.json(&["server", "start"]);
    assert!(core.socket().exists() && process_with_env(path(&core.root)));
}

#[test]
fn exactly_64_kib_is_one_paste_and_more_falls_back() {
    let Some(core) = Core::start() else { return };
    let (sink, clipboard) = sink(&core);
    let (agent, out) = core.agent(None, "big.bin", true);
    let limit = "a".repeat(64 * 1024);
    assert_eq!(deliver(&sink, &agent, &limit), inserted(vec![]));
    let want = format!("\x1b[200~{limit}\x1b[201~");
    let got = recorded(&out, want.len());
    assert!(
        got == want.as_bytes(),
        "got {} bytes, want {}",
        got.len(),
        want.len()
    );

    let over = "a".repeat(64 * 1024 + 1);
    let d = deliver(&sink, &agent, &over);
    assert_eq!(
        d,
        Delivery {
            code: OutcomeCode::FallbackCopied,
            reason: Some(Reason::TooLarge),
            notes: vec![],
            detail: None,
        }
    );
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(
        std::fs::read(&out).unwrap().len(),
        want.len(),
        "nothing more was typed"
    );
    assert_eq!(*clipboard.copied.lock().unwrap(), vec![over]);
}

#[test]
fn names_are_refused_even_when_a_terminal_has_one() {
    let Some(core) = Core::start() else { return };
    let (sink, _) = sink(&core);
    let named = core.json(&[
        "run",
        "--bg",
        "--no-notify",
        "--name",
        "reviewer",
        "sh",
        "-c",
        "exec sleep infinity",
    ]);
    assert!(named["address"].is_string());
    assert_eq!(
        sink.check(Some(&target("reviewer"))),
        Err(CheckError::InvalidTarget)
    );
}

/// Where an inner test of `a_test_that_dies_with_a_core_running_leaves_nothing_behind` writes its core's folder.
const INNER_OUT: &str = "EARFUL_TEST_INNER_OUT";

#[test]
fn a_test_that_dies_with_a_core_running_leaves_nothing_behind() {
    // #158: a test that fails (a panic, so Drop runs) or is killed (a timeout, Ctrl-C: no Drop) part way, with a
    // core and a terminal running, leaves no herdr-core and no folder behind.
    if Core::stopped().is_none() {
        return;
    }
    for inner in ["fails_with_a_core_running", "is_killed_with_a_core_running"] {
        let dir = scratch::Scratch::new(&format!("snk-inner-{inner}"));
        let out = dir.join("out");
        let run = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "--ignored", inner])
            .env(INNER_OUT, &out)
            .output()
            .unwrap();
        assert!(!run.status.success(), "{inner} passed");
        let written =
            std::fs::read_to_string(&out).unwrap_or_else(|e| panic!("{inner} wrote nothing: {e}"));
        let root = Path::new(&written);
        let run = root.join("run");
        let gone = hang::wait(|| hang::left_behind("XDG_RUNTIME_DIR", path(&run)).is_empty());
        let left = hang::left_behind("XDG_RUNTIME_DIR", path(&run));
        for pid in &left {
            let _ = Command::new("kill")
                .arg("-KILL")
                .arg(pid.to_string())
                .status();
        }
        assert!(gone, "{inner} left {left:?} running");
        assert!(
            hang::wait(|| !root.exists()),
            "{inner} left {}",
            root.display()
        );
    }
}

/// A core with a terminal, its folder written to `INNER_OUT`.
fn inner_core() -> Core {
    let core = Core::start().expect("hc, as the outer test found");
    core.run(None, &["sh", "-c", "echo up; exec sleep infinity"], "up");
    let out = std::env::var_os(INNER_OUT).expect("run by its outer test");
    std::fs::write(out, path(&core.root)).unwrap();
    core
}

#[test]
#[ignore = "a_test_that_dies_with_a_core_running_leaves_nothing_behind runs it, and expects it to fail"]
fn fails_with_a_core_running() {
    let _core = inner_core();
    panic!("the inner test fails with its core running");
}

#[test]
#[ignore = "a_test_that_dies_with_a_core_running_leaves_nothing_behind runs it, and expects it to die"]
fn is_killed_with_a_core_running() {
    let _core = inner_core();
    // As a timeout or Ctrl-C would: no Drop runs.
    let _ = Command::new("kill")
        .arg("-KILL")
        .arg(std::process::id().to_string())
        .status();
    // timing: only the SIGKILL above ends this; a poll interval, not a limit
    std::thread::sleep(hang::HANG);
}
