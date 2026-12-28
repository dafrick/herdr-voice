use super::*;
use std::path::Path;

fn parse(json: &str) -> Script {
    Script::parse(json, Path::new("/x")).unwrap()
}

/// Every field a journey's script can hold today, so a move or a refactor that drops one fails here.
#[test]
fn todays_scripts_still_parse() {
    let s = parse(
        r#"{
          "version": 1,
          "earful_version": "0.1.0",
          "gpu_support": true,
          "audio": {
            "source": "wav", "path": "hello.wav", "at_end": "stop", "device": "USB Mic",
            "until": "end", "holds": [{ "at_ms": 800, "until": "speak-1" }]
          },
          "open_delay_ms": 10,
          "open_until": "opened",
          "first_audio_delay_ms": 20,
          "start_delay_ms": 30,
          "transcripts": [
            { "result": "text", "text": "hello world", "delay_ms": 500, "until": "release" },
            { "result": "no_speech", "delay_ms": 1 },
            { "result": "error", "detail": "model crashed", "delay_ms": 100 }
          ],
          "clipboard": { "to": "file", "path": "clipboard.txt" },
          "models": [
            { "id": "base", "url": "http://127.0.0.1:1/base", "sha256": "SHA", "size_bytes": 3, "english_only": true },
            { "id": "silero", "url": "http://127.0.0.1:1/vad", "sha256": "SHA", "size_bytes": 2, "vad": true }
          ]
        }"#
        .replace("SHA", &"a".repeat(64))
        .as_str(),
    );
    assert_eq!(s.reported_version(), "0.1.0");
    assert!(s.gpu_support);
    assert_eq!(
        s.audio,
        ScriptAudio::Wav {
            path: "/x/hello.wav".into(),
            at_end: AtEnd::Stop,
            device: Some("USB Mic".into()),
            until: Some("/x/end".into()),
            holds: vec![ScriptHold {
                at_ms: 800,
                until: "/x/speak-1".into()
            }],
        }
    );
    assert_eq!(
        (s.open_delay_ms, s.first_audio_delay_ms, s.start_delay_ms),
        (10, 20, 30)
    );
    assert_eq!(s.open_until.as_deref(), Some(Path::new("/x/opened")));
    assert_eq!(
        s.transcripts,
        [
            ScriptedResult::Text {
                text: "hello world".into(),
                delay_ms: 500,
                until: Some("/x/release".into())
            },
            ScriptedResult::NoSpeech { delay_ms: 1 },
            ScriptedResult::Error {
                detail: "model crashed".into(),
                delay_ms: 100
            },
        ]
    );
    assert_eq!(
        s.clipboard,
        ScriptClipboard::File {
            path: "/x/clipboard.txt".into()
        }
    );
    let models = s.models.unwrap();
    assert_eq!(models.len(), 2);
    assert!(models[0].english_only && !models[0].vad && models[1].vad);
    // The devices form of the same script, which takes `devices` in place of `audio`.
    let d = parse(
        r#"{"version": 1, "devices": [{"name": "Built-in", "default": true}, {"name": "USB", "level": 0.6}]}"#,
    );
    assert_eq!(
        d.devices.unwrap(),
        [
            ScriptDevice {
                name: "Built-in".into(),
                default: true,
                level: 0.0
            },
            ScriptDevice {
                name: "USB".into(),
                default: false,
                level: 0.6
            },
        ]
    );
}

