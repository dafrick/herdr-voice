//! Test mode against real input (ADR 0021, task 9.0): the same dictation through the service in process, once
//! with test mode's scripted transcription and once with Whisper in the release worker, from the same recorded
//! audio, must reach the same outcome. Journeys rely on scripted results, so this keeps them to what real input
//! can give.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use earful::models::catalogue;
use earful::runtime::ConnectionInfo;
use earful::server::{Options, Server};
use earful::session::{Deps, ModelFiles, testmode};
use earful::transcribe::Script;
use earful::worker::WorkerTranscriber;
use serde_json::{Value, json};

use crate::common::{BASE, TINY, fixtures, model};
use crate::svc_common::{call, connect_hello, recv, send};

/// A service in process with `deps`.
pub async fn serve(deps: Deps) -> ConnectionInfo {
    let mut options = Options::new(earful::config::defaults());
    options.engine = deps;
    let server = Server::bind(options).await.unwrap();
    let info = server.connection_info();
    tokio::spawn(server.run(std::future::pending(), || {}));
    info
}

/// The script with `audio` (fixture paths are relative to their folder) and `transcripts`.
pub fn script(audio: Value, transcripts: Value) -> Script {
    let json = json!({"version": 1, "audio": audio, "transcripts": transcripts,
                      "clipboard": {"to": "unavailable"}});
    Script::parse(&json.to_string(), &fixtures()).unwrap()
}

/// The script's audio, with `whisper`, the Whisper model `model` and the VAD model next to it in place of its
/// transcripts.
fn real(script: &Script, whisper: Arc<WorkerTranscriber>, model: PathBuf) -> Deps {
    let vad = earful::transcribe::vad::model_path(&model);
    let mut deps = testmode::scripted(script, None).unwrap();
    deps.transcriber = whisper;
    deps.model = Some(Arc::new(move |_| {
        Ok(ModelFiles {
            whisper: earful::transcribe::CheckedFile::unchecked(&model),
            vad: Some(earful::transcribe::CheckedFile::unchecked(&vad)),
        })
    }));
    deps
}

/// What the client does during the dictation.
pub enum Then {
    /// Nothing: the dictation ends by itself (the microphone is lost).
    Wait,
    /// Finish after recording this long.
    Finish(Duration),
    /// Finish after this long, then cancel once transcribing and `ready` says so.
    CancelWhileTranscribing(Duration, Box<dyn Fn() -> bool + Send>),
}

/// How a dictation ended.
#[derive(Debug)]
pub struct Ended {
    pub outcome: Value,
    /// The text of `event.result`, if one came.
    pub text: Option<String>,
}

fn rpc(id: u64, method: &str, params: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
}

/// Runs one dictation with the `return` sink to its end.
pub async fn dictate(info: &ConnectionInfo, then: Then) -> Ended {
    let mut ws = connect_hello(info).await;
    let reply = call(
        &mut ws,
        1,
        "events.subscribe",
        json!({"topics": ["state", "result"]}),
    )
    .await;
    assert!(reply.get("result").is_some(), "{reply}");
    let reply = call(&mut ws, 2, "dictation.start", json!({"sink": "return"})).await;
    let id = reply["result"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("{reply}"))
        .to_owned();
    let started = Instant::now();
    let deadline = started + Duration::from_secs(120);
    let (finish_after, ready) = match then {
        Then::Wait => (None, None),
        Then::Finish(after) => (Some(after), None),
        Then::CancelWhileTranscribing(after, ready) => (Some(after), Some(ready)),
    };
    let (mut finished, mut transcribing, mut cancelled) = (false, false, false);
    let mut text = None;
    loop {
        assert!(Instant::now() < deadline, "the dictation did not end");
        if finish_after.is_some_and(|after| !finished && started.elapsed() >= after) {
            send(&mut ws, rpc(3, "dictation.finish", json!({ "id": id }))).await;
            finished = true;
        }
        if ready
            .as_ref()
            .is_some_and(|ready| transcribing && !cancelled && ready())
        {
            send(&mut ws, rpc(4, "dictation.cancel", json!({ "id": id }))).await;
            cancelled = true;
        }
        // timing: a poll interval for the finish and cancel above, not a limit
        let Ok(Some(msg)) = tokio::time::timeout(Duration::from_millis(5), recv(&mut ws)).await
        else {
            continue;
        };
        match msg["method"].as_str() {
            Some("event.result") => text = msg["params"]["text"].as_str().map(str::to_owned),
            Some("event.state") => {
                let state = &msg["params"];
                transcribing |= state["sessions"][0]["state"] == "transcribing";
                if state["sessions"] == json!([]) && state["last_outcome"]["id"] == id.as_str() {
                    // The result comes before the state that ends the session.
                    let outcome = state["last_outcome"].clone();
                    return Ended { outcome, text };
                }
            }
            _ => {}
        }
    }
}

