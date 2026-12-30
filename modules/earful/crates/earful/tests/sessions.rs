//! Dictation sessions end to end (tasks 5.1–5.4, 9.0): a test-mode `earful serve --test-script` over the real
//! WebSocket, with scripted audio, transcription and clipboard. No microphone or model is used.
// Empty without the `test-mode` feature (needs test mode: `earful serve --test-script`); `just earful-test` enables it.
#![cfg(feature = "test-mode")]

#[expect(dead_code, reason = "these tests use only part of the shared helpers")]
mod common;
#[expect(
    dead_code,
    reason = "the fixture server serves several test binaries; these tests only download"
)]
mod fixture_http;

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::time::Duration;

use common::*;
use earful::runtime::ConnectionInfo;
use fixture_http::Behaviour;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::time::Instant;

const SECOND: Duration = Duration::from_secs(1);

fn rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}

/// A test-mode service running `script`, with `config.toml` when given.
fn serve_script(name: &str, script: Value, config: Option<&str>) -> (TestEnv, ConnectionInfo) {
    let mut env = TestEnv::new(&format!("ses-{name}"));
    if let Some(config) = config {
        env.write_config(config);
    }
    let file = env.root.join("ses-script.json");
    fs::write(&file, script.to_string()).unwrap();
    let info = env.serve_with(&["--test-script", file.to_str().unwrap()]);
    (env, info)
}

fn clipboard_file(env: &TestEnv) -> PathBuf {
    env.root.join("ses-clipboard.txt")
}

fn text_script(text: &str, delay_ms: u64) -> Value {
    json!({"version": 1, "transcripts": [{"result": "text", "text": text, "delay_ms": delay_ms}],
           "clipboard": {"to": "file", "path": "ses-clipboard.txt"}})
}

async fn subscribe(ws: &mut Ws, topics: Value) {
    let reply = call(ws, 100, "events.subscribe", json!({ "topics": topics })).await;
    assert!(reply.get("result").is_some(), "{reply}");
}

/// The result of a call, failing the test on an error.
async fn ok(ws: &mut Ws, method: &str, params: Value) -> Value {
    let reply = call(ws, 7, method, params).await;
    reply
        .get("result")
        .cloned()
        .unwrap_or_else(|| panic!("{method} failed: {reply}"))
}

/// The error data code of a failed call.
async fn error_code(ws: &mut Ws, method: &str, params: Value) -> Value {
    let reply = call(ws, 8, method, params).await;
    reply["error"]["data"]["code"].clone()
}

async fn start(ws: &mut Ws, params: Value) -> String {
    ok(ws, "dictation.start", params).await["id"]
        .as_str()
        .unwrap()
        .to_string()
}

/// The error a `herdr-terminal` call without a target gets: invalid params with the herdr sink, else
/// `sink_unavailable` (1006), as the sink is not in the build.
fn herdr_without_target() -> i64 {
    if cfg!(feature = "sink-herdr") {
        -32602
    } else {
        1006
    }
}

/// Notifications until one of `method` satisfies `pred`; `None` when the connection closes or after `HANG`.
async fn until_event(
    ws: &mut Ws,
    method: &str,
    mut pred: impl FnMut(&Value) -> bool,
) -> Option<Value> {
    let found = async {
        loop {
            let msg = recv(ws).await?;
            if msg["method"] == method && pred(&msg["params"]) {
                return Some(msg["params"].clone());
            }
        }
    };
    tokio::time::timeout(hang::HANG, found).await.ok().flatten()
}

/// What `wait` gives within `window`: a "nothing arrives" window, until a barrier replaces it
/// (nightly-performance task 6.2).
async fn within<T>(window: Duration, wait: impl Future<Output = Option<T>>) -> Option<T> {
    // timing: a "nothing arrives" window, until its barrier (task 6.2)
    tokio::time::timeout(window, wait).await.ok().flatten()
}

fn session_state(state: &Value) -> Option<&str> {
    state["sessions"][0]["state"].as_str()
}

async fn until_state(ws: &mut Ws, want: &str) -> Value {
    until_event(ws, "event.state", |s| session_state(s) == Some(want))
        .await
        .unwrap_or_else(|| panic!("no state event with a {want} session"))
}

/// Waits for the session to end and returns the last outcome.
async fn ended(ws: &mut Ws) -> Value {
    let state = until_event(ws, "event.state", |s| {
        s["sessions"] == json!([]) && !s["last_outcome"].is_null()
    })
    .await
    .expect("the session did not end");
    state["last_outcome"].clone()
}

/// Polls `dictation.status` until no session is listed, up to `HANG`; returns the last outcome.
async fn idle(ws: &mut Ws) -> Value {
    let mut state = Value::Null;
    let done = async {
        loop {
            state = ok(ws, "dictation.status", json!({})).await;
            if state["sessions"] == json!([]) {
                return state["last_outcome"].clone();
            }
            // timing: a poll interval, not a limit
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    match tokio::time::timeout(hang::HANG, done).await {
        Ok(outcome) => outcome,
        Err(_) => panic!("still active: {state}"),
    }
}

#[test]
fn the_helpers_wait_for_a_late_event_up_to_the_hang_ceiling() {
    // A fake service whose events come 30 s late, on a paused clock: the clock jumps to the next timer whenever
    // the runtime is idle, so this takes no real time. A helper with a shorter limit than the ceiling fails here.
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .start_paused(true)
        .build()
        .unwrap();
    rt.block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let state = |sessions: Value| {
                json!({"jsonrpc": "2.0", "method": "event.state",
                       "params": {"sessions": sessions, "last_outcome": {"code": "copied"}}})
            };
            for event in [
                state(json!([{"state": "recording"}])),
                state(json!([])),
                json!({"jsonrpc": "2.0", "method": "event.devices", "params": {}}),
            ] {
                // timing: the fake's delay, on the paused clock
                tokio::time::sleep(Duration::from_secs(30)).await;
                send(&mut ws, event).await;
            }
            closes(&mut ws).await;
        });
        let mut ws = ws_connect(&url, None, None).await.unwrap();
        until_state(&mut ws, "recording").await;
        assert_eq!(ended(&mut ws).await["code"], "copied");
        assert!(device_levels(&mut ws).await.is_some());
    });
}

#[test]
fn dictation_runs_through_its_states() {
    let (env, info) = serve_script("states", text_script("hello world", 300), None);
    rt().block_on(async {
        let mut ws = connect_hello_as(&info, "t3-code").await;
        subscribe(&mut ws, json!(["state", "level", "result"])).await;
        let started = Instant::now();
        let id = start(&mut ws, json!({"sink": "return"})).await;
        assert!(id.starts_with("d-"), "{id}");
        let first = until_event(&mut ws, "event.state", |_| true).await.unwrap();
        let session = &first["sessions"][0];
        assert_eq!(session["id"], id.as_str());
        assert_eq!(session["owner"], "t3-code");
        assert_eq!(session["target_label"], "t3-code");
        assert_eq!(session["limit_ms"], 300_000);
        assert!(matches!(
            session_state(&first),
            Some("starting" | "recording")
        ));
        // State events come only on a change: a session already recording in the first one sends no second.
        if session_state(&first) == Some("starting") {
            until_state(&mut ws, "recording").await;
        }
        assert!(
            started.elapsed() < Duration::from_millis(750),
            "recording within 500 ms (plus one event interval)"
        );
        // Levels while recording: at least 8 a second, eight values each.
        let from = Instant::now();
        let mut levels = 0;
        while from.elapsed() < SECOND {
            if let Some(level) =
                until_event(&mut ws, "event.level", |l| l["id"] == id.as_str()).await
            {
                assert_eq!(level["levels"].as_array().unwrap().len(), 8);
                levels += 1;
            }
        }
        assert!(levels >= 8, "{levels} level events in a second");

        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        let transcribing = until_state(&mut ws, "transcribing").await;
        assert!(transcribing["sessions"][0]["recorded_ms"].as_u64().unwrap() >= 900);
        let stopped = Instant::now();
        let mut result = None;
        let mut late_levels = 0;
        let outcome = loop {
            let msg = recv(&mut ws).await.expect("events");
            match msg["method"].as_str() {
                Some("event.level") if stopped.elapsed() > Duration::from_millis(250) => {
                    late_levels += 1;
                }
                Some("event.result") => result = Some(msg["params"].clone()),
                Some("event.state") if msg["params"]["sessions"] == json!([]) => {
                    break msg["params"]["last_outcome"].clone();
                }
                _ => {}
            }
        };
        assert_eq!(late_levels, 0, "level events stop within 250 ms");
        assert_eq!(outcome["code"], "returned");
        assert_eq!(outcome["id"], id.as_str());
        assert!(outcome["at"].as_str().unwrap().ends_with('Z'));
        let result = match result {
            Some(r) => r,
            None => until_event(&mut ws, "event.result", |_| true)
                .await
                .expect("a result event for the owner"),
        };
        assert_eq!(result["text"], "hello world");
        assert_eq!(result["raw"], "hello world");
        assert_eq!(result["sink"], "return");
        assert_eq!(result["outcome"]["code"], "returned");
        let last = ok(&mut ws, "result.last", json!({})).await;
        assert_eq!(last, result);
    });
    let last = env.runtime_dir().join("last.json");
    assert_eq!(
        fs::metadata(&last).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        env.runtime_files(),
        vec!["connection.json", "earful.lock", "last.json"],
        "no state files"
    );
}