#[test]
fn gpu_support_is_what_hello_lists() {
    assert!(!parse(r#"{"version": 1}"#).gpu_support);
    assert!(parse(r#"{"version": 1, "gpu_support": true}"#).gpu_support);
}

#[test]
fn the_reported_version_is_the_scripts_or_a_fixed_default() {
    assert_eq!(
        parse(r#"{"version": 1}"#).reported_version(),
        DEFAULT_EARFUL_VERSION
    );
    assert_eq!(
        parse(r#"{"version": 1, "earful_version": "9.8.7-rc.2"}"#).reported_version(),
        "9.8.7-rc.2"
    );
    let err = Script::parse(r#"{"version": 1, "earful_version": ""}"#, Path::new("/"));
    assert!(err.unwrap_err().contains("earful_version"));
}

#[test]
fn parses_the_documented_example() {
    let json = r#"{
      "version": 1,
      "audio": { "source": "wav", "path": "hello.wav", "at_end": "lost" },
      "transcripts": [
        { "result": "text", "text": "hello world", "delay_ms": 500 },
        { "result": "no_speech" },
        { "result": "error", "detail": "model crashed", "delay_ms": 100 }
      ]
    }"#;
    let s = Script::parse(json, Path::new("/scripts")).unwrap();
    assert_eq!(
        s.audio,
        ScriptAudio::Wav {
            path: "/scripts/hello.wav".into(),
            at_end: AtEnd::Lost,
            device: None,
            until: None,
            holds: vec![]
        }
    );
    assert_eq!(s.transcripts.len(), 3);
    assert_eq!(s.transcripts[1], ScriptedResult::NoSpeech { delay_ms: 0 });
}

#[test]
fn defaults_and_errors() {
    let s = parse(r#"{"version": 1}"#);
    assert_eq!(s.audio, ScriptAudio::Silence);
    assert_eq!(s.clipboard, ScriptClipboard::System);
    assert!(s.transcripts.is_empty() && s.devices.is_none() && s.models.is_none());
    let err = |json: &str| Script::parse(json, Path::new(".")).unwrap_err();
    assert!(err(r#"{"version": 2}"#).contains("version 2"));
    for bad in [
        r#"{"version": 1, "extra": 1}"#,
        r#"{"version": 1, "transcripts": [{"result": "maybe"}]}"#,
        r#"{"version": 1, "clipboard": {"to": "file"}}"#,
        r#"{"version":1,"audio":{"source":"wav","path":"a.wav","holds":[{"at_ms":1,"until":"a","for":2}]}}"#,
    ] {
        err(bad);
    }
    // An absolute path stays as it is.
    let abs = parse(r#"{"version":1,"audio":{"source":"wav","path":"/a.wav"}}"#);
    assert_eq!(
        abs.audio,
        ScriptAudio::Wav {
            path: "/a.wav".into(),
            at_end: AtEnd::Silence,
            device: None,
            until: None,
            holds: vec![]
        }
    );
}

#[test]
fn failing_microphones_and_clipboards() {
    let s =
        parse(r#"{"version": 1, "audio": {"source": "none"}, "clipboard": {"to": "unavailable"}}"#);
    assert_eq!(s.audio, ScriptAudio::None);
    assert_eq!(s.clipboard, ScriptClipboard::Unavailable);
    let s = parse(r#"{"version": 1, "audio": {"source": "unavailable", "device": "USB Mic"}}"#);
    assert_eq!(
        s.audio,
        ScriptAudio::Unavailable {
            device: "USB Mic".into()
        }
    );
}

#[test]
fn devices_are_checked() {
    for bad in [
        r#"{"version": 1, "audio": {"source": "none"}, "devices": []}"#,
        r#"{"version": 1, "devices": [{"name": "a"}, {"name": "a"}]}"#,
        r#"{"version": 1, "devices": [{"name": ""}]}"#,
        r#"{"version": 1, "devices": [{"name": "a", "level": 1.5}]}"#,
        r#"{"version": 1, "devices": [{"name": "a", "colour": "red"}]}"#,
    ] {
        assert!(Script::parse(bad, Path::new(".")).is_err(), "{bad}");
    }
    assert_eq!(
        parse(r#"{"version": 1, "devices": []}"#).devices,
        Some(vec![])
    );
}

/// A test's own folder in TMPDIR, removed when dropped, also when the test fails (#219).
struct Scratch(std::path::PathBuf);

impl Scratch {
    fn new(name: &str) -> Scratch {
        let dir = std::env::temp_dir().join(format!("{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Scratch(dir)
    }
}

impl std::ops::Deref for Scratch {
    type Target = std::path::Path;
    fn deref(&self) -> &std::path::Path {
        &self.0
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn load_reads_relative_to_the_files_folder() {
    let dir = Scratch::new("earful-script-load");
    let file = dir.join("script.json");
    std::fs::write(&file, r#"{"version": 1, "open_until": "opened"}"#).unwrap();
    let s = Script::load(&file).unwrap();
    assert_eq!(s.open_until, Some(dir.join("opened")));
    assert!(
        Script::load(&dir.join("missing.json"))
            .unwrap_err()
            .contains("missing.json")
    );
}

#[test]
fn a_gate_waits_for_its_file_or_a_cancel() {
    let dir = Scratch::new("earful-script-gate");
    let gate = dir.join("open");
    std::fs::write(&gate, "").unwrap();
    assert!(wait_for_gate(&gate, || false), "an open gate passes");
    assert!(
        !wait_for_gate(&dir.join("shut"), || true),
        "a cancel ends the wait"
    );
}

#[test]
fn the_worker_faults_parse_with_their_gates_beside_the_script() {
    let s = parse(
        r#"{
          "version": 1,
          "worker": {
            "start_until": "go",
            "faults": [
              { "at": "start", "fault": "stderr_flood" },
              { "at": "load", "fault": "abort", "unless": "recovered" },
              { "at": "run", "fault": "hang" },
              { "at": "run", "fault": "exit", "unless": "/abs/done" },
              { "at": "start", "fault": "malformed_reply" },
              { "at": "start", "fault": "oversized_reply" },
              { "at": "load", "fault": "stderr_escapes" }
            ]
          }
        }"#,
    );
    assert_eq!(s.worker.start_until, Some(Path::new("/x/go").into()));
    assert_eq!(
        s.worker.faults[1],
        WorkerFault {
            at: WorkerStep::Load,
            fault: Fault::Abort,
            unless: Some(Path::new("/x/recovered").into()),
        }
    );
    assert_eq!(
        s.worker.faults[3].unless,
        Some(Path::new("/abs/done").into())
    );
    assert_eq!(s.worker.faults.len(), 7);
    assert_eq!(parse(r#"{"version": 1}"#).worker, ScriptWorker::default());
    // The GPU worker's gates are beside the script too.
    let gpu = parse(
        r#"{"version": 1, "gpu_worker": {"start_until": "gpu-go",
            "faults": [{"at": "run", "fault": "abort", "unless": "fixed"}]}}"#,
    )
    .gpu_worker
    .unwrap();
    assert_eq!(gpu.start_until, Some(Path::new("/x/gpu-go").into()));
    assert_eq!(gpu.faults[0].unless, Some(Path::new("/x/fixed").into()));
    assert_eq!(parse(r#"{"version": 1}"#).gpu_worker, None);
    assert!(
        Script::parse(
            r#"{"version": 1, "worker": {"faults": [{"at": "never", "fault": "abort"}]}}"#,
            Path::new("/x")
        )
        .is_err()
    );
}

#[test]
fn an_unknown_worker_field_or_fault_is_refused() {
    for worker in [
        r#"{"start_untill": "go"}"#,
        r#"{"faults": [{"at": "run", "fault": "abort", "once": true}]}"#,
        r#"{"faults": [{"at": "run", "fault": "explode"}]}"#,
    ] {
        let json = format!(r#"{{"version": 1, "worker": {worker}}}"#);
        assert!(Script::parse(&json, Path::new("/x")).is_err(), "{worker}");
    }
    assert_eq!(
        parse(r#"{"version": 1, "worker": {"faults": [{"at": "shutdown", "fault": "hang"}]}}"#)
            .worker
            .faults[0]
            .at,
        WorkerStep::Shutdown
    );
}