/// Runs the same dictation scripted and real, with what `then` says for each (`None` for the scripted run), checks
/// that both end the same way, and returns the real one.
async fn compare(
    script: Script,
    model: PathBuf,
    then: impl Fn(Option<Arc<WorkerTranscriber>>) -> Then,
) -> Ended {
    // The models folder holds the Whisper model: the cache's, or the corrupt one's own folder.
    let folder = model.parent().unwrap().to_path_buf();
    let whisper = Arc::new(crate::common::transcriber_in(&folder, None));
    let scripted = serve(testmode::scripted(&script, None).unwrap()).await;
    let scripted = dictate(&scripted, then(None)).await;
    let real_service = serve(real(&script, Arc::clone(&whisper), model)).await;
    let real = dictate(&real_service, then(Some(whisper))).await;
    eprintln!("scripted: {scripted:?}\nreal: {real:?}");
    assert_eq!(scripted.outcome["code"], real.outcome["code"]);
    assert_eq!(scripted.outcome["notes"], real.outcome["notes"]);
    assert_eq!(scripted.text.is_some(), real.text.is_some());
    real
}

pub fn rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
}

/// `speech.wav` lasts 5 s; the finish comes after it, as a person would finish.
pub const AFTER_SPEECH: Duration = Duration::from_millis(5500);

pub fn speech(at_end: &str) -> Value {
    json!({"source": "wav", "path": "speech.wav", "at_end": at_end})
}

pub fn heard(ended: &Ended) -> String {
    ended.text.as_deref().unwrap_or_default().to_lowercase()
}

#[test]
fn speech_is_delivered() {
    let Some(tiny) = model(TINY) else {
        return;
    };
    let script = script(
        speech("silence"),
        json!([{"result": "text", "text": "This is a LibriVox recording."}]),
    );
    let real = rt().block_on(compare(script, tiny, |_| Then::Finish(AFTER_SPEECH)));
    assert_eq!(real.outcome["code"], "returned");
    assert!(
        heard(&real).contains(crate::engine::FIXTURE_WORD),
        "{real:?}"
    );
}

#[test]
fn silence_is_no_speech() {
    let Some(tiny) = model(TINY) else {
        return;
    };
    let script = script(
        json!({"source": "silence"}),
        json!([{"result": "no_speech"}]),
    );
    let real = rt().block_on(compare(script, tiny, |_| {
        Then::Finish(Duration::from_secs(2))
    }));
    assert_eq!(real.outcome["code"], "no_speech");
}

#[test]
fn recorded_noise_is_no_speech() {
    let Some(tiny) = model(TINY) else {
        return;
    };
    // Typing passes the energy gate; the VAD finds no speech in it.
    let script = script(
        json!({"source": "wav", "path": "noise-keyboard.wav"}),
        json!([{"result": "no_speech"}]),
    );
    let real = rt().block_on(compare(script, tiny, |_| Then::Finish(AFTER_SPEECH)));
    assert_eq!(real.outcome["code"], "no_speech");
}

#[test]
fn a_model_that_fails_to_load_is_a_model_error() {
    if model(TINY).is_none() {
        return;
    }
    // In a models folder of its own with the VAD model, removed when dropped, also when the test fails.
    let folder = tempfile::Builder::new()
        .prefix("model-tests-corrupt-")
        .tempdir()
        .unwrap();
    let corrupt = folder.path().join("model.bin");
    std::fs::write(&corrupt, b"not a model").unwrap();
    std::fs::copy(
        model(catalogue::VAD_FILE).unwrap(),
        earful::transcribe::vad::model_path(&corrupt),
    )
    .unwrap();
    let script = script(
        speech("silence"),
        json!([{"result": "error", "detail": "cannot load the model"}]),
    );
    let real = rt().block_on(compare(script, corrupt, |_| Then::Finish(AFTER_SPEECH)));
    assert_eq!(real.outcome["code"], "error_model");
    let detail = real.outcome["detail"].as_str().unwrap_or_default();
    // Earful's own sentence; the model's path is the log's (#243 follow-up).
    assert_eq!(
        detail,
        "the file is not in a model format Earful loads; reinstall the model with `earful models install`"
    );
}

#[test]
fn a_lost_microphone_delivers_what_was_recorded() {
    let Some(tiny) = model(TINY) else {
        return;
    };
    // The microphone is unplugged at the end of the speech.
    let script = script(
        speech("lost"),
        json!([{"result": "text", "text": "This is a LibriVox recording."}]),
    );
    let real = rt().block_on(compare(script, tiny, |_| Then::Wait));
    assert_eq!(real.outcome["code"], "returned");
    assert_eq!(real.outcome["notes"], json!([{"code": "mic_lost"}]));
    assert!(
        heard(&real).contains(crate::engine::FIXTURE_WORD),
        "{real:?}"
    );
}

#[test]
fn cancel_during_transcription_is_cancelled() {
    // base, which takes longer than tiny, so the cancel comes while Whisper runs.
    let Some(base) = model(BASE) else {
        return;
    };
    let script = script(
        speech("silence"),
        json!([{"result": "text", "text": "never delivered", "delay_ms": 30000}]),
    );
    let real = rt().block_on(compare(script, base, |whisper| {
        // Scripted: cancel once transcribing. Real: once the job runs in the worker, after the gate.
        let ready: Box<dyn Fn() -> bool + Send> = match whisper {
            None => Box::new(|| true),
            Some(w) => Box::new(move || w.jobs() > 0),
        };
        Then::CancelWhileTranscribing(AFTER_SPEECH, ready)
    }));
    assert_eq!(real.outcome["code"], "cancelled");
}
