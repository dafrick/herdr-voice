//! The engine with the real models, in this process (isolate-speech-engine task 4.4): the worker's job loop and
//! engine on one side of a socket pair and the service's `Checker` on the other, or the engine on its own. What the
//! service's model tests once asked of its in-process engine and can no longer see from outside the worker: what
//! the job loop gives for the recordings, the models kept loaded, a cancel inside voice detection and inside
//! Whisper, noise stopped by the voice activity model before Whisper runs, and speech across one of its chunks.
//! Runs in `just model-test`, with `EARFUL_MODEL_TEST=1` and the models it fetched to
//! `$XDG_CACHE_HOME/earful-test-models`; skipped otherwise.
#![cfg(not(feature = "test-mode"))]

use std::fs::File;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use earful_engine_ipc::audio::MAX_SAMPLES;
use earful_engine_ipc::fd::send_load;
use earful_engine_ipc::frame::{Kind, write_frame};
use earful_engine_ipc::message::{Begin, IPC_VERSION, Load, Mode, Ready, Role, Sandbox};
use earful_engine_ipc::{Audio, Checker, FromWorker, ToWorker};
use earful_transcribe::transcribe::Stats;
use earful_transcribe::{Cancel, Engine, Outcome, RunError, Transcribe, vad};

mod real;

use real::{
    FIXTURE_WORD, fixture, floats, hiss, key, knocks, models, noise_bursts, samples, typing,
};

const VERSION: &str = "0.0.0-model-test";
/// Whisper's threads: its sums, and so its words, change with the count.
const THREADS: u32 = 2;
/// How long a test waits for a state before it fails as hung: long enough for a cold model load on CI. Not a speed
/// limit.
// timing: the model tests' hang ceiling itself
const MODEL_HANG: Duration = Duration::from_secs(300);