#[test]
fn busy_names_the_owner_and_any_client_can_finish() {
    let (env, info) = serve_script("busy", text_script("hello world", 800), None);
    rt().block_on(async {
        let mut owner = connect_hello_as(&info, "t3-code").await;
        let mut other = connect_hello_as(&info, "herdr-voice").await;
        subscribe(&mut owner, json!(["result"])).await;
        subscribe(&mut other, json!(["state", "result"])).await;
        let id = start(&mut owner, json!({"sink": "clipboard"})).await;
        let busy = call(&mut other, 2, "dictation.start", json!({"sink": "return"})).await;
        assert_eq!(busy["error"]["code"], 1003);
        let data = &busy["error"]["data"];
        assert_eq!(data["code"], "busy");
        assert_eq!(data["owner"], "t3-code");
        assert_eq!(data["target_label"], "clipboard");

        // Another client finishes it; a start while it transcribes is still busy.
        ok(&mut other, "dictation.finish", json!({ "id": id })).await;
        until_state(&mut other, "transcribing").await;
        assert_eq!(
            error_code(&mut other, "dictation.start", json!({"sink": "return"})).await,
            "busy"
        );
        let outcome = ended(&mut other).await;
        assert_eq!(outcome["code"], "copied");

        // The result goes to the owner's connection alone.
        let result = until_event(&mut owner, "event.result", |_| true)
            .await
            .expect("the owner gets the result");
        assert_eq!(result["text"], "hello world");
        assert!(
            // timing: a "nothing arrives" window, until its barrier (task 6.2)
            within(
                Duration::from_millis(300),
                until_event(&mut other, "event.result", |_| true)
            )
            .await
            .is_none(),
            "another client gets no result event"
        );
        // Asking is the other way to get the text.
        assert_eq!(
            ok(&mut other, "result.last", json!({})).await["text"],
            "hello world"
        );
    });
    assert_eq!(
        fs::read_to_string(clipboard_file(&env)).unwrap(),
        "hello world"
    );
}

#[test]
fn cancel_discards_while_recording_and_while_transcribing() {
    let (_env, info) = serve_script("cancel", text_script("never", 3000), None);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        subscribe(&mut ws, json!(["state", "result"])).await;
        let id = start(&mut ws, json!({"sink": "clipboard"})).await;
        until_state(&mut ws, "recording").await;
        ok(&mut ws, "dictation.cancel", json!({ "id": id })).await;
        assert_eq!(ended(&mut ws).await["code"], "cancelled");

        // The microphone was released: the next dictation records again.
        let id = start(&mut ws, json!({"sink": "clipboard"})).await;
        until_state(&mut ws, "recording").await;
        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        until_state(&mut ws, "transcribing").await;
        let cancelled = Instant::now();
        ok(&mut ws, "dictation.cancel", json!({ "id": id })).await;
        let outcome = ended(&mut ws).await;
        assert_eq!(outcome["code"], "cancelled");
        assert!(cancelled.elapsed() < Duration::from_millis(500));
        assert!(
            within(
                Duration::from_millis(300), // timing: a "nothing arrives" window, until its barrier (task 6.2)
                until_event(&mut ws, "event.result", |_| true)
            )
            .await
            .is_none()
        );
        assert_eq!(ok(&mut ws, "result.last", json!({})).await, Value::Null);
        // A finished session is gone.
        assert_eq!(
            error_code(&mut ws, "dictation.cancel", json!({ "id": id })).await,
            "session_not_found"
        );
    });
}

#[test]
fn silence_and_model_errors_keep_nothing() {
    let script = json!({"version": 1, "transcripts": [
        {"result": "no_speech"},
        {"result": "error", "detail": "model crashed", "delay_ms": 50}
    ]});
    let (env, info) = serve_script("nospeech", script, None);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        let id = start(&mut ws, json!({"sink": "return"})).await;
        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        let outcome = idle(&mut ws).await;
        assert_eq!(outcome["code"], "no_speech");
        assert_eq!(ok(&mut ws, "result.last", json!({})).await, Value::Null);

        let id = start(&mut ws, json!({"sink": "return"})).await;
        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        let outcome = idle(&mut ws).await;
        assert_eq!(outcome["code"], "error_model");
        // The person reads one plain sentence (#243 follow-up).
        assert_eq!(
            outcome["detail"],
            "the speech engine could not transcribe the recording"
        );
        // The log file says which dictation failed and how, in Earful's own words; the worker's message is not
        // Earful's, and a worker holds the transcript, so it stays out of the file (add-service-log design 2).
        let log = env.log_text();
        assert!(
            log.contains(&format!("earful: dictation {id} failed: transcription failed: the speech engine said the job failed")),
            "{log}"
        );
        assert!(!log.contains("model crashed"), "the worker's words in the log: {log}");
        assert_eq!(ok(&mut ws, "result.last", json!({})).await, Value::Null);
        assert_eq!(
            error_code(&mut ws, "result.copy", json!({})).await,
            "no_result"
        );
    });
    assert!(!env.runtime_dir().join("last.json").exists());
}

#[test]
fn missing_microphone_ends_with_error_no_mic() {
    let script = json!({"version": 1, "audio": {"source": "none"}});
    let (_env, info) = serve_script("nomic", script, None);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        for _ in 0..2 {
            start(&mut ws, json!({"sink": "return"})).await;
            let outcome = idle(&mut ws).await;
            assert_eq!(outcome["code"], "error_no_mic");
        }
        assert_eq!(ok(&mut ws, "devices.list", json!({})).await, json!([]));
    });
}

#[test]
fn microphone_that_fails_to_open_ends_with_error_mic() {
    let script = json!({"version": 1, "audio": {"source": "unavailable", "device": "USB Mic"}});
    let (_env, info) = serve_script("badmic", script, None);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        start(&mut ws, json!({"sink": "return"})).await;
        let outcome = idle(&mut ws).await;
        assert_eq!(outcome["code"], "error_mic");
        assert_eq!(outcome["detail"], "USB Mic");
        assert_eq!(
            ok(&mut ws, "devices.list", json!({})).await,
            json!([{"name": "USB Mic", "default": true}])
        );
    });
}

/// Half a second of a 440 Hz tone at 16 kHz.
fn write_tone(path: &std::path::Path) {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(path, spec).unwrap();
    for i in 0..8000 {
        let x = (i as f32 * 440.0 * std::f32::consts::TAU / 16_000.0).sin();
        w.write_sample((x * 8000.0) as i16).unwrap();
    }
    w.finalize().unwrap();
}

#[test]
fn lost_microphone_delivers_what_was_captured() {
    let mut env = TestEnv::new("ses-lost");
    write_tone(&env.root.join("ses-tone.wav"));
    let script = json!({"version": 1,
        "audio": {"source": "wav", "path": "ses-tone.wav", "at_end": "lost"},
        "transcripts": [{"result": "text", "text": "short"}]});
    let file = env.root.join("ses-script.json");
    fs::write(&file, script.to_string()).unwrap();
    let info = env.serve_with(&["--test-script", file.to_str().unwrap()]);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        subscribe(&mut ws, json!(["state"])).await;
        start(&mut ws, json!({"sink": "return"})).await;
        let outcome = ended(&mut ws).await;
        assert_eq!(outcome["code"], "returned");
        assert_eq!(outcome["notes"], json!([{"code": "mic_lost"}]));
        let last = ok(&mut ws, "result.last", json!({})).await;
        assert_eq!(last["text"], "short");
    });
}

#[test]
fn limit_stops_recording_and_counts_down() {
    let (_env, info) = serve_script("limit", text_script("long talk", 0), None);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        subscribe(&mut ws, json!(["state"])).await;
        let started = Instant::now();
        start(&mut ws, json!({"sink": "return", "limit_s": 2})).await;
        // In the last 30 seconds the state carries the recorded time once a second.
        let warning = until_event(&mut ws, "event.state", |s| {
            session_state(s) == Some("recording") && s["sessions"][0]["recorded_ms"] == 1000
        })
        .await
        .expect("a countdown state");
        assert_eq!(warning["sessions"][0]["limit_ms"], 2000);
        // No finish: the limit stops it, and it is transcribed and delivered as usual.
        until_state(&mut ws, "transcribing").await;
        assert!(started.elapsed() >= Duration::from_millis(1900));
        assert_eq!(ended(&mut ws).await["code"], "returned");
        assert_eq!(
            ok(&mut ws, "result.last", json!({})).await["text"],
            "long talk"
        );
    });
}

