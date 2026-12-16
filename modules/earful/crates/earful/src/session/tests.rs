//! The engine with fake microphones: that every ending releases the microphone, and the transitions that need
//! a source the test script cannot describe. The rest is tested end to end over the WebSocket
//! (`tests/sessions.rs`).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use earful_proto::types::{Device, OutcomeCode, SessionState};

use super::*;
use crate::audio::{FrameSink, InputInfo, OpenInput, SilenceSource};
use crate::events::ConnectionId;
use crate::sink::{ClipboardError, ReturnSink};
use crate::transcribe::ScriptedTranscriber;
use crate::transcribe::script::ScriptedResult;

/// Counts how often the microphone is opened and released.
#[derive(Default)]
struct Counts {
    opened: AtomicUsize,
    released: AtomicUsize,
}

/// The source's guard, counting its drop.
struct Released {
    counts: Arc<Counts>,
    _guard: Box<dyn Send>,
}

impl Drop for Released {
    fn drop(&mut self) {
        self.counts.released.fetch_add(1, Ordering::SeqCst);
    }
}

/// Silence, counted; with `delay`, audio starts only after that long (a slow device).
struct CountingMic {
    counts: Arc<Counts>,
    delay: Duration,
    /// Report the device lost (unplugged) after this long.
    lose_after: Option<Duration>,
}

impl AudioSource for CountingMic {
    fn devices(&self) -> Result<Vec<Device>, crate::audio::AudioError> {
        Ok(vec![])
    }

    fn open(
        &self,
        choice: &DeviceChoice,
        sink: FrameSink,
    ) -> Result<OpenInput, crate::audio::AudioError> {
        self.counts.opened.fetch_add(1, Ordering::SeqCst);
        let inner = if self.delay.is_zero() && self.lose_after.is_none() {
            SilenceSource::new().open(choice, sink)?
        } else {
            let (delay, lose_after) = (self.delay, self.lose_after);
            let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let flag = Arc::clone(&stop);
            let mut sink = sink;
            std::thread::spawn(move || {
                std::thread::sleep(delay);
                let started = Instant::now();
                while !flag.load(Ordering::Acquire) {
                    if lose_after.is_some_and(|d| started.elapsed() >= d) {
                        sink.lost();
                    }
                    sink.push(&[0.0; 160]);
                    std::thread::sleep(Duration::from_millis(10));
                }
            });
            struct Stop(Arc<std::sync::atomic::AtomicBool>);
            impl Drop for Stop {
                fn drop(&mut self) {
                    self.0.store(true, Ordering::Release);
                }
            }
            OpenInput {
                info: InputInfo {
                    device: "slow".into(),
                    fallback: false,
                    sample_rate: 16_000,
                },
                guard: Box::new(Stop(stop)),
            }
        };
        Ok(OpenInput {
            info: inner.info,
            guard: Box::new(Released {
                counts: Arc::clone(&self.counts),
                _guard: inner.guard,
            }),
        })
    }
}

struct NoClipboard;

impl Clipboard for NoClipboard {
    fn set_text(&self, _text: &str) -> Result<(), ClipboardError> {
        Err(ClipboardError::Unavailable("test".into()))
    }
}

fn engine(
    audio: Arc<dyn AudioSource>,
    results: Vec<ScriptedResult>,
) -> (Engine, watch::Sender<Stop>) {
    engine_with(audio, results, Arc::new(crate::config::defaults))
}

fn engine_with(
    audio: Arc<dyn AudioSource>,
    results: Vec<ScriptedResult>,
    config: ConfigSource,
) -> (Engine, watch::Sender<Stop>) {
    let deps = Deps {
        audio,
        transcriber: Arc::new(ScriptedTranscriber::new(results)),
        clipboard: Arc::new(NoClipboard),
        sinks: Arc::new(Sinks::from_list(vec![Box::new(ReturnSink)])),
        model: None,
        runtime_dir: None,
    };
    let (stop, stopping) = watch::channel(Stop::None);
    let model: ModelResolver = Arc::new(|_| Some(PathBuf::from("model")));
    (
        Engine::new(Hub::default(), deps, model, config, stopping),
        stop,
    )
}

fn counting(delay: Duration) -> (Arc<Counts>, Arc<dyn AudioSource>) {
    counting_mic(delay, None)
}

