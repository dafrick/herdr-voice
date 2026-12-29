//! The engine in the worker (isolate-speech-engine task 3.1b) against today's in-process transcriber, with the real
//! models: the worker's job loop and engine on one side of a socket pair, the service's `Checker` on the other.

use std::fs::File;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use earful::transcribe::{Language, TestOptions, Transcriber, Transcript, WhisperTranscriber};
use earful_engine_ipc::audio::MAX_SAMPLES;
use earful_engine_ipc::fd::send_load;
use earful_engine_ipc::frame::{Kind, write_frame};
use earful_engine_ipc::message::{Begin, FileKey, IPC_VERSION, Load, Mode, Ready, Role, Sandbox};
use earful_engine_ipc::{Audio, Checker, FromWorker, ToWorker};
use earful_transcribe::transcribe::Stats;
use earful_transcribe::{Cancel, Engine, Outcome, RunError, Transcribe};

use crate::common::{MODEL_HANG, fixture, models, request, wait};
use crate::engine::FIXTURE_WORD;

const VERSION: &str = "0.0.0-model-test";
/// Whisper's threads on both sides: its sums, and so its words, change with the count.
const THREADS: u32 = 2;

fn key(file: &File) -> FileKey {
    let m = file.metadata().unwrap();
    FileKey {
        dev: m.dev(),
        ino: m.ino(),
        size: m.size(),
        ctime: m.ctime(),
        ctime_nsec: m.ctime_nsec(),
        mtime: m.mtime(),
        mtime_nsec: m.mtime_nsec(),
    }
}