#[test]
fn no_clipboard_keeps_the_text() {
    let script = json!({"version": 1, "transcripts": [{"result": "text", "text": "kept text"}],
        "clipboard": {"to": "unavailable"}});
    let (_env, info) = serve_script("noclip", script, None);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        let id = start(&mut ws, json!({"sink": "clipboard"})).await;
        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        let outcome = idle(&mut ws).await;
        assert_eq!(outcome["code"], "kept");
        assert_eq!(outcome["reason"], "clipboard_unavailable");
        // Why, in the clipboard's own words (harden-dependency-use design 8).
        assert_eq!(
            outcome["detail"],
            "the clipboard is not available: the test script has no clipboard"
        );
        assert_eq!(
            ok(&mut ws, "result.last", json!({})).await["text"],
            "kept text"
        );
        assert_eq!(
            error_code(&mut ws, "result.copy", json!({})).await,
            "clipboard_unavailable"
        );
    });
}

/// The words every privacy test dictates, and a rule that turns one into another word.
const SECRET_WORDS: &str = "papaya submarine lighthouse";
const SECRET_RULE: &str = "[[rules]]\nfrom = \"lighthouse\"\nto = \"harbour light\"\n";

/// A test-mode service whose every dictation says [`SECRET_WORDS`], with `clipboard` and `vars`.
fn serve_secret(
    name: &str,
    clipboard: Value,
    vars: &[(&str, &std::ffi::OsStr)],
) -> (TestEnv, ConnectionInfo) {
    let mut env = TestEnv::new(&format!("ses-{name}"));
    env.write_config(SECRET_RULE);
    let transcripts = vec![json!({"result": "text", "text": SECRET_WORDS}); 8];
    let script = json!({"version": 1, "transcripts": transcripts, "clipboard": clipboard});
    let file = env.root.join("ses-script.json");
    fs::write(&file, script.to_string()).unwrap();
    let info = env.serve_with_env(&["--test-script", file.to_str().unwrap()], vars);
    (env, info)
}

/// One dictation to `sink` (and `target`), finished at once; its outcome.
async fn dictate(ws: &mut Ws, sink: &str, target: Option<Value>) -> Value {
    let mut params = json!({ "sink": sink });
    if let Some(target) = target {
        params["target"] = target;
    }
    let id = start(ws, params).await;
    ok(ws, "dictation.finish", json!({ "id": id })).await;
    idle(ws).await
}

/// Stops the service and checks that its log has lines, but none of the dictated words and not the token.
fn assert_log_is_clean(env: &TestEnv, info: &ConnectionInfo) {
    let (code, _) = env.run_json(&["service", "stop", "--json"]);
    assert_eq!(code, 0);
    let log = wait_for(|| Some(env.log_text()).filter(|t| t.contains("earful: stopped")))
        .unwrap_or_else(|| env.log_text());
    assert!(log.contains("earful: listening on"), "{log}");
    assert!(log.contains("earful: stopped"), "{log}");
    for word in ["papaya", "submarine", "lighthouse", "harbour"] {
        assert!(!log.contains(word), "{word} in the log: {log}");
    }
    assert!(!log.contains(&info.token), "the token in the log: {log}");
}

#[test]
fn the_log_holds_no_dictated_text_and_no_token() {
    // The log is for people to read and send with a bug report (add-service-log design 2; ADR 0013): states, names
    // and errors, never what was said or the token. Delivered: copied, and returned and read back.
    let clipboard = json!({"to": "file", "path": "ses-clipboard.txt"});
    let (env, info) = serve_secret("logtext", clipboard, &[]);
    rt().block_on(async {
        let mut ws = connect_hello_as(&info, "logger").await;
        subscribe(&mut ws, json!(["state", "result"])).await;
        assert_eq!(dictate(&mut ws, "clipboard", None).await["code"], "copied");
        dictate(&mut ws, "return", None).await;
        ok(&mut ws, "result.last", json!({})).await;
        ok(&mut ws, "result.copy", json!({})).await;
    });
    assert_log_is_clean(&env, &info);
}

#[test]
fn a_failed_delivery_logs_why_but_not_the_text() {
    // The paths where the text and a logged line meet: a delivery's detail is logged (session::run), so a
    // clipboard that fails keeps the text and says why without it, and a sink whose clipboard panics with the
    // text in its message logs only that it panicked.
    let (env, info) = serve_secret("logkept", json!({"to": "unavailable"}), &[]);
    rt().block_on(async {
        let mut ws = connect_hello_as(&info, "logger").await;
        let outcome = dictate(&mut ws, "clipboard", None).await;
        assert_eq!(outcome["code"], "kept", "{outcome}");
        assert_eq!(
            error_code(&mut ws, "result.copy", json!({})).await,
            "clipboard_unavailable"
        );
    });
    let log = env.log_text();
    assert!(
        log.contains("the clipboard is not available"),
        "why it was kept: {log}"
    );
    assert_log_is_clean(&env, &info);

    let (env, info) = serve_secret("logpanic", json!({"to": "panics"}), &[]);
    rt().block_on(async {
        let mut ws = connect_hello_as(&info, "logger").await;
        let outcome = dictate(&mut ws, "clipboard", None).await;
        assert_ne!(outcome["code"], "copied", "{outcome}");
        call(&mut ws, 9, "result.copy", json!({})).await;
    });
    let log = env.log_text();
    assert!(log.contains("panicked; its message is not logged"), "{log}");
    assert_log_is_clean(&env, &info);
}

#[test]
fn what_a_worker_sends_in_a_malformed_reply_stays_out_of_the_log_file() {
    // The dictation's line logs why it failed; a malformed reply is named by its kind and place, never by what the
    // worker sent, which could be the transcript (add-service-log design 2, #254 review).
    for fault in ["secret_type_reply", "secret_field_reply"] {
        let script = json!({"version": 1, "transcripts": [{"result": "text", "text": "plain"}],
            "worker": {"faults": [{"at": "run", "fault": fault}]}});
        let (env, info) = serve_script(&format!("secret-{fault}"), script, None);
        rt().block_on(async {
            let mut ws = connect_hello(&info).await;
            let id = start(&mut ws, json!({"sink": "return"})).await;
            ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
            let outcome = idle(&mut ws).await;
            assert_eq!(outcome["code"], "error_model", "{fault}: {outcome}");
            assert_eq!(outcome["detail"], "the speech engine stopped unexpectedly");
            let log = env.log_text();
            assert!(
                log.contains(&format!("earful: dictation {id} failed: ")),
                "{fault}: {log}"
            );
            assert!(
                !log.contains("marmalade"),
                "{fault}: the worker's words in the log: {log}"
            );
        });
    }
}

#[test]
fn what_the_worker_prints_stays_out_of_the_log_file() {
    // A worker holds the transcript; one that prints it must not leave it in the file (add-service-log design 2).
    // Its stderr still reaches the service's own stderr, for `serve` run by hand.
    let env = TestEnv::new("ses-logworker");
    let script = json!({"version": 1, "transcripts": [{"result": "text", "text": "plain"}],
        "worker": {"faults": [{"at": "run", "fault": "stderr_secret"}]}});
    let file = env.root.join("ses-script.json");
    fs::write(&file, script.to_string()).unwrap();
    let child = env
        .command(&["serve", "--test-script", file.to_str().unwrap()])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let pid = child.id();
    let info = wait_for(|| env.connection().filter(|i| i.pid == pid))
        .expect("the service wrote no connection file");
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        assert_eq!(dictate(&mut ws, "return", None).await["code"], "returned");
    });
    let (code, _) = env.run_json(&["service", "stop", "--json"]);
    assert_eq!(code, 0);
    let stderr = String::from_utf8_lossy(&child.wait_with_output().unwrap().stderr).into_owned();
    assert!(
        stderr.contains("earful-transcribe: the text was: marmalade"),
        "{stderr}"
    );
    let log = env.log_text();
    assert!(log.contains("earful: stopped"), "{log}");
    assert!(
        !log.contains("marmalade"),
        "the worker's words in the log: {log}"
    );
}

/// An isolated herdr-core for one test, with its own folders, stopped on drop; its watchdog kills what is left
/// of it (its processes keep `XDG_RUNTIME_DIR`) and removes its folder. `None` (skip) without `hc` outside CI.
#[cfg(feature = "sink-herdr")]
struct HerdrCore {
    root: PathBuf,
    _reaper: common::reaper::Reaper,
}