fn counting_mic(
    delay: Duration,
    lose_after: Option<Duration>,
) -> (Arc<Counts>, Arc<dyn AudioSource>) {
    let counts = Arc::new(Counts::default());
    let mic = CountingMic {
        counts: Arc::clone(&counts),
        delay,
        lose_after,
    };
    (counts, Arc::new(mic))
}

fn owner() -> ClientConnection {
    ClientConnection {
        id: ConnectionId::next(),
        client: "test".into(),
    }
}

fn start_params(limit_s: Option<u32>) -> DictationStartParams {
    DictationStartParams {
        sink: SinkKind::Return,
        target: None,
        limit_s,
    }
}

async fn wait_until(limit: Duration, mut f: impl FnMut() -> bool) {
    let deadline = Instant::now() + limit;
    while !f() {
        assert!(Instant::now() < deadline, "timed out");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn outcome(engine: &Engine) -> OutcomeCode {
    wait_until(Duration::from_secs(5), || {
        engine.status().sessions.is_empty()
    })
    .await;
    engine.status().last_outcome.expect("an outcome").code
}

fn session_state(engine: &Engine) -> Option<SessionState> {
    engine.status().sessions.first().map(|s| s.state)
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_while_recording_releases_the_mic() {
    let (counts, mic) = counting(Duration::ZERO);
    let (engine, _stop) = engine(mic, vec![]);
    let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
    wait_until(Duration::from_secs(2), || {
        session_state(&engine) == Some(SessionState::Recording)
    })
    .await;
    engine.cancel(&id).unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::Cancelled);
    assert_eq!(counts.opened.load(Ordering::SeqCst), 1);
    assert_eq!(counts.released.load(Ordering::SeqCst), 1);
    assert_eq!(engine.last(), None, "a cancel keeps nothing");
}

#[tokio::test(flavor = "multi_thread")]
async fn every_ending_releases_the_mic() {
    let results = vec![
        ScriptedResult::Error {
            detail: "boom".into(),
            delay_ms: 0,
        },
        ScriptedResult::NoSpeech { delay_ms: 0 },
        ScriptedResult::Text {
            text: "hi".into(),
            delay_ms: 300,
        },
    ];
    let (counts, mic) = counting(Duration::ZERO);
    let (engine, _stop) = engine(mic, results);
    for want in [OutcomeCode::ErrorModel, OutcomeCode::NoSpeech] {
        let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
        engine.finish(&id).unwrap();
        assert_eq!(outcome(&engine).await, want);
    }
    // Cancel during transcription.
    let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
    engine.finish(&id).unwrap();
    wait_until(Duration::from_secs(2), || {
        session_state(&engine) == Some(SessionState::Transcribing)
    })
    .await;
    // Released while it is still transcribing: before inference, not after.
    wait_until(Duration::from_millis(250), || {
        counts.released.load(Ordering::SeqCst) == 3
    })
    .await;
    assert_eq!(session_state(&engine), Some(SessionState::Transcribing));
    engine.cancel(&id).unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::Cancelled);
    // The limit, and a stop with --now.
    let _ = engine.start(&owner(), start_params(Some(1))).await.unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::Returned);
    assert_eq!(counts.opened.load(Ordering::SeqCst), 4);
    assert_eq!(counts.released.load(Ordering::SeqCst), 4);
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_now_cancels_and_releases_the_mic() {
    let (counts, mic) = counting(Duration::ZERO);
    let (engine, stop) = engine(mic, vec![]);
    engine.start(&owner(), start_params(None)).await.unwrap();
    wait_until(Duration::from_secs(2), || {
        session_state(&engine) == Some(SessionState::Recording)
    })
    .await;
    stop.send(Stop::Now).unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::Cancelled);
    assert_eq!(counts.released.load(Ordering::SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn starting_lasts_until_audio_arrives() {
    let (_counts, mic) = counting(Duration::from_millis(400));
    let (engine, _stop) = engine(mic, vec![]);
    let started = Instant::now();
    engine.start(&owner(), start_params(None)).await.unwrap();
    assert_eq!(session_state(&engine), Some(SessionState::Starting));
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(session_state(&engine), Some(SessionState::Starting));
    wait_until(Duration::from_secs(2), || {
        session_state(&engine) == Some(SessionState::Recording)
    })
    .await;
    assert!(started.elapsed() >= Duration::from_millis(400));
    engine.cancel_all();
    assert_eq!(outcome(&engine).await, OutcomeCode::Cancelled);
}

#[tokio::test(flavor = "multi_thread")]
async fn one_session_at_a_time() {
    let (_counts, mic) = counting(Duration::ZERO);
    let (engine, _stop) = engine(mic, vec![]);
    let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
    let busy = engine
        .start(&owner(), start_params(None))
        .await
        .unwrap_err();
    let data = busy.error_data().unwrap();
    assert_eq!(data.code, ErrorCode::Busy);
    assert_eq!(data.owner.as_deref(), Some("test"));
    assert_eq!(data.target_label.as_deref(), Some("test"));
    assert_eq!(
        engine
            .finish("d-other")
            .unwrap_err()
            .error_data()
            .unwrap()
            .code,
        ErrorCode::SessionNotFound
    );
    engine.cancel(&id).unwrap();
    outcome(&engine).await;
}

#[test]
fn target_labels() {
    let t = Target {
        terminal: "t7".into(),
        machine: None,
    };
    let remote = Target {
        terminal: "t7".into(),
        machine: Some("box".into()),
    };
    assert_eq!(target_label(SinkKind::HerdrTerminal, Some(&t), "x"), "t7");
    assert_eq!(
        target_label(SinkKind::HerdrTerminal, Some(&remote), "x"),
        "box/t7"
    );
    assert_eq!(target_label(SinkKind::Clipboard, None, "x"), "clipboard");
    assert_eq!(
        target_label(SinkKind::Return, None, "herdr-voice"),
        "herdr-voice"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn failed_and_lost_microphones_are_released() {
    // A capture that fails mid-recording ends with error_mic.
    let (counts, mic) = counting(Duration::ZERO);
    let (failing, _stop) = engine(mic, vec![]);
    failing.set_hooks(run::TestHooks {
        capture_fail_after: Some(1600),
        ..Default::default()
    });
    failing.start(&owner(), start_params(None)).await.unwrap();
    assert_eq!(outcome(&failing).await, OutcomeCode::ErrorMic);
    assert_eq!(counts.released.load(Ordering::SeqCst), 1);

    // A lost microphone finishes the session with what it has.
    let (counts, mic) = counting_mic(Duration::ZERO, Some(Duration::from_millis(200)));
    let (lost, _stop2) = engine(
        mic,
        vec![ScriptedResult::Text {
            text: "kept".into(),
            delay_ms: 0,
        }],
    );
    lost.start(&owner(), start_params(None)).await.unwrap();
    assert_eq!(outcome(&lost).await, OutcomeCode::Returned);
    let notes = lost.status().last_outcome.unwrap().notes;
    assert_eq!(
        notes.first().map(|n| n.code),
        Some(earful_proto::types::NoteCode::MicLost)
    );
    assert_eq!(counts.opened.load(Ordering::SeqCst), 1);
    assert_eq!(counts.released.load(Ordering::SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_panicking_session_ends_and_frees_the_engine() {
    let (counts, mic) = counting(Duration::ZERO);
    let (engine, _stop) = engine(mic, vec![]);
    engine.set_hooks(run::TestHooks {
        panic_after_open: true,
        ..Default::default()
    });
    engine.start(&owner(), start_params(None)).await.unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::ErrorInternal);
    assert_eq!(
        counts.released.load(Ordering::SeqCst),
        1,
        "the unwind released the mic"
    );
    // Not busy: the next dictation starts.
    let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
    engine.cancel(&id).unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::Cancelled);
}

#[tokio::test(flavor = "multi_thread")]
async fn config_is_read_at_every_start_and_the_limit_capped() {
    let store = Arc::new(Mutex::new(crate::config::defaults()));
    let live = Arc::clone(&store);
    let (_counts, mic) = counting(Duration::ZERO);
    let (engine, _stop) = engine_with(mic, vec![], Arc::new(move || live.lock().unwrap().clone()));
    for (limit_s, want_ms) in [(42, 42_000), (100_000, 1_800_000)] {
        let mut config = crate::config::defaults();
        config.limit_s = limit_s;
        *store.lock().unwrap() = config;
        let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
        assert_eq!(engine.status().sessions[0].limit_ms, want_ms);
        engine.cancel(&id).unwrap();
        outcome(&engine).await;
    }
    let err = engine
        .start(&owner(), start_params(Some(1801)))
        .await
        .unwrap_err();
    assert_eq!(err.code, INVALID_PARAMS);
}