/// Waits until `done` holds, up to `MODEL_HANG`; false if it never did.
fn wait(mut done: impl FnMut() -> bool) -> bool {
    // timing: the deadline is the model tests' hang ceiling
    let deadline = Instant::now() + MODEL_HANG;
    while !done() {
        // timing: the deadline is the model tests' hang ceiling
        if Instant::now() > deadline {
            return false;
        }
        // timing: a poll interval, not a limit
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}

fn load(role: Role, file: &File, threads: u32) -> Load {
    Load {
        role,
        file: key(file),
        device: None,
        threads,
    }
}

/// The engine with the voice activity model and tiny loaded, and its counts.
fn loaded(tiny: &Path, vad: &Path) -> (Transcribe, Arc<Stats>) {
    let mut engine = Transcribe::new(vec![]);
    let stats = engine.stats();
    let file = |p: &Path| File::open(p).unwrap();
    engine
        .load(&load(Role::Vad, &file(vad), 1), file(vad).into())
        .unwrap();
    engine
        .load(
            &load(Role::Whisper, &file(tiny), THREADS),
            file(tiny).into(),
        )
        .unwrap();
    (engine, stats)
}

fn begin(job: u64) -> Begin {
    Begin {
        job,
        mode: Mode::Whole,
        language: Some("en".into()),
        prompt: None,
        vad: true,
    }
}

/// The service's end of a worker that runs in this process: the real job loop with the real engine.
struct Worker {
    socket: UnixStream,
    checker: Checker,
    stats: Arc<Stats>,
    thread: Option<JoinHandle<Result<(), earful_transcribe::Error>>>,
}

impl Worker {
    fn start() -> Worker {
        let (socket, theirs) = UnixStream::pair().unwrap();
        socket.set_read_timeout(Some(MODEL_HANG)).unwrap();
        socket.set_write_timeout(Some(MODEL_HANG)).unwrap();
        let mut engine = Transcribe::new(vec![]);
        let stats = engine.stats();
        let ready = Ready {
            version: VERSION.into(),
            ipc: IPC_VERSION,
            devices: vec![],
            cpu_features: vec![],
            sandbox: Sandbox {
                confined: vec![],
                landlock_abi: None,
            },
        };
        let thread = std::thread::spawn(move || {
            earful_transcribe::serve(OwnedFd::from(theirs), &mut engine, ready)
        });
        let mut w = Worker {
            socket,
            checker: Checker::new(VERSION, false),
            stats,
            thread: Some(thread),
        };
        assert!(matches!(w.reply(), FromWorker::Ready(_)));
        w
    }

    fn reply(&mut self) -> FromWorker {
        self.checker.read(&mut self.socket).unwrap()
    }

    fn send(&mut self, message: ToWorker) {
        match &message {
            ToWorker::Begin(b) => self.checker.sent_begin(b).unwrap(),
            ToWorker::Finish { job } => self.checker.sent_finish(*job).unwrap(),
            _ => {}
        }
        write_frame(&mut self.socket, Kind::Control, &message.to_body()).unwrap();
    }

    fn load(&mut self, role: Role, path: &Path, threads: u32) -> FromWorker {
        let file = File::open(path).unwrap();
        let load = load(role, &file, threads);
        self.checker.sent_load(role, load.file, None).unwrap();
        send_load(&self.socket, &ToWorker::Load(load), file.as_fd()).unwrap();
        self.reply()
    }

    /// One whole job of `audio` with the voice activity model; its replies up to `done` or the end of the job.
    fn job(
        &mut self,
        job: u64,
        mode: Mode,
        language: Option<&str>,
        prompt: Option<&str>,
        audio: &[i16],
    ) -> Vec<FromWorker> {
        self.send(ToWorker::Begin(Begin {
            job,
            mode,
            language: language.map(str::to_owned),
            prompt: prompt.map(str::to_owned),
            vad: true,
        }));
        for (seq, chunk) in audio.chunks(MAX_SAMPLES).enumerate() {
            let seq = seq as u32;
            if self.checker.sent_audio(job, seq, chunk.len()).is_err() {
                break;
            }
            let body = Audio {
                job,
                seq,
                samples: chunk.to_vec(),
            }
            .encode()
            .unwrap();
            write_frame(&mut self.socket, Kind::Audio, &body).unwrap();
        }
        if self.checker.running(job) {
            self.send(ToWorker::Finish { job });
        }
        let mut replies = Vec::new();
        while self.checker.running(job) {
            replies.push(self.reply());
        }
        replies
    }

    fn shutdown(mut self) {
        write_frame(
            &mut self.socket,
            Kind::Control,
            &ToWorker::Shutdown {}.to_body(),
        )
        .unwrap();
        self.thread.take().unwrap().join().unwrap().unwrap();
    }
}

/// One job of [`EXPECTED`]: the recording, the language asked (`None` detects it), the initial prompt, the speech
/// span and Whisper's segments (text, start and end in samples from the job's first sample).
type Expected = (
    &'static str,
    Option<&'static str>,
    Option<&'static str>,
    (u64, u64),
    &'static [(&'static str, u64, u64)],
);

/// What the worker gave on each recording with tiny on 2 threads when it was checked against the service's
/// in-process engine, segment for segment, on commit 82ea1fd (isolate-speech-engine task 3.1b). Whisper's sums
/// are the same at a given thread count, so a change here is a change of the engine or of its options. The prompt
/// is the service's for the vocabulary `["LibriVox", "Erlkönig"]`.
const EXPECTED: &[Expected] = &[
    (
        "speech.wav",
        Some("en"),
        None,
        (11136, 80000),
        &[
            ("This is a LibreVox recording.", 11136, 59136),
            ("All LibreVox.", 59136, 75136),
        ],
    ),
    (
        "en-raven.wav",
        Some("en"),
        None,
        (0, 241600),
        &[
            (
                "Once upon a midnight dreary, while I pondered weak and weary, over many acquaintance curious",
                0,
                125440,
            ),
            (
                "volume of forgotten lore. While I nodded nearly napping, suddenly they came a tapping,",
                125440,
                236800,
            ),
        ],
    ),
    (
        "de-erlkoenig.wav",
        Some("de"),
        None,
        (0, 152801),
        &[
            ("Wer reitet, spielt doch nach und wind.", 0, 38400),
            ("Ist es der Vater mit seinem Kind?", 38400, 73600),
            (
                "Da hat den Knaben wohl in dem Arm, erfasst in sicher, erhält in Warm.",
                73600,
                147200,
            ),
        ],
    ),
    // The language detected, and the vocabulary as the initial prompt.
    (
        "speech.wav",
        None,
        Some("LibriVox, Erlkönig."),
        (11136, 80000),
        &[("This is a LibriVox recording. All LibriVox.", 11136, 80000)],
    ),
    (
        "de-erlkoenig.wav",
        None,
        Some("LibriVox, Erlkönig."),
        (0, 152801),
        &[
            ("Wer reitet, spielt doch nach und wind.", 0, 38400),
            ("Ist es der Vater mit seinem Kind?", 38400, 73600),
            (
                "Da hat den Knaben wohl in dem Arm erfasst, in sichern, erhält in Warm.",
                73600,
                147200,
            ),
        ],
    ),
];