#[cfg(feature = "sink-herdr")]
impl HerdrCore {
    fn start(name: &str) -> Option<HerdrCore> {
        let path = std::env::var_os("PATH").unwrap_or_default();
        if !std::env::split_paths(&path).any(|d| d.join("hc").is_file()) {
            assert!(
                std::env::var_os("CI").is_none(),
                "hc is not on PATH; CI runs these tests in the dev shell"
            );
            eprintln!("skipped: hc is not on PATH (the Linux dev shell has it)");
            return None;
        }
        // A short folder: herdr-core's sockets under it must stay within a socket path's 107 bytes.
        let temp = std::env::temp_dir();
        let base = if temp.as_os_str().len() <= 40 {
            temp
        } else {
            PathBuf::from("/tmp")
        };
        let root = base.join(format!("ses-hc-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for dir in ["run", "state", "config", "home"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        let run = root.join("run");
        let reaper =
            common::reaper::Reaper::new("XDG_RUNTIME_DIR", run.to_str().unwrap(), Some(&root));
        let core = HerdrCore {
            root,
            _reaper: reaper,
        };
        core.json(&["server", "start"]);
        Some(core)
    }

    fn env(&self) -> Vec<(&'static str, std::ffi::OsString)> {
        let r = &self.root;
        vec![
            ("PATH", std::env::var_os("PATH").unwrap_or_default()),
            ("HOME", r.join("home").into()),
            ("SHELL", "/bin/sh".into()),
            ("HC_SESSION", "ses".into()),
            ("XDG_RUNTIME_DIR", r.join("run").into()),
            ("XDG_STATE_HOME", r.join("state").into()),
            ("XDG_CONFIG_HOME", r.join("config").into()),
            ("HERDR_TELEMETRY", "0".into()),
            ("DO_NOT_TRACK", "1".into()),
        ]
    }

    fn json(&self, args: &[&str]) -> Value {
        let out = std::process::Command::new("hc")
            .env_clear()
            .envs(self.env())
            .arg("--json")
            .args(args)
            .stdin(std::process::Stdio::null())
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "hc {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).unwrap()
    }

    /// The socket the service reaches it at (`HC_SOCKET`).
    fn socket(&self) -> PathBuf {
        self.root.join("run/herdr-core/ses.sock")
    }

    /// A terminal that only waits; its address.
    fn terminal(&self) -> String {
        // timing: the terminal's program, which the test kills; nothing waits for it
        let t = self.json(&["run", "--bg", "--no-notify", "sh", "-c", "sleep 600"]);
        t["address"].as_str().unwrap().to_owned()
    }
}

#[cfg(feature = "sink-herdr")]
impl Drop for HerdrCore {
    fn drop(&mut self) {
        let _ = std::process::Command::new("hc")
            .env_clear()
            .envs(self.env())
            .args(["server", "stop"])
            .stdin(std::process::Stdio::null())
            .output();
    }
}

#[cfg(feature = "sink-herdr")]
#[test]
fn a_herdr_target_that_is_gone_logs_no_text() {
    // The herdr sink's fallback (sink::fallback): the terminal closes before the text arrives, so the text goes to
    // the clipboard, or is kept with the clipboard's error as its detail, which is logged.
    let Some(core) = HerdrCore::start("gone") else {
        return;
    };
    let socket = core.socket();
    for (name, clipboard, want) in [
        (
            "loggone",
            json!({"to": "file", "path": "ses-clipboard.txt"}),
            "fallback_copied",
        ),
        ("loggonekept", json!({"to": "unavailable"}), "kept"),
    ] {
        let (env, info) = serve_secret(name, clipboard, &[("HC_SOCKET", socket.as_os_str())]);
        rt().block_on(async {
            let mut ws = connect_hello_as(&info, "herdr-voice").await;
            subscribe(&mut ws, json!(["state"])).await;
            let address = core.terminal();
            let id = start(
                &mut ws,
                json!({"sink": "herdr-terminal", "target": {"terminal": address}}),
            )
            .await;
            core.json(&["kill", &address]);
            ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
            let outcome = idle(&mut ws).await;
            assert_eq!(outcome["code"], want, "{outcome}");
        });
        assert_log_is_clean(&env, &info);
    }
}

#[test]
fn copying_a_kept_result_again_sanitises_it() {
    // A kept result holding an escape sequence and a bidirectional control, as `last.json` from an older Earful
    // or one edited by hand may: reading it removes control characters, and `result.copy` must remove the
    // bidirectional control itself, or a later paste would hand it to a terminal.
    let (env, info) = serve_script("copyesc", text_script("plain", 0), None);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        let id = start(&mut ws, json!({"sink": "return"})).await;
        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        idle(&mut ws).await;
        let path = env.runtime_dir().join("last.json");
        let mut kept: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        kept["text"] = json!("red \u{1b}[31mtext\u{7} \u{202e}kcab");
        kept["raw"] = kept["text"].clone();
        fs::write(&path, kept.to_string()).unwrap();
        for variant in ["final", "raw"] {
            ok(&mut ws, "result.copy", json!({ "variant": variant })).await;
            assert_eq!(
                fs::read_to_string(clipboard_file(&env)).unwrap(),
                "red [31mtext kcab",
                "{variant}"
            );
        }
    });
}

#[test]
fn kept_result_can_be_copied_delivered_and_cleared() {
    let config = "[[rules]]\nfrom = \"world\"\nto = \"World\"\n";
    let (env, info) = serve_script("result", text_script("hello world", 0), Some(config));
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        let id = start(&mut ws, json!({"sink": "return"})).await;
        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        assert_eq!(idle(&mut ws).await["code"], "returned");
        let last = ok(&mut ws, "result.last", json!({})).await;
        assert_eq!(last["text"], "hello World");
        assert_eq!(last["raw"], "hello world");

        ok(&mut ws, "result.copy", json!({"variant": "raw"})).await;
        assert_eq!(
            fs::read_to_string(clipboard_file(&env)).unwrap(),
            "hello world"
        );
        ok(&mut ws, "result.copy", json!({ "id": id })).await;
        assert_eq!(
            fs::read_to_string(clipboard_file(&env)).unwrap(),
            "hello World"
        );
        fs::remove_file(clipboard_file(&env)).unwrap();
        let delivery = ok(&mut ws, "result.deliver", json!({"sink": "clipboard"})).await;
        assert_eq!(delivery, json!({"code": "copied", "notes": []}));
        assert_eq!(
            fs::read_to_string(clipboard_file(&env)).unwrap(),
            "hello World"
        );
        let again = ok(
            &mut ws,
            "result.deliver",
            json!({ "id": id, "sink": "return" }),
        )
        .await;
        assert_eq!(again["code"], "returned");
        let no_target = call(
            &mut ws,
            9,
            "result.deliver",
            json!({"sink": "herdr-terminal"}),
        )
        .await;
        assert_eq!(
            no_target["error"]["code"],
            herdr_without_target(),
            "{no_target}"
        );
        assert_eq!(
            error_code(&mut ws, "result.copy", json!({"id": "d-other"})).await,
            "no_result"
        );

        ok(&mut ws, "result.clear", json!({})).await;
        assert_eq!(ok(&mut ws, "result.last", json!({})).await, Value::Null);
        assert_eq!(
            error_code(&mut ws, "result.copy", json!({})).await,
            "no_result"
        );
        assert_eq!(
            error_code(&mut ws, "result.deliver", json!({"sink": "clipboard"})).await,
            "no_result"
        );
        ok(&mut ws, "result.clear", json!({})).await;
    });
    assert!(!env.runtime_dir().join("last.json").exists());
}

#[test]
fn bad_starts_and_unknown_sessions_are_refused() {
    let (_env, info) = serve_script("refused", text_script("x", 0), None);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        let state = ok(&mut ws, "dictation.status", json!({})).await;
        assert_eq!(state["sessions"], json!([]));
        assert_eq!(state["last_outcome"], Value::Null);
        assert_eq!(
            error_code(&mut ws, "dictation.finish", json!({"id": "d-nope"})).await,
            "session_not_found"
        );
        let zero = call(
            &mut ws,
            3,
            "dictation.start",
            json!({"sink": "return", "limit_s": 0}),
        )
        .await;
        assert_eq!(zero["error"]["code"], -32602);
        let no_target = call(
            &mut ws,
            9,
            "dictation.start",
            json!({"sink": "herdr-terminal"}),
        )
        .await;
        assert_eq!(
            no_target["error"]["code"],
            herdr_without_target(),
            "{no_target}"
        );
        assert_eq!(
            error_code(
                &mut ws,
                "dictation.start",
                json!({"sink": "carrier-pigeon"})
            )
            .await,
            "sink_unavailable"
        );
        // Nothing started.
        assert_eq!(
            ok(&mut ws, "dictation.status", json!({})).await["sessions"],
            json!([])
        );
    });
}