fn load(role: Role, file: &File, threads: u32) -> Load {
    Load {
        role,
        file: key(file),
        device: None,
        threads,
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

    /// One whole job of `audio` with the voice activity model, in `language`; its replies up to `done` or the end
    /// of the job.
    fn job(&mut self, job: u64, mode: Mode, language: &str, audio: &[i16]) -> Vec<FromWorker> {
        self.job_with(job, mode, Some(language), None, audio)
    }

    fn job_with(
        &mut self,
        job: u64,
        mode: Mode,
        language: Option<&str>,
        prompt: Option<String>,
        audio: &[i16],
    ) -> Vec<FromWorker> {
        self.send(ToWorker::Begin(Begin {
            job,
            mode,
            language: language.map(str::to_owned),
            prompt,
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

fn samples(audio: &[f32]) -> Vec<i16> {
    audio
        .iter()
        .map(|&s| (s * f32::from(i16::MAX)).round() as i16)
        .collect()
}

#[test]
fn a_whole_job_gives_the_same_segments_as_todays_transcriber() {
    let Some((tiny, vad)) = models() else {
        return;
    };
    let today = WhisperTranscriber::for_tests(TestOptions {
        vad_model: Some(vad.clone()),
        threads: Some(THREADS as i32),
        ..TestOptions::default()
    })
    .unwrap();
    let mut w = Worker::start();
    assert!(matches!(w.load(Role::Vad, &vad, 1), FromWorker::Loaded(_)));
    let FromWorker::Loaded(loaded) = w.load(Role::Whisper, &tiny, THREADS) else {
        panic!("Whisper did not load");
    };
    assert!(loaded.multilingual, "tiny knows many languages");
    // The service's span finder, to compare the worker's span with.
    let mut detector = earful::transcribe::vad::Detector::load(&vad).unwrap();
    let vocabulary = vec!["LibriVox".to_owned(), "Erlkönig".to_owned()];
    for (job, (fixture_name, language, vocabulary)) in [
        ("speech.wav", Some("en"), vec![]),
        ("en-raven.wav", Some("en"), vec![]),
        ("de-erlkoenig.wav", Some("de"), vec![]),
        // The language detected, and the vocabulary as the initial prompt.
        ("speech.wav", None, vocabulary.clone()),
        ("de-erlkoenig.wav", None, vocabulary),
    ]
    .into_iter()
    .enumerate()
    {
        // The same samples on both sides: the wire carries 16-bit samples.
        let audio = samples(&fixture(fixture_name));
        let floats: Vec<f32> = audio
            .iter()
            .map(|&s| f32::from(s) / f32::from(i16::MAX))
            .collect();
        let mut r = request(&tiny, floats.clone());
        r.language = language.map_or(Language::Auto, |l| Language::Code(l.into()));
        r.vocabulary = vocabulary.clone();
        let Transcript::Text(_) = today.transcribe(r).unwrap() else {
            panic!("{fixture_name}: no speech today");
        };
        let expected: Vec<(String, u64, u64)> = today
            .last_segments()
            .into_iter()
            .map(|d| (d.segment.text, d.segment.start as u64, d.segment.end as u64))
            .collect();
        let prompt = earful::transcribe::initial_prompt(&vocabulary);
        let replies = w.job_with(job as u64 + 1, Mode::Whole, language, prompt, &audio);
        let [FromWorker::Segment(segment), FromWorker::Done { .. }] = replies.as_slice() else {
            panic!("{fixture_name}: {replies:?}");
        };
        let span = detector
            .speech_span(&floats, || false)
            .unwrap()
            .expect("speech");
        assert_eq!(
            (segment.span.start, segment.span.end),
            (span.start as u64, span.end as u64),
            "{fixture_name}: the speech span"
        );
        // Today's times are from the start of the speech span; the worker's from the job's first sample, clamped
        // to its audio.
        let len = audio.len() as u64;
        let span = segment.span.start;
        let expected: Vec<(String, u64, u64)> = expected
            .into_iter()
            .map(|(t, s, e)| (t, (span + s).min(len), (span + e).min(len)))
            .collect();
        let got: Vec<(String, u64, u64)> = segment
            .pieces
            .iter()
            .map(|p| (p.text.clone(), p.start, p.end))
            .collect();
        assert_eq!(got, expected, "{fixture_name}, {language:?}");
        eprintln!("{fixture_name}, {language:?}: {got:?}");
    }
    assert!(
        w.job(9, Mode::Whole, "en", &samples(&fixture("speech.wav")))
            .iter()
            .any(|r| matches!(r, FromWorker::Segment(s) if s.pieces.iter().any(|p| p.text.to_lowercase().contains(FIXTURE_WORD))))
    );
    // A job mode the worker does not know is refused, and the engine never runs it.
    let runs = Stats::get(&w.stats.inferences);
    let replies = w.job(10, Mode::Unknown, "en", &samples(&fixture("speech.wav")));
    assert!(
        matches!(replies.as_slice(), [FromWorker::Failed { message, .. }] if message.contains("mode")),
        "{replies:?}"
    );
    assert_eq!(Stats::get(&w.stats.inferences), runs);
    // Both models stayed loaded.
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
    let mut engine = Transcribe::new(vec![]);
    let stats = engine.stats();
    let file = |p: &Path| File::open(p).unwrap();
    engine
        .load(&load(Role::Vad, &file(&vad), 1), file(&vad).into())
        .unwrap();
    engine
        .load(
            &load(Role::Whisper, &file(&tiny), THREADS),
            file(&tiny).into(),
        )
        .unwrap();
    // Five minutes of speech take many seconds: cancel once Whisper runs (after the voice activity model).
    let speech = samples(&fixture("speech.wav"));
    let audio: Vec<i16> = speech.iter().cycle().take(16_000 * 300).copied().collect();
    let begin = Begin {
        job: 1,
        mode: Mode::Whole,
        language: Some("en".into()),
        prompt: None,
        vad: true,
    };
    let cancel = Arc::new(Cancel::new());
    let running = std::thread::spawn({
        let cancel = Arc::clone(&cancel);
        let begin = begin.clone();
        move || {
            let result = engine.run(&begin, &audio, &cancel);
            (result, engine)
        }
    });
    assert!(
        wait(|| Stats::get(&stats.inferences) > 0),
        "Whisper never started"
    );
    // timing: lets the encoder start its first step, not a limit
    std::thread::sleep(Duration::from_millis(300));
    cancel.cancel();
    let (result, mut engine) = running.join().unwrap();
    assert_eq!(result, Err(RunError::Cancelled));
    // The engine's abort callback stopped it, between steps: without it the run would go on for every 30 s window.
    assert_eq!(Stats::get(&stats.aborts), 1);
    // The engine still works afterwards, with the model still loaded.
    let Ok(Outcome::Speech { pieces, .. }) = engine.run(&begin, &speech, &Cancel::new()) else {
        panic!("no speech after the cancel");
    };
    let text: String = pieces.iter().map(|p| p.text.to_lowercase()).collect();
    assert!(text.contains(FIXTURE_WORD), "{text}");
    assert_eq!(Stats::get(&stats.loads), 1);
    // A job cancelled before it starts never reaches Whisper.
    let cancelled = Cancel::new();
    cancelled.cancel();
    assert_eq!(
        engine.run(&begin, &speech, &cancelled),
        Err(RunError::Cancelled)
    );
    assert_eq!(Stats::get(&stats.inferences), 2);
}

#[test]
fn the_worker_and_the_service_skip_silence_with_the_same_thresholds() {
    // Each has its copy until the service drops its engine (task 4.4).
    use earful::transcribe::silence;
    use earful_transcribe::whisper;
    assert_eq!(whisper::NO_SPEECH_THRESHOLD, silence::NO_SPEECH_THRESHOLD);
    assert_eq!(whisper::LOGPROB_THRESHOLD, silence::LOGPROB_THRESHOLD);
}
