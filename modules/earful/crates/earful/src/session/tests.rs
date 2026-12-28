//! The engine with fake microphones: that every ending releases the microphone, and the transitions that need
//! a source the test script cannot describe. The rest is tested end to end over the WebSocket
//! (`tests/sessions.rs`).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use earful_proto::types::{Device, Need, NoteCode, OutcomeCode, SessionState};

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
        // With a delay it opens as "slow" (see `open`), the device a device test asks for.
        Ok(vec![Device {
            name: "slow".into(),
            default: true,
        }])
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
    let model: ModelResolver = Arc::new(|_| Ok(ModelFiles::whisper("model")));
    engine_full(
        audio,
        results,
        config,
        Sinks::from_list(vec![Box::new(ReturnSink)]),
        model,
    )
}

fn engine_full(
    audio: Arc<dyn AudioSource>,
    results: Vec<ScriptedResult>,
    config: ConfigSource,
    sinks: Sinks,
    model: ModelResolver,
) -> (Engine, watch::Sender<Stop>) {
    let deps = Deps {
        audio,
        transcriber: Arc::new(ScriptedTranscriber::new(results)),
        clipboard: Arc::new(NoClipboard),
        sinks: Arc::new(sinks),
        model: None,
        runtime_dir: None,
    };
    let (stop, stopping) = watch::channel(Stop::None);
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

/// Polls `f` until it holds, up to `HANG`.
async fn wait_until(mut f: impl FnMut() -> bool) {
    let done = async {
        while !f() {
            // timing: a poll interval, not a limit
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    assert!(
        tokio::time::timeout(crate::hang::HANG, done).await.is_ok(),
        "timed out"
    );
}

async fn outcome(engine: &Engine) -> OutcomeCode {
    wait_until(|| engine.status().sessions.is_empty()).await;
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
    wait_until(|| session_state(&engine) == Some(SessionState::Recording)).await;
    engine.cancel(&id).unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::Cancelled);
    assert_eq!(counts.opened.load(Ordering::SeqCst), 1);
    // Released in the background, after the outcome.
    wait_until(|| counts.released.load(Ordering::SeqCst) == 1).await;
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
            until: None,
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
    wait_until(|| session_state(&engine) == Some(SessionState::Transcribing)).await;
    // Released while it is still transcribing: before inference, not after.
    wait_until(|| counts.released.load(Ordering::SeqCst) == 3).await;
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
    wait_until(|| session_state(&engine) == Some(SessionState::Recording)).await;
    stop.send(Stop::Now).unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::Cancelled);
    // Released in the background, after the outcome.
    wait_until(|| counts.released.load(Ordering::SeqCst) == 1).await;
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
    wait_until(|| session_state(&engine) == Some(SessionState::Recording)).await;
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
            until: None,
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

/// A sink that panics when it delivers (as one whose process died would fail).
struct PanicSink;

impl crate::sink::Sink for PanicSink {
    fn kind(&self) -> SinkKind {
        SinkKind::Clipboard
    }

    fn check(&self, _target: Option<&Target>) -> Result<(), CheckError> {
        Ok(())
    }

    fn deliver(&self, text: &str, _opts: &DeliverOptions<'_>) -> Delivery {
        // As an `expect` on a formatted value would: the message holds the text.
        panic!("cannot paste {text}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sink_that_fails_at_delivery_keeps_the_text_and_says_why() {
    let (_counts, mic) = counting(Duration::ZERO);
    let model: ModelResolver = Arc::new(|_| Ok(ModelFiles::whisper("model")));
    let (engine, _stop) = engine_full(
        mic,
        vec![ScriptedResult::Text {
            text: "not lost 41c9".into(),
            delay_ms: 0,
            until: None,
        }],
        Arc::new(crate::config::defaults),
        Sinks::from_list(vec![Box::new(PanicSink)]),
        model,
    );
    let params = DictationStartParams {
        sink: SinkKind::Clipboard,
        target: None,
        limit_s: None,
    };
    let id = engine.start(&owner(), params).await.unwrap().id;
    engine.finish(&id).unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::ErrorInternal);
    let ended = engine.status().last_outcome.unwrap();
    assert!(
        ended.detail.as_deref().unwrap_or("").contains("clipboard"),
        "{ended:?}"
    );
    let kept = engine.last().expect("the text is kept");
    assert_eq!(kept.text, "not lost 41c9");
    // The panic was reported by sink name, never with its message.
    let reported = quiet::REPORTED.lock().unwrap().clone();
    assert!(
        reported
            .iter()
            .any(|l| l.contains("sink clipboard panicked")),
        "{reported:?}"
    );
    assert!(reported.iter().all(|l| !l.contains("41c9")), "{reported:?}");
    assert_eq!(kept.outcome.code, OutcomeCode::ErrorInternal);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_kept_result_is_one_line_and_says_so() {
    // always-join-lines design 2: every path gets one line, the `return` sink and the kept result too.
    let (_counts, mic) = counting(Duration::ZERO);
    let (engine, _stop) = engine(
        mic,
        vec![ScriptedResult::Text {
            text: "first line\r\n\nsecond\u{2028}third\n".into(),
            delay_ms: 0,
            until: None,
        }],
    );
    let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
    engine.finish(&id).unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::Returned);
    let kept = engine.last().expect("the text is kept");
    assert_eq!(kept.text, "first line second third");
    assert_eq!(kept.raw, "first line second third");
    assert!(
        kept.outcome
            .notes
            .iter()
            .any(|n| n.code == earful_proto::types::NoteCode::JoinedLines),
        "{:?}",
        kept.outcome
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_one_line_result_has_no_joined_note() {
    let (_counts, mic) = counting(Duration::ZERO);
    let (engine, _stop) = engine(
        mic,
        vec![ScriptedResult::Text {
            text: "just one line\n".into(),
            delay_ms: 0,
            until: None,
        }],
    );
    let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
    engine.finish(&id).unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::Returned);
    let kept = engine.last().expect("the text is kept");
    assert_eq!(kept.text, "just one line");
    assert!(kept.outcome.notes.is_empty(), "{:?}", kept.outcome);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_model_is_resolved_once_outside_the_state_lock() {
    let (_counts, mic) = counting(Duration::ZERO);
    let calls = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&calls);
    let model: ModelResolver = Arc::new(move |_| {
        counted.fetch_add(1, Ordering::SeqCst);
        Ok(ModelFiles::whisper("model"))
    });
    // The model setting changes between that look and the start.
    let reads = Arc::new(AtomicUsize::new(0));
    let config: ConfigSource = Arc::new(move || {
        let mut c = crate::config::defaults();
        if reads.fetch_add(1, Ordering::SeqCst) > 0 {
            c.model = "small".into();
        }
        c
    });
    let (engine, _stop) = engine_full(
        mic,
        vec![],
        config,
        Sinks::from_list(vec![Box::new(ReturnSink)]),
        model,
    );
    let err = engine
        .start(&owner(), start_params(None))
        .await
        .unwrap_err();
    let data = err.error_data().unwrap();
    assert_eq!(data.code, ErrorCode::ErrorModel);
    assert!(data.detail.unwrap().contains("changed"));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(engine.status().sessions.is_empty());
}

#[test]
fn a_model_is_hashed_once_per_file() {
    let (tmp, models, store) = models_with(false);
    let dir = tmp.path();
    std::fs::write(dir.join("ggml-w.bin"), b"wwww").unwrap();
    let resolve = installed_model(Some(models.clone()), store.clone());
    let config = store.get();
    assert!(resolve(&config).is_ok());
    assert!(resolve(&config).is_ok());
    assert_eq!(models.hashed(), 1, "an unchanged file was hashed again");
    // Replaced by a damaged file of the same size: hashed again, and refused.
    std::fs::remove_file(dir.join("ggml-w.bin")).unwrap();
    std::fs::write(dir.join("ggml-w.bin"), b"wwwx").unwrap();
    assert_eq!(resolve(&config), Err(Unusable::Damaged));
    assert_eq!(models.hashed(), 2);
}

#[test]
fn the_warm_up_tells_subscribers_of_a_damaged_model() {
    let (tmp, models, _store) = models_with(false);
    let hub = models.hub();
    // The right size, the wrong bytes: installed until checked.
    std::fs::write(tmp.path().join("ggml-w.bin"), b"wwwx").unwrap();
    models.refresh_needs();
    assert!(
        !hub.state().needs.contains(&Need::Model),
        "needs a model before the check"
    );
    assert!(models.list().iter().any(|m| m.id == "w" && m.installed));
    assert_eq!(models.hashed(), 0, "the listing or the state hashed");
    let mut watch = hub.watch_state();
    watch.borrow_and_update();
    models.warm();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !watch.has_changed().unwrap_or(false) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        watch.borrow_and_update().needs.contains(&Need::Model),
        "subscribers were not told"
    );
    assert!(models.list().iter().any(|m| m.id == "w" && !m.installed));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_start_with_a_damaged_model_says_so_and_needs_a_model() {
    let (_counts, mic) = counting(Duration::ZERO);
    let (tmp, models, store) = models_with(false);
    // Listed as installed (its size is right) until it is checked.
    std::fs::write(tmp.path().join("ggml-w.bin"), b"wwwx").unwrap();
    let hub = models.hub();
    models.refresh_needs();
    let live = store.clone();
    let (engine, _stop) = engine_full(
        mic,
        vec![],
        Arc::new(move || live.get()),
        Sinks::from_list(vec![Box::new(ReturnSink)]),
        installed_model(Some(models), store.clone()),
    );
    let err = engine
        .start(&owner(), start_params(None))
        .await
        .unwrap_err();
    let data = err.error_data().unwrap();
    assert_eq!(data.code, ErrorCode::ErrorModel);
    let detail = data.detail.unwrap();
    assert!(detail.contains("model w is damaged or changed"), "{detail}");
    assert!(detail.contains("earful models install w"), "{detail}");
    assert_eq!(hub.state().needs, vec![Need::Model]);
}

/// A models folder with a test catalogue: Whisper model `w` (4 bytes) and, when `vad`, a 3-byte voice activity
/// model `v`.
fn models_with(vad: bool) -> (tempfile::TempDir, Models, crate::config::Store) {
    use crate::models::catalogue::{Catalogue, Entry};
    use sha2::{Digest, Sha256};
    let hex = |b: &[u8]| -> String {
        Sha256::digest(b)
            .iter()
            .map(|x| format!("{x:02x}"))
            .collect()
    };
    let entry = |id: &str, bytes: &[u8]| Entry {
        id: id.into(),
        file: format!("ggml-{id}.bin"),
        url: format!("https://127.0.0.1/{id}"),
        sha256: hex(bytes),
        size_bytes: bytes.len() as u64,
        english_only: false,
        cpu_only: false,
    };
    let mut catalogue = Catalogue::new(vec![entry("w", b"wwww")]);
    if vad {
        catalogue = catalogue.with_vad(entry("v", b"vvv"));
    }
    // Removed when the guard drops, also when an assertion fails.
    let tmp = tempfile::Builder::new()
        .prefix("ses-models-")
        .tempdir()
        .unwrap();
    let dir = tmp.path().to_path_buf();
    let mut config = crate::config::defaults();
    config.model = "w".into();
    let store = crate::config::Store::new(config, None, catalogue);
    let models = Models::new(
        dir.clone(),
        crate::models::download::Fetch::default(),
        Hub::default(),
        store.clone(),
    );
    (tmp, models, store)
}

#[test]
fn installed_model_needs_whisper_and_the_voice_activity_model() {
    let (tmp, models, store) = models_with(true);
    let dir = tmp.path();
    let resolve = installed_model(Some(models), store.clone());
    let config = store.get();
    let not_installed = Err(Unusable::NotInstalled);
    assert_eq!(resolve(&config), not_installed, "nothing installed");
    std::fs::write(dir.join("ggml-w.bin"), b"wwww").unwrap();
    assert_eq!(resolve(&config), not_installed, "no voice activity model");
    std::fs::write(dir.join("ggml-v.bin"), b"xxx").unwrap();
    assert_eq!(
        resolve(&config),
        Err(Unusable::Damaged),
        "a corrupt voice activity model"
    );
    std::fs::write(dir.join("ggml-v.bin"), b"vvv").unwrap();
    let checked = |name: &str| {
        let path = dir.join(name);
        crate::transcribe::CheckedFile::new(&path, crate::transcribe::file_id(&path).unwrap())
    };
    assert_eq!(
        resolve(&config),
        Ok(ModelFiles {
            whisper: checked("ggml-w.bin"),
            vad: Some(checked("ggml-v.bin")),
        })
    );
    std::fs::write(dir.join("ggml-w.bin"), b"ww").unwrap();
    assert_eq!(
        resolve(&config),
        not_installed,
        "a Whisper file of the wrong size"
    );
    // The same size, other bytes: whisper.cpp must never read a file that does not match its SHA-256.
    std::fs::write(dir.join("ggml-w.bin"), b"wxww").unwrap();
    assert_eq!(
        resolve(&config),
        Err(Unusable::Damaged),
        "a Whisper file that does not match its hash"
    );

    // A catalogue without a voice activity model needs only Whisper; no models folder means no model.
    let (tmp, models, store) = models_with(false);
    let dir = tmp.path();
    std::fs::write(dir.join("ggml-w.bin"), b"wwww").unwrap();
    let resolve = installed_model(Some(models), store.clone());
    let path = dir.join("ggml-w.bin");
    assert_eq!(
        resolve(&store.get()).map(|m| (m.whisper.path, m.vad)),
        Ok((path, None))
    );
    assert_eq!(
        installed_model(None, store.clone())(&store.get()),
        Err(Unusable::NotInstalled)
    );
}

/// Records what each request asked for, and finds no speech.
#[derive(Default)]
struct Recording(std::sync::Mutex<Vec<(PathBuf, crate::transcribe::Vad)>>);

impl Transcriber for Recording {
    fn preload(&self, _: &crate::transcribe::CheckedFile) {}

    fn transcribe(&self, request: Request) -> Result<Transcript, TranscribeError> {
        self.0
            .lock()
            .unwrap()
            .push((request.model.path, request.vad));
        Ok(Transcript::NoSpeech)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_models_vad_file_reaches_the_transcriber() {
    use crate::transcribe::Vad;
    // With the catalogue's VAD file, and with a catalogue that has none (`vad: None`): then the gate alone.
    for (vad, want) in [
        (
            Some(PathBuf::from("/models/ggml-silero-v6.2.0.bin")),
            Vad::File(CheckedFile::unchecked("/models/ggml-silero-v6.2.0.bin")),
        ),
        (None, Vad::Off),
    ] {
        dictate_with_vad(vad, want).await;
    }
}

async fn dictate_with_vad(vad: Option<PathBuf>, want: crate::transcribe::Vad) {
    let (_counts, mic) = counting(Duration::ZERO);
    let recording = Arc::new(Recording::default());
    let deps = Deps {
        audio: mic,
        transcriber: Arc::clone(&recording) as Arc<dyn Transcriber>,
        clipboard: Arc::new(NoClipboard),
        sinks: Arc::new(Sinks::from_list(vec![Box::new(ReturnSink)])),
        model: None,
        runtime_dir: None,
    };
    let (_stop, stopping) = watch::channel(Stop::None);
    let model: ModelResolver = Arc::new(move |_| {
        Ok(ModelFiles {
            whisper: CheckedFile::unchecked("/models/ggml-base.bin"),
            vad: vad.clone().map(CheckedFile::unchecked),
        })
    });
    let engine = Engine::new(
        Hub::default(),
        deps,
        model,
        Arc::new(crate::config::defaults),
        stopping,
    );
    let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
    engine.finish(&id).unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::NoSpeech);
    assert_eq!(
        *recording.0.lock().unwrap(),
        vec![(PathBuf::from("/models/ggml-base.bin"), want)]
    );
}

/// A transcriber that moved to the CPU before the first request (isolate-speech-engine design 9), and gives text.
#[derive(Default)]
struct FellBack(std::sync::atomic::AtomicBool);

impl Transcriber for FellBack {
    fn preload(&self, _: &crate::transcribe::CheckedFile) {}

    fn transcribe(&self, _: Request) -> Result<Transcript, TranscribeError> {
        Ok(Transcript::Text("hello".into()))
    }

    fn take_gpu_fallback(&self) -> bool {
        self.0.swap(false, std::sync::atomic::Ordering::SeqCst)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_next_outcome_after_the_gpu_fallback_carries_its_note_once() {
    let (_counts, mic) = counting(Duration::ZERO);
    let transcriber = Arc::new(FellBack(std::sync::atomic::AtomicBool::new(true)));
    let deps = Deps {
        audio: mic,
        transcriber: Arc::clone(&transcriber) as Arc<dyn Transcriber>,
        clipboard: Arc::new(NoClipboard),
        sinks: Arc::new(Sinks::from_list(vec![Box::new(ReturnSink)])),
        model: None,
        runtime_dir: None,
    };
    let (_stop, stopping) = watch::channel(Stop::None);
    let model: ModelResolver = Arc::new(|_| {
        Ok(ModelFiles {
            whisper: CheckedFile::unchecked("/models/ggml-base.bin"),
            vad: None,
        })
    });
    let engine = Engine::new(
        Hub::default(),
        deps,
        model,
        Arc::new(crate::config::defaults),
        stopping,
    );
    let codes = |engine: &Engine| -> Vec<NoteCode> {
        let last = engine.status().last_outcome.unwrap();
        last.notes.iter().map(|n| n.code).collect()
    };
    for want in [vec![NoteCode::GpuFallback], vec![]] {
        let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
        engine.finish(&id).unwrap();
        assert_eq!(outcome(&engine).await, OutcomeCode::Returned);
        assert_eq!(codes(&engine), want);
    }
}

#[test]
fn without_a_vad_model_only_test_builds_dictate() {
    use crate::transcribe::Vad;
    let file = CheckedFile::unchecked("/m/ggml-silero-v6.2.0.bin");
    assert_eq!(
        request_vad(Some(file.clone()), false),
        Some(Vad::File(file.clone()))
    );
    assert_eq!(request_vad(Some(file.clone()), true), Some(Vad::File(file)));
    // A release build refuses to start (error_model) rather than dictate with the gate alone.
    assert_eq!(request_vad(None, false), None);
    assert_eq!(request_vad(None, true), Some(Vad::Off));
}

#[test]
fn the_builtin_catalogue_never_resolves_without_its_vad_model() {
    // Earful's own catalogue always names the companion: a resolved model always carries it, so `Vad::Off` cannot
    // come from it. A Whisper file of the right size, without the VAD file, does not resolve at all.
    let catalogue = crate::models::catalogue::Catalogue::builtin();
    assert!(catalogue.vad().is_some());
    let tmp = tempfile::Builder::new()
        .prefix("ses-builtin-")
        .tempdir()
        .unwrap();
    let mut config = crate::config::defaults();
    config.model = "tiny".into();
    let store = crate::config::Store::new(config, None, catalogue.clone());
    let models = Models::new(
        tmp.path().to_path_buf(),
        crate::models::download::Fetch::default(),
        Hub::default(),
        store.clone(),
    );
    let tiny = catalogue.get("tiny").unwrap();
    std::fs::File::create(tmp.path().join(&tiny.file))
        .unwrap()
        .set_len(tiny.size_bytes)
        .unwrap();
    // Not even the Whisper file passes: its bytes are not tiny's. A file of the right size alone is never a model.
    assert!(models.path("tiny").is_none());
    let resolve = installed_model(Some(models), store.clone());
    assert_eq!(resolve(&store.get()), Err(Unusable::Damaged));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_test_ends_with_its_connection() {
    let counts = Arc::new(Counts::default());
    let mic = Arc::new(CountingMic {
        counts: Arc::clone(&counts),
        // With a delay the fake opens as the device "slow" itself, not as a fallback.
        delay: Duration::from_millis(1),
        lose_after: None,
    });
    let (engine, _stop) = engine(mic, vec![]);
    let me = ConnectionId::next();
    let guard = engine.device_test_guard(me);
    let other = engine.device_test_guard(ConnectionId::next());
    engine
        .test_devices(
            me,
            earful_proto::types::DevicesMonitorParams {
                devices: Some(vec!["slow".into()]),
            },
        )
        .await
        .unwrap();
    wait_until(|| counts.opened.load(Ordering::SeqCst) != 0).await;
    assert_eq!(engine.device_test_owner(), Some(me));
    assert_eq!(
        counts.released.load(Ordering::SeqCst),
        0,
        "the device stays open"
    );
    drop(other);
    assert_eq!(
        engine.device_test_owner(),
        Some(me),
        "another connection's guard leaves it"
    );
    drop(guard);
    assert_eq!(engine.device_test_owner(), None);
    wait_until(|| counts.released.load(Ordering::SeqCst) != 0).await;
    assert_eq!(
        counts.released.load(Ordering::SeqCst),
        1,
        "the device is closed"
    );
}

fn slow_mic() -> (Arc<Counts>, Arc<CountingMic>) {
    let counts = Arc::new(Counts::default());
    let mic = Arc::new(CountingMic {
        counts: Arc::clone(&counts),
        delay: Duration::from_millis(1),
        lose_after: None,
    });
    (counts, mic)
}

fn slow_device() -> earful_proto::types::DevicesMonitorParams {
    earful_proto::types::DevicesMonitorParams {
        devices: Some(vec!["slow".into()]),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failure_ending_the_device_test_never_leaves_the_engine_busy() {
    let (counts, mic) = slow_mic();
    let (engine, _stop) = engine(mic, vec![ScriptedResult::NoSpeech { delay_ms: 0 }]);
    // Ending this test panics (as a device guard that panics would), so the join that closes it fails.
    engine.inner.device_hooks.lock().unwrap().panic_on_drop = true;
    engine
        .test_devices(ConnectionId::next(), slow_device())
        .await
        .unwrap();
    wait_until(|| counts.opened.load(Ordering::SeqCst) == 1).await;
    let id = engine
        .start(&owner(), start_params(None))
        .await
        .expect("the dictation starts although closing the test failed")
        .id;
    assert_eq!(engine.device_test_owner(), None);
    engine.cancel(&id).unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::Cancelled);
    // Not busy: the next dictation starts.
    let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
    engine.cancel(&id).unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::Cancelled);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_test_at_its_limit_is_cleared() {
    let (counts, mic) = slow_mic();
    let (engine, _stop) = engine(mic, vec![]);
    engine.inner.device_hooks.lock().unwrap().limit = Some(Duration::from_millis(200));
    let me = ConnectionId::next();
    engine.test_devices(me, slow_device()).await.unwrap();
    assert_eq!(engine.device_test_owner(), Some(me));
    wait_until(|| engine.device_test_owner().is_none()).await;
    wait_until(|| counts.released.load(Ordering::SeqCst) == 1).await;
}

/// Silence whose release takes `release` (a sound server slow to close the stream): `finish` and a release take
/// that long. Counts opens and releases, and notes when it is opened while still open.
struct SlowRelease {
    release: Duration,
    counts: Arc<Counts>,
    open: Arc<std::sync::atomic::AtomicBool>,
    overlapped: Arc<std::sync::atomic::AtomicBool>,
}

fn slow_release(release: Duration) -> Arc<SlowRelease> {
    Arc::new(SlowRelease {
        release,
        counts: Arc::default(),
        open: Arc::default(),
        overlapped: Arc::default(),
    })
}

impl AudioSource for SlowRelease {
    fn devices(&self) -> Result<Vec<Device>, crate::audio::AudioError> {
        SilenceSource::new().devices()
    }

    fn open(
        &self,
        choice: &DeviceChoice,
        sink: FrameSink,
    ) -> Result<OpenInput, crate::audio::AudioError> {
        struct Slow {
            release: Duration,
            counts: Arc<Counts>,
            open: Arc<std::sync::atomic::AtomicBool>,
            inner: Option<Box<dyn Send>>,
        }
        impl Drop for Slow {
            fn drop(&mut self) {
                drop(self.inner.take());
                std::thread::sleep(self.release);
                self.open.store(false, Ordering::SeqCst);
                self.counts.released.fetch_add(1, Ordering::SeqCst);
            }
        }
        if self.open.swap(true, Ordering::SeqCst) {
            self.overlapped.store(true, Ordering::SeqCst);
        }
        self.counts.opened.fetch_add(1, Ordering::SeqCst);
        let inner = SilenceSource::new().open(choice, sink)?;
        Ok(OpenInput {
            info: inner.info,
            guard: Box::new(Slow {
                release: self.release,
                counts: Arc::clone(&self.counts),
                open: Arc::clone(&self.open),
                inner: Some(inner.guard),
            }),
        })
    }
}

async fn recording(engine: &Engine) -> String {
    let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
    wait_until(|| session_state(engine) == Some(SessionState::Recording)).await;
    id
}

/// Cancels `id` and checks that the session ends with `cancelled` within a second.
async fn cancel_at_once(engine: &Engine, id: &str) {
    let cancelled = Instant::now();
    engine.cancel(id).unwrap();
    wait_until(|| engine.status().sessions.is_empty()).await;
    assert!(cancelled.elapsed() < Duration::from_secs(1));
    assert_eq!(
        engine.status().last_outcome.unwrap().code,
        OutcomeCode::Cancelled
    );
    assert_eq!(engine.last(), None, "a cancel keeps nothing");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancel_ends_the_session_while_recording_stops() {
    let mic = slow_release(Duration::from_secs(3));
    let (engine, _stop) = engine(mic.clone(), vec![]);
    let id = recording(&engine).await;
    engine.finish(&id).unwrap();
    wait_until(|| session_state(&engine) == Some(SessionState::Transcribing)).await;
    cancel_at_once(&engine, &id).await;
    // The device is still released, in the background.
    wait_until(|| mic.counts.released.load(Ordering::SeqCst) == 1).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancel_while_recording_ends_at_once_and_releases_the_mic_after() {
    let mic = slow_release(Duration::from_secs(3));
    let (engine, _stop) = engine(mic.clone(), vec![]);
    let id = recording(&engine).await;
    cancel_at_once(&engine, &id).await;
    assert_eq!(mic.counts.released.load(Ordering::SeqCst), 0);
    wait_until(|| mic.counts.released.load(Ordering::SeqCst) == 1).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_start_right_after_a_cancel_waits_for_the_release() {
    let mic = slow_release(Duration::from_secs(1));
    let (engine, _stop) = engine(mic.clone(), vec![]);
    let id = recording(&engine).await;
    engine.finish(&id).unwrap();
    wait_until(|| session_state(&engine) == Some(SessionState::Transcribing)).await;
    cancel_at_once(&engine, &id).await;
    // Starts at once, and opens the microphone only once the last one is released.
    let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
    assert_eq!(session_state(&engine), Some(SessionState::Starting));
    wait_until(|| session_state(&engine) == Some(SessionState::Recording)).await;
    assert!(!mic.overlapped.load(Ordering::SeqCst), "opened twice");
    assert_eq!(mic.counts.released.load(Ordering::SeqCst), 1);
    cancel_at_once(&engine, &id).await;
    wait_until(|| mic.counts.released.load(Ordering::SeqCst) == 2).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_release_that_takes_too_long_fails_the_next_start_and_device_test() {
    let mic = slow_release(Duration::from_secs(2));
    let (engine, _stop) = engine(mic.clone(), vec![]);
    *engine.inner.release_wait.lock().unwrap() = Some(Duration::from_millis(200));
    let id = recording(&engine).await;
    cancel_at_once(&engine, &id).await;
    engine.start(&owner(), start_params(None)).await.unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::ErrorMic);
    assert_eq!(
        engine.status().last_outcome.unwrap().detail.as_deref(),
        Some("silence (it is still being released)")
    );
    let refused = engine
        .test_devices(
            ConnectionId::next(),
            earful_proto::types::DevicesMonitorParams { devices: None },
        )
        .await
        .unwrap_err();
    let data = refused.error_data().unwrap();
    assert_eq!(data.code, ErrorCode::Busy);
    assert_eq!(
        data.detail.as_deref(),
        Some("the microphone is still being released")
    );
    assert!(!mic.overlapped.load(Ordering::SeqCst), "opened twice");
    // Once it is released, the next dictation records.
    wait_until(|| mic.counts.released.load(Ordering::SeqCst) == 1).await;
    let id = recording(&engine).await;
    engine.cancel(&id).unwrap();
    outcome(&engine).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_first_audio_records_as_usual() {
    let (counts, mic) = counting(Duration::from_millis(1500));
    let results = vec![ScriptedResult::Text {
        text: "late".into(),
        delay_ms: 0,
        until: None,
    }];
    let (engine, _stop) = engine(mic, results);
    let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
    wait_until(|| session_state(&engine) == Some(SessionState::Recording)).await;
    engine.finish(&id).unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::Returned);
    assert!(engine.status().last_outcome.unwrap().notes.is_empty());
    assert_eq!(counts.released.load(Ordering::SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_microphone_that_sends_no_audio_ends_with_error_mic() {
    let (counts, mic) = counting(Duration::from_secs(10));
    let (engine, _stop) = engine(mic, vec![]);
    engine.set_hooks(run::TestHooks {
        first_audio: Some(Duration::from_millis(300)),
        ..Default::default()
    });
    engine.start(&owner(), start_params(None)).await.unwrap();
    assert_eq!(outcome(&engine).await, OutcomeCode::ErrorMic);
    let last = engine.status().last_outcome.unwrap();
    assert_eq!(last.detail.as_deref(), Some("slow (it sent no audio)"));
    assert!(last.notes.is_empty(), "{:?}", last.notes);
    assert_eq!(counts.released.load(Ordering::SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_microphone_faster_than_real_time_ends_with_error_mic_at_once() {
    // ALSA's null device fills a 300 s limit in under a second.
    let mic = Arc::new(
        crate::audio::FileSource::new("null", vec![], 48_000).pace(crate::audio::Pace::Flood),
    );
    let (engine, _stop) = engine(mic, vec![]);
    engine.start(&owner(), start_params(None)).await.unwrap();
    // `outcome` waits up to `HANG`, far below the 300 s limit a real-time pace would take.
    assert_eq!(outcome(&engine).await, OutcomeCode::ErrorMic);
    let last = engine.status().last_outcome.unwrap();
    assert_eq!(
        last.detail.as_deref(),
        Some("null (it isn't a working microphone)")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancel_while_a_start_waits_for_a_release_ends_it_at_once() {
    let mic = slow_release(Duration::from_secs(2));
    let (engine, _stop) = engine(mic.clone(), vec![]);
    let id = recording(&engine).await;
    cancel_at_once(&engine, &id).await;
    let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
    assert_eq!(session_state(&engine), Some(SessionState::Starting));
    cancel_at_once(&engine, &id).await;
    wait_until(|| mic.counts.released.load(Ordering::SeqCst) == 1).await;
    assert_eq!(
        mic.counts.opened.load(Ordering::SeqCst),
        1,
        "never opened again"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_finish_while_a_start_waits_for_a_release_stops_once_it_opens() {
    let mic = slow_release(Duration::from_millis(800));
    let (engine, _stop) = engine(mic.clone(), vec![]);
    let id = recording(&engine).await;
    cancel_at_once(&engine, &id).await;
    let id = engine.start(&owner(), start_params(None)).await.unwrap().id;
    engine.finish(&id).unwrap();
    // As a finish in `starting` does: it opens once the last release is done, then stops with what it heard.
    assert_eq!(outcome(&engine).await, OutcomeCode::NoSpeech);
    assert_eq!(mic.counts.opened.load(Ordering::SeqCst), 2);
    assert!(!mic.overlapped.load(Ordering::SeqCst), "opened twice");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_release_pending_by_the_time_a_device_test_opens_refuses_it() {
    // A dictation started and cancelled between the device test's wait and its open: checked again under the lock.
    let (counts, mic) = slow_mic();
    let (engine, _stop) = engine(mic, vec![]);
    engine.inner.device_hooks.lock().unwrap().pending_after_wait =
        Some(release::Release::new("slow"));
    let refused = engine
        .test_devices(ConnectionId::next(), slow_device())
        .await
        .unwrap_err();
    let data = refused.error_data().unwrap();
    assert_eq!(data.code, ErrorCode::Busy);
    assert_eq!(
        data.detail.as_deref(),
        Some("the microphone is still being released")
    );
    assert_eq!(counts.opened.load(Ordering::SeqCst), 0);
}