#[test]
fn stop_waits_for_the_dictation_and_now_cancels_it() {
    let (mut env, info) = serve_script("stop", text_script("before exit", 100), None);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        subscribe(&mut ws, json!(["state", "result"])).await;
        let id = start(&mut ws, json!({"sink": "return"})).await;
        ok(&mut ws, "service.stop", json!({})).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(pid_alive(info.pid), "a stop waits for the dictation");
        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        let result = until_event(&mut ws, "event.result", |_| true)
            .await
            .expect("delivered before the service exits");
        assert_eq!(result["text"], "before exit");
        assert!(closes(&mut ws).await);
    });
    assert_eq!(env.wait_exit(), Some(0));

    let file = env.root.join("ses-script.json");
    let info = env.serve_with(&["--test-script", file.to_str().unwrap()]);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        start(&mut ws, json!({"sink": "return"})).await;
        ok(&mut ws, "service.stop", json!({"now": true})).await;
        assert!(closes(&mut ws).await);
    });
    assert_eq!(env.wait_exit(), Some(0));
    assert!(env.runtime_files().iter().all(|f| f == "last.json"));
}

#[test]
fn crash_while_recording_closes_connections_and_leaves_no_session() {
    let (mut env, info) = serve_script("crash", text_script("lost", 0), None);
    let file = env.root.join("ses-script.json");
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        subscribe(&mut ws, json!(["state"])).await;
        start(&mut ws, json!({"sink": "return"})).await;
        until_state(&mut ws, "recording").await;
        std::process::Command::new("kill")
            .args(["-KILL", &info.pid.to_string()])
            .status()
            .unwrap();
        assert!(
            closes(&mut ws).await,
            "the client sees the connection close"
        );
    });
    let info = env.serve_with(&["--test-script", file.to_str().unwrap()]);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        let state = ok(&mut ws, "dictation.status", json!({})).await;
        assert_eq!(state["sessions"], json!([]));
        assert_eq!(state["last_outcome"], Value::Null);
    });
}

#[test]
fn cli_starts_finishes_cancels_and_shows_the_last_result() {
    let (mut env, info) = serve_script("cli", text_script("from the cli", 0), None);
    let (code, started) = env.run_json(&["start", "--sink", "return", "--json"]);
    assert_eq!(code, 0, "{started}");
    let id = started["id"].as_str().unwrap().to_string();
    let (_, status) = env.run_json(&["status", "--json"]);
    assert_eq!(status["state"]["sessions"][0]["owner"], "cli");
    let (code, busy) = env.run_json(&["start", "--json"]);
    assert_eq!(code, 1);
    assert_eq!(busy["error"]["code"], "busy");
    let (code, finished) = env.run_json(&["finish", "--json"]);
    assert_eq!((code, finished), (0, json!({})));
    let last = wait_for(|| {
        let (_, last) = env.run_json(&["last", "--json"]);
        (!last.is_null()).then_some(last)
    })
    .expect("a last result");
    assert_eq!(last["id"], id.as_str());
    assert_eq!(last["text"], "from the cli");
    let (code, none) = env.run_json(&["cancel", "--json"]);
    assert_eq!(code, 1);
    assert_eq!(none["error"]["code"], "session_not_found");
    let text = env.run(&["last"]);
    assert!(String::from_utf8_lossy(&text.stdout).contains("from the cli"));

    // A start and a cancel by id.
    let (_, started) = env.run_json(&["start", "--sink", "clipboard", "--json"]);
    let id = started["id"].as_str().unwrap();
    let (code, _) = env.run_json(&["cancel", id, "--json"]);
    assert_eq!(code, 0);

    // With the service gone, `earful last` reads the kept result and starts nothing.
    let (code, _) = env.run_json(&["service", "stop", "--json"]);
    assert_eq!(code, 0);
    let _ = env.wait_exit();
    let (code, last) = env.run_json(&["last", "--json"]);
    assert_eq!(code, 0);
    assert_eq!(last["text"], "from the cli");
    assert!(env.connection().is_none(), "earful last started no service");
    let (code, none) = env.run_json(&["finish", "--json"]);
    assert_eq!(code, 1);
    assert_eq!(none["error"]["code"], "session_not_found");
    assert!(env.connection().is_none());
    let _ = info;
}

/// `earful start` returns once the microphone records, so it never says it records when it does not.
#[test]
fn cli_start_waits_until_the_microphone_records() {
    let script = json!({"version": 1, "open_delay_ms": 500});
    let (env, _info) = serve_script("clislow", script, None);
    let begun = Instant::now();
    let (code, started) = env.run_json(&["start", "--sink", "return", "--json"]);
    assert_eq!(code, 0, "{started}");
    assert!(
        begun.elapsed() >= Duration::from_millis(500),
        "returned before the microphone opened"
    );
    assert_eq!(started["state"], "recording", "{started}");
    let (_, status) = env.run_json(&["status", "--json"]);
    assert_eq!(status["state"]["sessions"][0]["state"], "recording");
    let (code, _) = env.run_json(&["cancel", "--json"]);
    assert_eq!(code, 0);
}

/// A microphone slower than the wait: `earful start` says it is still starting and exits 0; the dictation goes on
/// recording after the command returns, and `earful finish` ends it as usual.
#[test]
fn cli_start_says_still_starting_when_the_microphone_is_slower_than_the_wait() {
    let script = json!({"version": 1, "open_delay_ms": 16_000,
        "transcripts": [{"result": "text", "text": "slow mic", "delay_ms": 0}]});
    let (env, _info) = serve_script("clislower", script, None);
    let begun = Instant::now();
    let (code, started) = env.run_json(&["start", "--sink", "return", "--json"]);
    let waited = begun.elapsed();
    assert_eq!(code, 0, "{started}");
    assert_eq!(started["state"], "starting", "{started}");
    assert!(
        waited >= Duration::from_secs(15) && waited < Duration::from_millis(15_900),
        "waited {waited:?}"
    );
    let text = env.run(&["start", "--help"]);
    let help = String::from_utf8_lossy(&text.stdout);
    for documented in ["state", "recording", "starting", "ended"] {
        assert!(
            help.contains(documented),
            "start --help names {documented}: {help}"
        );
    }
    let (_, status) = env.run_json(&["status", "--json"]);
    assert_eq!(status["state"]["sessions"][0]["state"], "starting");
    let recording = wait_for(|| {
        let (_, status) = env.run_json(&["status", "--json"]);
        (status["state"]["sessions"][0]["state"] == "recording").then_some(())
    });
    assert!(
        recording.is_some(),
        "the dictation records after start returned"
    );
    let (code, finished) = env.run_json(&["finish", "--json"]);
    assert_eq!(code, 0, "{finished}");
    let last = wait_for(|| {
        let (_, last) = env.run_json(&["last", "--json"]);
        (!last.is_null()).then_some(last)
    })
    .expect("a last result");
    assert_eq!(last["text"], "slow mic");
}

/// A microphone that opens but sends no audio: `earful start` waits long enough to say so itself.
#[test]
fn cli_start_says_when_the_microphone_sends_no_audio() {
    let script = json!({"version": 1, "first_audio_delay_ms": 60_000,
        "audio": {"source": "wav", "path": "ses-tone.wav", "device": "Jabra Evolve 65"}});
    let mut env = TestEnv::new("ses-clinoaudio");
    write_tone(&env.root.join("ses-tone.wav"));
    let file = env.root.join("ses-script.json");
    fs::write(&file, script.to_string()).unwrap();
    let _info = env.serve_with(&["--test-script", file.to_str().unwrap()]);
    let (code, failed) = env.run_json(&["start", "--sink", "return", "--json"]);
    assert_eq!(code, 1, "{failed}");
    assert_eq!(failed["error"]["code"], "error_mic");
    let message = failed["error"]["message"].as_str().unwrap();
    assert!(
        message.contains("Jabra Evolve 65 (it sent no audio)"),
        "{message}"
    );
}

/// A microphone that fails to open is an error of `earful start`, with the device and where to look next.
#[test]
fn cli_start_fails_when_the_microphone_fails() {
    let script = json!({"version": 1, "audio": {"source": "unavailable", "device": "USB Mic"}});
    let (env, _info) = serve_script("clibadmic", script, None);
    let (code, failed) = env.run_json(&["start", "--sink", "return", "--json"]);
    assert_eq!(code, 1, "{failed}");
    assert_eq!(failed["error"]["code"], "error_mic");
    let message = failed["error"]["message"].as_str().unwrap();
    assert!(message.contains("USB Mic"), "{message}");
    let hint = failed["error"]["hint"].as_str().unwrap();
    assert!(hint.contains("earful devices list"), "{hint}");
    assert!(
        hint.contains("device=\"USB Headset\""),
        "names with spaces are quoted: {hint}"
    );
    // Text mode says it on stderr too.
    let out = env.run(&["start", "--sink", "return"]);
    assert_eq!(out.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&out.stderr).contains("USB Mic"));

    let script = json!({"version": 1, "audio": {"source": "none"}});
    let (env, _info) = serve_script("clinomic", script, None);
    let (code, failed) = env.run_json(&["start", "--sink", "return", "--json"]);
    assert_eq!(code, 1, "{failed}");
    assert_eq!(failed["error"]["code"], "error_no_mic");
    assert!(
        failed["error"]["hint"]
            .as_str()
            .unwrap()
            .contains("earful devices list")
    );
}