#[test]
fn a_whole_job_gives_the_segments_the_in_process_engine_gave() {
    let Some((tiny, vad)) = models() else {
        return;
    };
    let mut w = Worker::start();
    assert!(matches!(w.load(Role::Vad, &vad, 1), FromWorker::Loaded(_)));
    let FromWorker::Loaded(loaded) = w.load(Role::Whisper, &tiny, THREADS) else {
        panic!("Whisper did not load");
    };
    assert!(loaded.multilingual, "tiny knows many languages");
    let mut wrong = Vec::new();
    for (job, &(name, language, prompt, span, pieces)) in (1..).zip(EXPECTED) {
        let replies = w.job(job, Mode::Whole, language, prompt, &fixture(name));
        let [FromWorker::Segment(segment), FromWorker::Done { .. }] = replies.as_slice() else {
            panic!("{name}: {replies:?}");
        };
        let got: Vec<(&str, u64, u64)> = segment
            .pieces
            .iter()
            .map(|p| (p.text.as_str(), p.start, p.end))
            .collect();
        eprintln!(
            "{name}, {language:?}: {}..{} {got:?}",
            segment.span.start, segment.span.end
        );
        if (segment.span.start, segment.span.end) != span || got != pieces {
            wrong.push(format!(
                "{name}, {language:?}: span {}..{}, {got:?}",
                segment.span.start, segment.span.end
            ));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
    // A job mode the worker does not know is refused, and the engine never runs it.
    let runs = Stats::get(&w.stats.inferences);
    let replies = w.job(9, Mode::Unknown, Some("en"), None, &fixture("speech.wav"));
    assert!(
        matches!(replies.as_slice(), [FromWorker::Failed { message, .. }] if message.contains("mode")),
        "{replies:?}"
    );
    assert_eq!(Stats::get(&w.stats.inferences), runs);
    // Both models stayed loaded: one load each for every job.
    assert_eq!(Stats::get(&w.stats.loads), 1);
    assert_eq!(Stats::get(&w.stats.vad_loads), 1);
    w.shutdown();
}

#[test]
fn a_load_with_the_key_that_is_loaded_costs_nothing() {
    let Some((tiny, vad)) = models() else {
        return;
    };
    let mut engine = Transcribe::new(vec![]);
    let stats = engine.stats();
    let file = |p: &Path| File::open(p).unwrap();
    let tiny_file = file(&tiny);
    for _ in 0..2 {
        engine
            .load(&load(Role::Whisper, &tiny_file, 1), file(&tiny).into())
            .unwrap();
        engine
            .load(&load(Role::Vad, &file(&vad), 1), file(&vad).into())
            .unwrap();
    }
    assert_eq!(
        (Stats::get(&stats.loads), Stats::get(&stats.vad_loads)),
        (1, 1)
    );
    // The voice activity model runs on one thread on the CPU whatever the load says: no new key.
    let vad_file = file(&vad);
    let mut vad_load = load(Role::Vad, &vad_file, 4);
    vad_load.device = Some(0);
    engine.load(&vad_load, file(&vad).into()).unwrap();
    assert_eq!(Stats::get(&stats.vad_loads), 1);
    // Another thread count, or another device, is another key for Whisper: the model loads again.
    engine
        .load(&load(Role::Whisper, &tiny_file, 2), file(&tiny).into())
        .unwrap();
    let mut on_gpu = load(Role::Whisper, &tiny_file, 2);
    on_gpu.device = Some(0);
    let loaded = engine.load(&on_gpu, file(&tiny).into()).unwrap();
    // This engine lists no device: the model lands on the CPU, as after a failed GPU load.
    assert_eq!(loaded.backend, earful_engine_ipc::message::Backend::Cpu);
    assert_eq!(Stats::get(&stats.loads), 3);
}

#[test]
fn a_cancel_stops_whisper_between_encoder_steps() {
    let Some((tiny, vad)) = models() else {
        return;
    };
    let (engine, stats) = loaded(&tiny, &vad);
    // Five minutes of speech take many seconds: cancel once Whisper runs (after the voice activity model).
    let speech = fixture("speech.wav");
    let audio: Vec<i16> = speech.iter().cycle().take(16_000 * 300).copied().collect();
    let cancel = Arc::new(Cancel::new());
    let running = std::thread::spawn({
        let cancel = Arc::clone(&cancel);
        move || {
            let mut engine = engine;
            let result = engine.run(&begin(1), &audio, &cancel);
            (result, engine)
        }
    });
    assert!(
        wait(|| Stats::get(&stats.inferences) > 0),
        "Whisper never started"
    );
    // timing: lets the encoder start its first step, not a limit
    std::thread::sleep(Duration::from_millis(300));
    // timing: logged only, as before the service dropped its engine
    let cancelled = Instant::now();
    cancel.cancel();
    let (result, mut engine) = running.join().unwrap();
    assert_eq!(result, Err(RunError::Cancelled));
    // timing: logged only
    let took = cancelled.elapsed();
    eprintln!("inference stopped {took:?} after the cancel");
    // The engine's abort callback stopped it, between steps: without it the run would go on for every 30 s window.
    assert_eq!(Stats::get(&stats.aborts), 1);
    // The engine still works afterwards, with the model still loaded.
    let Ok(Outcome::Speech { pieces, .. }) = engine.run(&begin(2), &speech, &Cancel::new()) else {
        panic!("no speech after the cancel");
    };
    let text: String = pieces.iter().map(|p| p.text.to_lowercase()).collect();
    assert!(text.contains(FIXTURE_WORD), "{text}");
    assert_eq!(Stats::get(&stats.loads), 1);
    // A job cancelled before it starts never reaches Whisper.
    let cancelled = Cancel::new();
    cancelled.cancel();
    assert_eq!(
        engine.run(&begin(3), &speech, &cancelled),
        Err(RunError::Cancelled)
    );
    assert_eq!(Stats::get(&stats.inferences), 2);
}

#[test]
fn a_cancel_stops_voice_detection() {
    let Some((tiny, vad)) = models() else {
        return;
    };
    let (engine, stats) = loaded(&tiny, &vad);
    // Five minutes of noise bursts: the voice activity model reads them in eleven chunks.
    let audio = samples(&noise_bursts(16_000 * 300));
    let cancel = Arc::new(Cancel::new());
    // timing: the bound below is the in-process engine's, unchanged
    let started = Instant::now();
    let running = std::thread::spawn({
        let cancel = Arc::clone(&cancel);
        move || {
            let mut engine = engine;
            engine.run(&begin(1), &audio, &cancel)
        }
    });
    // timing: lets voice detection start, not a limit
    std::thread::sleep(Duration::from_millis(100));
    cancel.cancel();
    assert_eq!(running.join().unwrap(), Err(RunError::Cancelled));
    // timing: the in-process engine's bound on the same cancel, kept
    let took = started.elapsed();
    eprintln!("voice detection cancelled after {took:?}");
    // timing: the in-process engine's bound on the same cancel, kept
    assert!(took < Duration::from_secs(2), "cancel took {took:?}");
    assert_eq!(Stats::get(&stats.inferences), 0, "Whisper never ran");
}

/// The recorded noises of the service's model tests (`fixtures/SOURCES.md`).
const NOISES: &[&str] = &[
    "noise-keyboard.wav",
    "noise-cough.wav",
    "noise-lip-smack.wav",
    "noise-room-fan.wav",
];

#[test]
fn noise_is_no_speech_before_whisper_runs() {
    let Some((tiny, vad_model)) = models() else {
        return;
    };
    let (mut engine, stats) = loaded(&tiny, &vad_model);
    let mut detector = vad::Detector::load(vad_model.to_str().unwrap(), 1).unwrap();
    let mut cases: Vec<(String, Vec<i16>)> = vec![
        ("noise bursts".into(), samples(&noise_bursts(16_000 * 4))),
        ("typing".into(), samples(&typing(16_000 * 5))),
        ("knocks".into(), samples(&knocks(16_000 * 3))),
    ];
    cases.extend(NOISES.iter().map(|n| ((*n).to_owned(), fixture(n))));
    let mut heard = Vec::new();
    for (job, (name, audio)) in (1..).zip(&cases) {
        let peak = detector
            .probabilities(&floats(audio), || false)
            .unwrap()
            .into_iter()
            .fold(0.0, f32::max);
        let outcome = engine.run(&begin(job), audio, &Cancel::new());
        eprintln!("{name}: peak speech probability {peak:.2}: {outcome:?}");
        if outcome != Ok(Outcome::NoSpeech) {
            heard.push(format!("{name}: {outcome:?}"));
        }
    }
    assert!(heard.is_empty(), "{heard:?}");
    // The voice activity model decided; Whisper never ran.
    assert_eq!(Stats::get(&stats.inferences), 0);
}

/// Where the voice activity model's second chunk starts: 937 frames of 512 samples (about 30 s).
const CHUNK_BOUNDARY: usize = 937 * 512;

#[test]
fn speech_across_a_voice_activity_chunk_boundary_is_whole() {
    let Some((tiny, vad_model)) = models() else {
        return;
    };
    let speech = floats(&fixture("speech.wav"));
    let mut detector = vad::Detector::load(vad_model.to_str().unwrap(), 1).unwrap();
    let alone = detector.speech_span(&speech, || false).unwrap().unwrap();
    // The fixture placed so the boundary falls 1 s into its first sentence, in a 40 s recording of quiet hiss.
    let offset = CHUNK_BOUNDARY - (alone.start + vad::PAD_BEFORE) - 16_000;
    let mut audio = hiss(0.001, 16_000 * 40);
    for (x, s) in audio[offset..].iter_mut().zip(&speech) {
        *x += s;
    }
    let span = detector.speech_span(&audio, || false).unwrap().unwrap();
    eprintln!("alone {alone:?}, at {offset}: {span:?}");
    // The same span as on its own, give or take two frames.
    let near = |a: usize, b: usize| a.abs_diff(b) <= 2 * vad::VAD_FRAME;
    assert!(near(span.start, offset + alone.start), "{span:?}");
    assert!(
        span.end >= offset + speech.len() - 2 * vad::VAD_FRAME,
        "{span:?}"
    );
    // The first 192 ms of the fixture's first word, just long enough to count, split three and three frames by
    // the boundary. The engine restarts the model at each chunk, and a cold model needs two frames to hear speech:
    // without the overlap, the halves are three frames and one, too short, and the word is lost.
    let word_at = alone.start + vad::PAD_BEFORE;
    let word = &speech[word_at..word_at + 6 * vad::VAD_FRAME];
    assert!(
        detector.speech_span(word, || false).unwrap().is_some(),
        "the word alone is speech"
    );
    let mut quiet = hiss(0.001, 16_000 * 40);
    let at = CHUNK_BOUNDARY - 3 * vad::VAD_FRAME;
    for (x, s) in quiet[at..].iter_mut().zip(word) {
        *x += s;
    }
    let span = detector.speech_span(&quiet, || false).unwrap();
    assert!(
        span.as_ref().is_some_and(|s| s.contains(&CHUNK_BOUNDARY)),
        "{span:?}"
    );
    // And Whisper, given the long recording, hears the sentence.
    let (mut engine, _) = loaded(&tiny, &vad_model);
    let Ok(Outcome::Speech { pieces, .. }) =
        engine.run(&begin(1), &samples(&audio), &Cancel::new())
    else {
        panic!("no speech in the long recording");
    };
    let text: String = pieces.iter().map(|p| p.text.to_lowercase()).collect();
    assert!(text.contains(FIXTURE_WORD), "{text}");
}