#[test]
fn cli_lists_the_input_devices() {
    let (env, _info) = serve_script("clidevices", device_script(), None);
    let (code, listed) = env.run_json(&["devices", "list", "--json"]);
    assert_eq!(code, 0, "{listed}");
    assert_eq!(
        listed["devices"],
        json!([
            {"name": "Built-in Microphone", "default": true},
            {"name": "USB Headset", "default": false}
        ])
    );
    assert_eq!(listed["total"], 2);
    let out = env.run(&["devices", "list"]);
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("USB Headset"), "{text}");

    let script = json!({"version": 1, "audio": {"source": "none"}});
    let (env, _info) = serve_script("clinodevices", script, None);
    let (code, listed) = env.run_json(&["devices", "list", "--json"]);
    assert_eq!(code, 0, "{listed}");
    assert_eq!(listed["devices"], json!([]));
    assert_eq!(listed["total"], 0);
}

#[test]
fn unreadable_script_stops_serve() {
    let env = TestEnv::new("ses-badscript");
    let file = env.root.join("ses-script.json");
    fs::write(&file, r#"{"version": 9}"#).unwrap();
    let output = env.run(&["serve", "--test-script", file.to_str().unwrap()]);
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("version 9"));
    assert!(env.connection().is_none());
}

/// `earful service connect` with the script `script` named by `EARFUL_TEST_SCRIPT`, so the service it starts
/// reads it.
fn connect_with_script(env: &TestEnv, script: &str) -> (i32, Value) {
    let file = env.root.join("ses-script.json");
    fs::write(&file, script).unwrap();
    let output = env
        .command(&["service", "connect", "--json"])
        .env("EARFUL_TEST_SCRIPT", &file)
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    let value =
        serde_json::from_str(stdout.trim()).unwrap_or_else(|_| panic!("not JSON: {stdout:?}"));
    (output.status.code().unwrap_or(-1), value)
}

/// A service slower to start than usual (a loaded or slow machine): the CLI that started it waits for it, rather
/// than report that it did not start while it is still coming up.
#[test]
fn cli_waits_for_a_service_slow_to_start() {
    let env = TestEnv::new("ses-slowstart");
    let (code, value) = connect_with_script(&env, r#"{"version": 1, "start_delay_ms": 3000}"#);
    assert_eq!(code, 0, "{value}");
    let info = env.connection().expect("the service runs");
    assert_eq!(value, json!({"url": info.url, "token": info.token}));
}

/// A service that stops with an error before it serves is reported as such, not waited for until the time runs out.
#[test]
fn cli_reports_a_service_that_stops_before_it_serves() {
    let env = TestEnv::new("ses-failstart");
    let (code, value) = connect_with_script(&env, r#"{"version": 9}"#);
    assert_eq!(code, 1, "{value}");
    assert_eq!(value["error"]["code"], "start_failed");
    assert_eq!(
        value["error"]["message"],
        "The service stopped before it started"
    );
    assert!(env.connection().is_none());
}

/// Starts a dictation whose transcription takes 10 s and waits until it is transcribing.
async fn long_transcription(info: &ConnectionInfo) -> Ws {
    let mut ws = connect_hello(info).await;
    subscribe(&mut ws, json!(["state"])).await;
    let id = start(&mut ws, json!({"sink": "return"})).await;
    ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
    until_state(&mut ws, "transcribing").await;
    ws
}

#[test]
fn signal_during_transcription_cancels_and_exits_at_once() {
    for signal in ["-TERM", "-INT"] {
        let (mut env, info) = serve_script("signal", text_script("slow", 10_000), None);
        rt().block_on(async {
            let _ws = long_transcription(&info).await;
            let sent = std::time::Instant::now();
            std::process::Command::new("kill")
                .args([signal, &info.pid.to_string()])
                .status()
                .unwrap();
            assert_eq!(env.wait_exit(), Some(0), "{signal}");
            assert!(
                sent.elapsed() < SECOND,
                "{signal}: exited after {:?}",
                sent.elapsed()
            );
        });
        assert!(env.connection().is_none());
    }
}

#[test]
fn stop_now_during_transcription_cancels_and_exits_at_once() {
    let (mut env, info) = serve_script("stopnow", text_script("slow", 10_000), None);
    rt().block_on(async {
        let mut ws = long_transcription(&info).await;
        let sent = std::time::Instant::now();
        ok(&mut ws, "service.stop", json!({"now": true})).await;
        // The cancel lands before the connections close.
        let outcome = ended(&mut ws).await;
        assert_eq!(outcome["code"], "cancelled");
        assert_eq!(env.wait_exit(), Some(0));
        assert!(sent.elapsed() < SECOND, "exited after {:?}", sent.elapsed());
    });
}

#[test]
fn limit_is_capped() {
    let (_env, info) = serve_script("cap", text_script("x", 0), None);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        let over = call(
            &mut ws,
            3,
            "dictation.start",
            json!({"sink": "return", "limit_s": 1801}),
        )
        .await;
        assert_eq!(over["error"]["code"], -32602, "{over}");
        // Without limit_s, the config's: a valid config holds at most 1800, and the engine clamps anyway.
        start(&mut ws, json!({"sink": "return"})).await;
        let state = ok(&mut ws, "dictation.status", json!({})).await;
        assert_eq!(state["sessions"][0]["limit_ms"], 300_000);
    });
}

#[test]
fn cli_cancel_says_when_it_was_too_late() {
    let script = json!({"version": 1, "transcripts": [{"result": "text", "text": "x"}],
        "clipboard": {"to": "file", "path": "ses-clipboard.txt"}});
    let (env, _info) = serve_script("latecancel", script, None);
    let (_, started) = env.run_json(&["start", "--sink", "return", "--json"]);
    let id = started["id"].as_str().unwrap().to_string();
    let (code, _) = env.run_json(&["finish", &id, "--json"]);
    assert_eq!(code, 0);
    std::thread::sleep(Duration::from_millis(300));
    // The dictation already ended: nothing to cancel.
    let out = env.run(&["cancel", &id]);
    assert_eq!(out.status.code(), Some(1));
    let (_, started) = env.run_json(&["start", "--sink", "return", "--json"]);
    let id = started["id"].as_str().unwrap().to_string();
    let out = env.run(&["cancel", &id]);
    assert_eq!(out.status.code(), Some(0));
    // It returns once the session has ended, so it can say how.
    let (_, status) = env.run_json(&["status", "--json"]);
    assert_eq!(status["state"]["sessions"], json!([]));
    assert_eq!(status["state"]["last_outcome"]["code"], "cancelled");
}

/// A herdr target that is not a terminal id (and machine name) is refused before anything records or anything
/// runs `hc`, for a start and for "insert again".
#[cfg(feature = "sink-herdr")]
#[test]
fn invalid_herdr_targets_are_invalid_params() {
    let (_env, info) = serve_script("badtarget", text_script("x", 0), None);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        for target in [
            json!({"terminal": "t1; rm -rf ~"}),
            json!({"terminal": "build-pane"}),
            json!({"terminal": "t7", "machine": "Box/../other"}),
        ] {
            let reply = call(
                &mut ws,
                3,
                "dictation.start",
                json!({"sink": "herdr-terminal", "target": target}),
            )
            .await;
            assert_eq!(reply["error"]["code"], -32602, "{target}: {reply}");
            assert!(
                reply["error"]["message"]
                    .as_str()
                    .unwrap()
                    .contains("not a valid target"),
                "{reply}"
            );
        }
        assert_eq!(
            ok(&mut ws, "dictation.status", json!({})).await["sessions"],
            json!([])
        );
        // "Insert again" checks the target the same way.
        let id = start(&mut ws, json!({"sink": "return"})).await;
        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        idle(&mut ws).await;
        let reply = call(
            &mut ws,
            4,
            "result.deliver",
            json!({"sink": "herdr-terminal", "target": {"terminal": "t1 x"}}),
        )
        .await;
        assert_eq!(reply["error"]["code"], -32602, "{reply}");
    });
}

/// A script model served by `base`, the fixture server's one body.
fn script_model(id: &str, base: &str, body: &[u8], vad: bool) -> Value {
    json!({"id": id, "url": format!("{base}/{id}.bin"), "sha256": Sha256::digest(body).iter().map(|b| format!("{b:02x}")).collect::<String>(),
           "size_bytes": body.len(), "vad": vad})
}

#[test]
fn a_scripts_catalogue_decides_what_is_installed_and_downloads_from_the_fixture() {
    let body: Vec<u8> = (0..4096u32).map(|i| (i % 251) as u8).collect();
    let fixture = fixture_http::serve(Behaviour {
        body: body.clone(),
        chunk: 4096,
        ..Behaviour::default()
    });
    let script = json!({"version": 1, "models": [
        script_model("base", &fixture.base, &body, false),
        script_model("tiny", &fixture.base, &body, false),
        script_model("silero", &fixture.base, &body, true),
    ]});
    let (_env, info) = serve_script("catalogue", script, None);
    rt().block_on(async {
        let mut ws = connect_hello_as(&info, "herdr-voice").await;
        subscribe(&mut ws, json!(["state", "models"])).await;
        let list = ok(&mut ws, "models.list", json!({})).await;
        let ids: Vec<&str> = list
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["base", "tiny", "silero"]);
        assert!(
            list.as_array()
                .unwrap()
                .iter()
                .all(|m| m["installed"] == false),
            "{list}"
        );
        let status = ok(&mut ws, "dictation.status", json!({})).await;
        assert_eq!(status["needs"], json!(["model"]));
        assert_eq!(
            error_code(&mut ws, "dictation.start", json!({"sink": "return"})).await,
            "error_model"
        );

        ok(&mut ws, "models.install", json!({"id": "base"})).await;
        until_event(&mut ws, "event.models", |p| {
            p["id"] == "base" && p["state"] == "installed"
        })
        .await
        .expect("base installs from the fixture server");
        let list = ok(&mut ws, "models.list", json!({})).await;
        assert_eq!(list[0]["installed"], true, "{list}");
        assert_eq!(
            list[2]["installed"], true,
            "the voice activity model comes with it: {list}"
        );
        let status = ok(&mut ws, "dictation.status", json!({})).await;
        assert!(
            status.get("needs").is_none_or(|n| n == &json!([])),
            "{status}"
        );
        let id = start(&mut ws, json!({"sink": "return"})).await;
        ok(&mut ws, "dictation.cancel", json!({ "id": id })).await;
    });
}

#[test]
fn a_service_the_cli_starts_reads_its_script_from_the_environment() {
    let env = TestEnv::new("ses-envscript");
    let file = env.root.join("ses-script.json");
    fs::write(
        &file,
        json!({"version": 1, "audio": {"source": "none"}}).to_string(),
    )
    .unwrap();
    let out = env
        .command(&["service", "connect", "--json"])
        .env("EARFUL_TEST_SCRIPT", &file)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let info = env
        .connection()
        .expect("the started service wrote its connection file");
    rt().block_on(async {
        let mut ws = connect_hello_as(&info, "herdr-voice").await;
        subscribe(&mut ws, json!(["state"])).await;
        start(&mut ws, json!({"sink": "return"})).await;
        let outcome = ended(&mut ws).await;
        assert_eq!(
            outcome["code"], "error_no_mic",
            "the scripted machine has no microphone: {outcome}"
        );
    });
    let _ = env.command(&["service", "stop", "--now"]).output();
}

fn device_script() -> Value {
    json!({"version": 1,
        "devices": [
            {"name": "Built-in Microphone", "default": true},
            {"name": "USB Headset", "level": 0.6}
        ],
        "transcripts": [{"result": "text", "text": "heard", "delay_ms": 0}]})
}

/// The next `event.devices`, or `None` after `HANG`.
async fn device_levels(ws: &mut Ws) -> Option<Value> {
    until_event(ws, "event.devices", |_| true).await
}

fn newest(levels: &Value, device: usize) -> f64 {
    levels["devices"][device]["levels"][7].as_f64().unwrap()
}

#[test]
fn a_device_test_sends_live_levels_only_to_the_client_that_asked() {
    let (_env, info) = serve_script("devtest", device_script(), None);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        let mut other = connect_hello(&info).await;
        subscribe(&mut ws, json!(["devices"])).await;
        subscribe(&mut other, json!(["devices"])).await;
        assert_eq!(
            ok(&mut ws, "devices.list", json!({})).await,
            json!([{"name": "Built-in Microphone", "default": true}, {"name": "USB Headset", "default": false}])
        );
        let first = ok(&mut ws, "devices.monitor", json!({})).await["test_id"]
            .as_str()
            .expect("a test id")
            .to_string();
        // About ten a second, each device at its scripted level once its first 100 ms are in.
        let from = Instant::now();
        let mut events = 0;
        let mut last = Value::Null;
        while from.elapsed() < SECOND {
            if let Some(levels) = device_levels(&mut ws).await {
                assert_eq!(levels["ended"], false);
                assert_eq!(levels["test_id"], first.as_str());
                events += 1;
                last = levels;
            }
        }
        assert!(events >= 8, "{events} device events in a second");
        assert_eq!(last["devices"][0]["name"], "Built-in Microphone");
        assert_eq!(last["devices"][1]["name"], "USB Headset");
        assert!(newest(&last, 0) < 0.01, "{last}");
        assert!((newest(&last, 1) - 0.6).abs() < 0.02, "{last}");
        assert!(last["devices"][0].get("detail").is_none());
        assert_eq!(
            // timing: a "nothing arrives" window, until its barrier (task 6.2)
            within(Duration::from_millis(300), device_levels(&mut other)).await,
            None,
            "another client gets none"
        );

        // A second call replaces the test; unknown names are reported, not opened. Every event names its test:
        // the first test's events (its `ended` last) all come before the second's, and none after.
        let second = ok(&mut ws, "devices.monitor", json!({"devices": ["USB Headset", "Gone", "USB Headset"]}))
            .await["test_id"]
            .as_str()
            .expect("a test id")
            .to_string();
        assert_ne!(first, second);
        let mut order = Vec::new();
        let levels = loop {
            let l = device_levels(&mut ws).await.expect("the new test's levels");
            order.push((l["test_id"].as_str().unwrap().to_string(), l["ended"] == true));
            if l["test_id"] == second.as_str() {
                break l;
            }
        };
        let (old, new) = order.split_at(order.len() - 1);
        assert!(old.iter().all(|(id, _)| *id == first), "{order:?}");
        assert_eq!(old.last(), Some(&(first.clone(), true)), "the first test ended first: {order:?}");
        assert_eq!(new, [(second.clone(), false)]);
        let from = Instant::now();
        while from.elapsed() < Duration::from_millis(500) {
            // timing: a "nothing arrives" window, until its barrier (task 6.2)
            if let Some(l) = within(Duration::from_millis(500), device_levels(&mut ws)).await {
                assert_eq!(l["test_id"], second.as_str(), "nothing of the first test after the second's start");
            }
        }
        assert_eq!(levels["devices"].as_array().unwrap().len(), 2, "{levels}");
        assert_eq!(levels["devices"][1]["name"], "Gone");
        assert_eq!(levels["devices"][1]["detail"], "not found");

        // Stopping it ends it with one last event; none come after.
        ok(&mut ws, "devices.unmonitor", json!({})).await;
        let end = until_event(&mut ws, "event.devices", |l| l["ended"] == true)
            .await
            .expect("an ended event");
        assert_eq!(end["test_id"], second.as_str());
        // The devices are closed: the last event's levels are all 0.
        assert_eq!(end["devices"][0]["levels"], json!([0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]));
        // timing: a "nothing arrives" window, until its barrier (task 6.2)
        assert_eq!(within(Duration::from_millis(300), device_levels(&mut ws)).await, None);
        // An empty list is refused rather than testing nothing for 60 s.
        let reply = call(&mut ws, 9, "devices.monitor", json!({"devices": []})).await;
        assert_eq!(reply["error"]["code"], -32602, "{reply}");
    });
}

#[test]
fn a_dictation_ends_the_device_test_and_none_starts_while_it_records() {
    let (_env, info) = serve_script(
        "devbusy",
        device_script(),
        Some("device = \"USB Headset\"\n"),
    );
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        subscribe(&mut ws, json!(["devices", "level"])).await;
        ok(&mut ws, "devices.monitor", json!({})).await;
        device_levels(&mut ws).await.expect("levels");
        let id = start(&mut ws, json!({"sink": "return"})).await;
        let end = until_event(&mut ws, "event.devices", |l| l["ended"] == true).await;
        assert!(end.is_some(), "the test ends when the dictation starts");
        // The dictation records from the configured device, at its level.
        let level = until_event(&mut ws, "event.level", |l| {
            l["id"] == id.as_str() && l["levels"][7].as_f64().unwrap() > 0.0
        })
        .await
        .expect("levels of the headset");
        assert!(
            (level["levels"][7].as_f64().unwrap() - 0.6).abs() < 0.02,
            "{level}"
        );
        assert_eq!(
            error_code(&mut ws, "devices.monitor", json!({})).await,
            "busy"
        );
        ok(&mut ws, "dictation.cancel", json!({ "id": id })).await;
        idle(&mut ws).await;
        ok(&mut ws, "devices.monitor", json!({})).await;
        assert!(
            device_levels(&mut ws).await.is_some(),
            "a test runs again once idle"
        );
    });
}

#[test]
fn a_missing_configured_device_falls_back_to_the_default_and_says_so() {
    let (_env, info) = serve_script(
        "devfallback",
        device_script(),
        Some("device = \"Unplugged Mic\"\n"),
    );
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        subscribe(&mut ws, json!(["state"])).await;
        let id = start(&mut ws, json!({"sink": "return"})).await;
        until_state(&mut ws, "recording").await;
        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        let outcome = ended(&mut ws).await;
        assert_eq!(outcome["code"], "returned");
        assert_eq!(outcome["notes"], json!([{"code": "device_fallback"}]));
    });
}

#[test]
fn a_slow_microphone_keeps_the_dictation_starting() {
    let script = json!({"version": 1, "open_delay_ms": 800});
    let (_env, info) = serve_script("slowmic", script, None);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        subscribe(&mut ws, json!(["state"])).await;
        let started = Instant::now();
        start(&mut ws, json!({"sink": "return"})).await;
        // Still starting while the microphone opens: the first state event says so, and so does the status.
        let first = until_event(&mut ws, "event.state", |_| true)
            .await
            .expect("a state event");
        assert_eq!(session_state(&first), Some("starting"), "{first}");
        let status = ok(&mut ws, "dictation.status", json!({})).await;
        assert_eq!(session_state(&status), Some("starting"), "{status}");
        until_state(&mut ws, "recording").await;
        assert!(
            started.elapsed() >= Duration::from_millis(800),
            "starting while the microphone opens"
        );
        let status = ok(&mut ws, "dictation.status", json!({})).await;
        assert_eq!(session_state(&status), Some("recording"));
    });
}

/// A microphone that opens at once but sends its first audio late (a Bluetooth headset switching profile, a source
/// waking from suspend) is not a lost one: `earful start` waits, then the dictation records and delivers as usual.
#[test]
fn a_late_first_audio_is_not_a_lost_microphone() {
    let script = json!({"version": 1, "first_audio_delay_ms": 1500,
        "transcripts": [{"result": "text", "text": "late mic", "delay_ms": 0}]});
    let (env, _info) = serve_script("latemic", script, None);
    let begun = Instant::now();
    let (code, started) = env.run_json(&["start", "--sink", "return", "--json"]);
    assert_eq!(code, 0, "{started}");
    assert_eq!(started["state"], "recording", "{started}");
    assert!(begun.elapsed() >= Duration::from_millis(1500));
    let (code, finished) = env.run_json(&["finish", "--json"]);
    assert_eq!(code, 0, "{finished}");
    let last = wait_for(|| {
        let (_, last) = env.run_json(&["last", "--json"]);
        (!last.is_null()).then_some(last)
    })
    .expect("a last result");
    assert_eq!(last["text"], "late mic");
    assert!(!last.to_string().contains("mic_lost"), "{last}");
}

// ---------------------------------------------------------------------------------------------------------------
// The reported version (journeys must not change on a version bump)

#[test]
fn a_test_mode_build_reports_the_scripts_earful_version_or_a_fixed_default() {
    // The service says the script's version in `hello`.
    let (env, info) = serve_script(
        "version",
        json!({"version": 1, "earful_version": "7.8.9-test.1"}),
        None,
    );
    rt().block_on(async {
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        send(&mut ws, hello_request(&info.token, "1.0")).await;
        let reply = recv(&mut ws).await.unwrap();
        assert_eq!(reply["result"]["service_version"], "7.8.9-test.1");
    });
    // `earful version` reads the script `EARFUL_TEST_SCRIPT` names.
    let mut command = env.command(&["version", "--json"]);
    command.env("EARFUL_TEST_SCRIPT", env.root.join("ses-script.json"));
    let output = command.output().unwrap();
    let version: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(version["version"], "7.8.9-test.1");
    // Without a script: the fixed default, not the crate's version.
    let (_, version) = env.run_json(&["version", "--json"]);
    assert_eq!(version["version"], "0.1.0");
    // A script without the field: the default too.
    let (_env, info) = serve_script("version-default", json!({"version": 1}), None);
    rt().block_on(async {
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        send(&mut ws, hello_request(&info.token, "1.0")).await;
        let reply = recv(&mut ws).await.unwrap();
        assert_eq!(reply["result"]["service_version"], "0.1.0");
    });
}

#[test]
fn a_dictation_runs_in_the_worker_and_a_crash_there_ends_only_that_one() {
    // The scripted results come from the test-mode worker (isolate-speech-engine design 12), which aborts at its
    // first job until the file exists; the next dictation gets a new worker.
    let script = json!({"version": 1, "transcripts": [{"result": "text", "text": "after the crash"}],
        "worker": {"faults": [{"at": "run", "fault": "abort", "unless": "crashed-once"}]}});
    let (env, info) = serve_script("crash", script, None);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        let id = start(&mut ws, json!({"sink": "return"})).await;
        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        let outcome = idle(&mut ws).await;
        assert_eq!(outcome["code"], "error_model", "{outcome}");
        assert_eq!(outcome["detail"], "the speech engine stopped unexpectedly");
        // What led to it is in the log file, with the dictation's id.
        let log = env.log_text();
        assert!(
            log.contains(&format!("earful: dictation {id} failed: transcription failed: the speech engine stopped: the channel closed")),
            "{log}"
        );
        fs::write(env.root.join("crashed-once"), "").unwrap();
        let id = start(&mut ws, json!({"sink": "return"})).await;
        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        assert_eq!(idle(&mut ws).await["code"], "returned");
        assert_eq!(
            ok(&mut ws, "result.last", json!({})).await["text"],
            "after the crash"
        );
    });
}

#[test]
fn a_broken_install_ends_the_dictation_with_error_internal_and_asks_to_reinstall() {
    // A worker that cannot start (here none at the path the service has) is not the model's fault, and setup cannot
    // fix it (isolate-speech-engine design 10a): error_internal, with a detail that says to reinstall.
    let mut env = TestEnv::new("ses-broken-install");
    let file = env.root.join("ses-script.json");
    fs::write(&file, json!({"version": 1}).to_string()).unwrap();
    let missing = env.root.join("no-such-worker");
    let info = env.serve_with_env(
        &["--test-script", file.to_str().unwrap()],
        &[("EARFUL_TEST_WORKER", missing.as_os_str())],
    );
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        let id = start(&mut ws, json!({"sink": "return"})).await;
        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        let outcome = idle(&mut ws).await;
        assert_eq!(outcome["code"], "error_internal", "{outcome}");
        // Which file is missing is the log's; the person reads what to do.
        assert_eq!(
            outcome["detail"],
            "Earful's install is broken; run Voice: setup to reinstall it"
        );
    });
}

#[test]
fn a_gpu_crash_retries_the_dictation_on_the_cpu_saves_backend_cpu_and_notes_it() {
    // Test mode's GPU worker (`gpu_worker`) crashes at its first job (isolate-speech-engine design 9, task 4.8): the
    // dictation is transcribed again by the CPU worker, `backend = "cpu"` is saved, and its outcome carries
    // `gpu_fallback`, once.
    let gpu = json!({"devices": [{"kind": "vulkan", "name": "Vulkan0", "description": "Scripted GPU"}],
        "faults": [{"at": "run", "fault": "abort"}]});
    let script = json!({"version": 1, "gpu_support": true,
        "transcripts": [{"result": "text", "text": "on the cpu"}], "gpu_worker": gpu});
    let (mut env, info) = serve_script("gpu-fallback", script.clone(), None);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        assert_eq!(
            ok(&mut ws, "config.get", json!({})).await["backend"],
            "auto"
        );
        let id = start(&mut ws, json!({"sink": "return"})).await;
        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        let outcome = idle(&mut ws).await;
        assert_eq!(outcome["code"], "returned", "{outcome}");
        assert_eq!(outcome["notes"], json!([{"code": "gpu_fallback"}]));
        assert_eq!(
            ok(&mut ws, "result.last", json!({})).await["text"],
            "on the cpu"
        );
        assert_eq!(ok(&mut ws, "config.get", json!({})).await["backend"], "cpu");
        // The next dictation runs on the CPU and says nothing more.
        let id = start(&mut ws, json!({"sink": "return"})).await;
        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        let outcome = idle(&mut ws).await;
        assert_eq!(outcome["code"], "returned", "{outcome}");
        assert_eq!(outcome["notes"], json!([]));
    });
    let saved = fs::read_to_string(env.root.join("config/earful/config.toml")).unwrap();
    assert!(saved.contains("backend = \"cpu\""), "{saved}");
    // A later service starts on the CPU: its GPU worker, which would crash again, is never tried.
    let (code, _) = env.run_json(&["service", "stop", "--json"]);
    assert_eq!(code, 0);
    assert_eq!(env.wait_exit(), Some(0));
    let file = env.root.join("ses-script.json");
    let info = env.serve_with(&["--test-script", file.to_str().unwrap()]);
    rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        let id = start(&mut ws, json!({"sink": "return"})).await;
        ok(&mut ws, "dictation.finish", json!({ "id": id })).await;
        let outcome = idle(&mut ws).await;
        assert_eq!(outcome["code"], "returned", "{outcome}");
        assert_eq!(outcome["notes"], json!([]));
    });
}
