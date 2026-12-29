use super::*;
use std::collections::VecDeque;
use std::fs::File;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::sync::mpsc;
use std::thread::JoinHandle;
use std::time::Duration;

use earful_engine_ipc::audio::CONTROL_CHARGE;
use earful_engine_ipc::fd::send_load;
use earful_engine_ipc::frame::{FrameError, Kind, Reader, read_frame, write_frame};
use earful_engine_ipc::message::*;
use earful_engine_ipc::{Audio, Checker, FromWorker, ToWorker};

use crate::{Cancel, Engine, Outcome, RunError};

const VERSION: &str = "9.9.9";

/// The longest a test waits for the worker: a worker that stopped reading makes the service's writes fail past it
/// instead of hanging the test.
// timing: the hang ceiling itself, not a limit on what a test waits for.
const HANG: Duration = Duration::from_secs(60);

/// What the fake engine does on each run, in order.
enum Step {
    Return(Result<Outcome, RunError>),
    /// Tells the test it started, then runs until the job is cancelled.
    UntilCancelled(mpsc::Sender<()>),
}

#[derive(Default)]
struct Fake {
    steps: VecDeque<Step>,
    /// The audio of each run, and the inode of each loaded file.
    runs: Vec<Vec<i16>>,
    loads: Vec<u64>,
    fail_loads: bool,
    /// Keeps no audio of its runs, for tests that send a lot.
    forget_audio: bool,
    /// The first load tells the test it started, then waits for the gate.
    load_gate: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
}

impl Engine for Fake {
    fn load(&mut self, load: &Load, file: OwnedFd) -> Result<Loaded, String> {
        self.loads.push(File::from(file).metadata().unwrap().ino());
        if let Some((started, gate)) = self.load_gate.take() {
            started.send(()).unwrap();
            gate.recv().unwrap();
        }
        if self.fail_loads {
            return Err("no such model".into());
        }
        Ok(Loaded {
            role: load.role,
            file: load.file,
            backend: Backend::Cpu,
            multilingual: load.role == Role::Whisper,
        })
    }

    fn run(&mut self, _job: &Begin, audio: &[i16], cancel: &Cancel) -> Result<Outcome, RunError> {
        self.runs.push(if self.forget_audio {
            Vec::new()
        } else {
            audio.to_vec()
        });
        match self.steps.pop_front() {
            Some(Step::Return(r)) => r,
            Some(Step::UntilCancelled(started)) => {
                started.send(()).unwrap();
                cancel.wait();
                Err(RunError::Cancelled)
            }
            None => Ok(Outcome::NoSpeech),
        }
    }
}

fn ready() -> Ready {
    Ready {
        version: VERSION.into(),
        ipc: IPC_VERSION,
        devices: vec![],
        cpu_features: vec![],
        sandbox: Sandbox {
            confined: vec![],
            landlock_abi: None,
        },
    }
}

fn speech(text: &str, start: u64, end: u64) -> Step {
    Step::Return(Ok(Outcome::Speech {
        span: Span { start, end },
        pieces: vec![Piece {
            text: text.into(),
            start,
            end,
        }],
    }))
}

/// The service's end: what it sends goes through the checker, as the service's will.
struct Service {
    socket: UnixStream,
    checker: Checker,
    worker: Option<JoinHandle<(Result<(), Error>, Fake)>>,
}

impl Service {
    fn start(fake: Fake) -> Service {
        Service::start_with(fake, Limits::default())
    }

    fn start_with(fake: Fake, limits: Limits) -> Service {
        let (socket, theirs) = UnixStream::pair().unwrap();
        socket.set_write_timeout(Some(HANG)).unwrap();
        socket.set_read_timeout(Some(HANG)).unwrap();
        let worker = std::thread::spawn(move || {
            let mut fake = fake;
            let result = serve_with(OwnedFd::from(theirs), &mut fake, ready(), limits);
            (result, fake)
        });
        let mut s = Service {
            socket,
            checker: Checker::new(VERSION, false),
            worker: Some(worker),
        };
        assert!(matches!(s.reply(), FromWorker::Ready(r) if r == ready()));
        s
    }

    fn reply(&mut self) -> FromWorker {
        self.checker.read(&mut self.socket).unwrap()
    }

    fn send(&mut self, message: ToWorker) {
        match &message {
            ToWorker::Begin(b) => self.checker.sent_begin(b).unwrap(),
            ToWorker::Cut(c) => self.checker.sent_cut(c).unwrap(),
            ToWorker::Finish { job } => self.checker.sent_finish(*job).unwrap(),
            ToWorker::Cancel { job } => self.checker.sent_cancel(*job).unwrap(),
            _ => {}
        }
        write_frame(&mut self.socket, Kind::Control, &message.to_body()).unwrap();
    }

    fn begin(&mut self, job: u64) {
        self.begin_mode(job, Mode::Whole);
    }

    fn begin_mode(&mut self, job: u64, mode: Mode) {
        self.send(ToWorker::Begin(Begin {
            job,
            mode,
            language: None,
            prompt: None,
            vad: true,
        }));
    }

    fn audio(&mut self, job: u64, seq: u32, samples: Vec<i16>) {
        self.checker.sent_audio(job, seq, samples.len()).unwrap();
        let body = Audio { job, seq, samples }.encode().unwrap();
        write_frame(&mut self.socket, Kind::Audio, &body).unwrap();
    }

    fn load(&mut self, role: Role, file: &File) {
        let key = key(file.metadata().unwrap().ino());
        self.checker.sent_load(role, key, None).unwrap();
        let load = ToWorker::Load(Load {
            role,
            file: key,
            device: None,
            threads: 2,
        });
        send_load(&self.socket, &load, file.as_fd()).unwrap();
    }

    /// Sends `shutdown` and returns how the worker ended and what its engine saw.
    fn shutdown(mut self) -> (Result<(), Error>, Fake) {
        self.send(ToWorker::Shutdown {});
        self.end()
    }

    /// Writes a frame as it is, past the checker: the service breaking the protocol.
    fn raw(&mut self, kind: Kind, body: &[u8]) {
        write_frame(&mut self.socket, kind, body).unwrap();
    }

    /// Reads what the worker still sends until it closes the channel; a worker that kept going fails the read at
    /// [`HANG`] instead.
    fn closes(&mut self) {
        loop {
            match read_frame(&mut self.socket, Reader::Service) {
                Ok(_) => {}
                Err(FrameError::Closed) => return,
                Err(e) => panic!("the worker did not stop: {e}"),
            }
        }
    }

    fn end(mut self) -> (Result<(), Error>, Fake) {
        self.worker.take().unwrap().join().unwrap()
    }
}

fn key(ino: u64) -> FileKey {
    FileKey {
        dev: 1,
        ino,
        size: 2,
        ctime: 3,
        ctime_nsec: 4,
        mtime: 5,
        mtime_nsec: 6,
    }
}

fn model_file() -> File {
    File::open(std::env::current_exe().unwrap()).unwrap()
}

#[test]
fn ready_comes_first_and_shutdown_ends_the_worker() {
    let (result, fake) = Service::start(Fake::default()).shutdown();
    result.unwrap();
    assert!(fake.runs.is_empty());
}

#[test]
fn a_closed_channel_ends_the_worker() {
    let s = Service::start(Fake::default());
    s.socket.shutdown(std::net::Shutdown::Both).unwrap();
    s.end().0.unwrap();
}

#[test]
fn a_load_gets_the_very_file_the_service_sent() {
    let mut s = Service::start(Fake::default());
    let file = model_file();
    s.load(Role::Whisper, &file);
    let FromWorker::Loaded(loaded) = s.reply() else {
        panic!("not loaded")
    };
    assert_eq!(loaded.file.ino, file.metadata().unwrap().ino());
    let (_, fake) = s.shutdown();
    assert_eq!(fake.loads, [file.metadata().unwrap().ino()]);
}

#[test]
fn a_failed_load_says_why() {
    let mut s = Service::start(Fake {
        fail_loads: true,
        ..Fake::default()
    });
    s.load(Role::Vad, &model_file());
    assert!(matches!(
        s.reply(),
        FromWorker::LoadFailed { role: Role::Vad, message, .. } if message == "no such model"
    ));
    s.shutdown().0.unwrap();
}

#[test]
fn a_whole_job_is_one_segment_of_all_its_audio_then_done() {
    let mut s = Service::start(Fake {
        steps: [speech("hello world", 2, 5)].into(),
        ..Fake::default()
    });
    s.begin(1);
    s.audio(1, 0, vec![1, 2, 3]);
    s.audio(1, 1, vec![4, 5, 6, 7]);
    s.send(ToWorker::Finish { job: 1 });
    let FromWorker::Segment(segment) = s.reply() else {
        panic!("not a segment")
    };
    assert_eq!((segment.job, segment.seq), (1, 1));
    assert_eq!(segment.span, Span { start: 2, end: 5 });
    assert_eq!(segment.pieces[0].text, "hello world");
    assert_eq!(s.reply(), FromWorker::Done { job: 1 });
    let (_, fake) = s.shutdown();
    assert_eq!(fake.runs, [vec![1, 2, 3, 4, 5, 6, 7]]);
}

#[test]
fn each_cut_is_answered_in_order_with_the_jobs_times() {
    let mut s = Service::start(Fake {
        steps: [
            speech("one", 0, 2),
            Step::Return(Ok(Outcome::NoSpeech)),
            speech("three", 1, 3),
        ]
        .into(),
        ..Fake::default()
    });
    s.begin(1);
    s.audio(1, 0, vec![1, 1]);
    s.audio(1, 1, vec![2, 2]);
    s.audio(1, 2, vec![3, 3, 3]);
    // A cut at an earlier frame leaves the later ones open.
    s.send(ToWorker::Cut(Cut {
        job: 1,
        seq: 0,
        prompt: None,
    }));
    s.send(ToWorker::Cut(Cut {
        job: 1,
        seq: 1,
        prompt: None,
    }));
    s.send(ToWorker::Finish { job: 1 });
    let FromWorker::Segment(first) = s.reply() else {
        panic!("not a segment")
    };
    assert_eq!((first.seq, first.span), (0, Span { start: 0, end: 2 }));
    assert_eq!(s.reply(), FromWorker::NoSpeech { job: 1, seq: 1 });
    let FromWorker::Segment(last) = s.reply() else {
        panic!("not a segment")
    };
    // The last segment starts at sample 4 of the job.
    assert_eq!((last.seq, last.span), (2, Span { start: 5, end: 7 }));
    assert_eq!((last.pieces[0].start, last.pieces[0].end), (5, 7));
    assert_eq!(s.reply(), FromWorker::Done { job: 1 });
    let (_, fake) = s.shutdown();
    assert_eq!(fake.runs, [vec![1, 1], vec![2, 2], vec![3, 3, 3]]);
}

#[test]
fn times_outside_the_segment_are_clamped_to_it() {
    let mut s = Service::start(Fake {
        steps: [speech("over", 1, 99)].into(),
        ..Fake::default()
    });
    s.begin(1);
    s.audio(1, 0, vec![0; 4]);
    s.send(ToWorker::Finish { job: 1 });
    let FromWorker::Segment(segment) = s.reply() else {
        panic!("not a segment")
    };
    assert_eq!(segment.span, Span { start: 1, end: 4 });
    assert_eq!((segment.pieces[0].start, segment.pieces[0].end), (1, 4));
    assert_eq!(s.reply(), FromWorker::Done { job: 1 });
    s.shutdown().0.unwrap();
}

#[test]
fn a_finish_without_audio_is_done_at_once() {
    let mut s = Service::start(Fake::default());
    s.begin(1);
    s.send(ToWorker::Finish { job: 1 });
    assert_eq!(s.reply(), FromWorker::Done { job: 1 });
    assert!(s.shutdown().1.runs.is_empty());
}

#[test]
fn a_failed_segment_ends_its_job_and_the_next_job_runs() {
    let mut s = Service::start(Fake {
        steps: [
            Step::Return(Err(RunError::Failed(
                "model\u{1b}[31m crashed\u{202e}".into(),
            ))),
            speech("next", 0, 1),
        ]
        .into(),
        ..Fake::default()
    });
    s.begin(1);
    s.audio(1, 0, vec![0; 2]);
    s.send(ToWorker::Cut(Cut {
        job: 1,
        seq: 0,
        prompt: None,
    }));
    // The message is cleaned of control and reordering characters, as the service shows it.
    assert_eq!(
        s.reply(),
        FromWorker::Failed {
            job: 1,
            message: "model [31m crashed ".into()
        }
    );
    // What the service still sends for the ended job is dropped.
    write_frame(
        &mut s.socket,
        Kind::Audio,
        &Audio {
            job: 1,
            seq: 1,
            samples: vec![0],
        }
        .encode()
        .unwrap(),
    )
    .unwrap();
    write_frame(
        &mut s.socket,
        Kind::Control,
        &ToWorker::Finish { job: 1 }.to_body(),
    )
    .unwrap();
    s.begin(2);
    s.audio(2, 0, vec![0; 2]);
    s.send(ToWorker::Finish { job: 2 });
    assert!(matches!(s.reply(), FromWorker::Segment(seg) if seg.job == 2));
    assert_eq!(s.reply(), FromWorker::Done { job: 2 });
    assert_eq!(s.shutdown().1.runs.len(), 2);
}

#[test]
fn a_mode_it_does_not_know_is_refused() {
    let mut s = Service::start(Fake::default());
    s.begin_mode(1, Mode::Unknown);
    assert!(
        matches!(s.reply(), FromWorker::Failed { job: 1, message } if message.contains("mode"))
    );
    write_frame(
        &mut s.socket,
        Kind::Audio,
        &Audio {
            job: 1,
            seq: 0,
            samples: vec![0],
        }
        .encode()
        .unwrap(),
    )
    .unwrap();
    assert!(s.shutdown().1.runs.is_empty());
}

#[test]
fn a_cancel_stops_a_running_job_from_the_reader_thread() {
    let (started, running) = mpsc::channel();
    let mut s = Service::start(Fake {
        steps: [Step::UntilCancelled(started), speech("after", 0, 1)].into(),
        ..Fake::default()
    });
    s.begin(1);
    s.audio(1, 0, vec![0; 2]);
    s.send(ToWorker::Finish { job: 1 });
    running.recv().unwrap();
    // The engine holds the job loop; only the reader thread can see this.
    s.send(ToWorker::Cancel { job: 1 });
    assert_eq!(s.reply(), FromWorker::Cancelled { job: 1 });
    s.begin(2);
    s.audio(2, 0, vec![0; 2]);
    s.send(ToWorker::Finish { job: 2 });
    assert!(matches!(s.reply(), FromWorker::Segment(seg) if seg.job == 2));
    assert_eq!(s.reply(), FromWorker::Done { job: 2 });
    s.shutdown().0.unwrap();
}

#[test]
fn a_cancel_between_frames_ends_the_job_without_a_run() {
    let mut s = Service::start(Fake::default());
    s.begin(1);
    s.audio(1, 0, vec![0; 2]);
    s.send(ToWorker::Cancel { job: 1 });
    assert_eq!(s.reply(), FromWorker::Cancelled { job: 1 });
    // A cancel for a job that has ended, and its finish, change nothing.
    write_frame(
        &mut s.socket,
        Kind::Control,
        &ToWorker::Cancel { job: 1 }.to_body(),
    )
    .unwrap();
    write_frame(
        &mut s.socket,
        Kind::Control,
        &ToWorker::Finish { job: 1 }.to_body(),
    )
    .unwrap();
    assert!(s.shutdown().1.runs.is_empty());
}

/// A way to break the protocol, by name.
type Case<'a> = (&'a str, &'a dyn Fn(&mut Service));

#[test]
fn a_service_that_breaks_the_protocol_stops_the_worker() {
    let audio_for_no_job = |s: &mut Service| {
        write_frame(
            &mut s.socket,
            Kind::Audio,
            &Audio {
                job: 7,
                seq: 0,
                samples: vec![0],
            }
            .encode()
            .unwrap(),
        )
        .unwrap()
    };
    let audio_out_of_order = |s: &mut Service| {
        s.begin(1);
        write_frame(
            &mut s.socket,
            Kind::Audio,
            &Audio {
                job: 1,
                seq: 1,
                samples: vec![0],
            }
            .encode()
            .unwrap(),
        )
        .unwrap()
    };
    let ids_that_do_not_grow = |s: &mut Service| {
        s.begin(3);
        s.send(ToWorker::Finish { job: 3 });
        assert_eq!(s.reply(), FromWorker::Done { job: 3 });
        write_frame(
            &mut s.socket,
            Kind::Control,
            &ToWorker::Begin(Begin {
                job: 3,
                mode: Mode::Whole,
                language: None,
                prompt: None,
                vad: false,
            })
            .to_body(),
        )
        .unwrap();
    };
    let begin_before_the_last_job_ended = |s: &mut Service| {
        s.begin(1);
        write_frame(
            &mut s.socket,
            Kind::Control,
            &ToWorker::Begin(Begin {
                job: 2,
                mode: Mode::Whole,
                language: None,
                prompt: None,
                vad: false,
            })
            .to_body(),
        )
        .unwrap();
    };
    let cut_at_a_frame_not_sent = |s: &mut Service| {
        s.begin(1);
        write_frame(
            &mut s.socket,
            Kind::Control,
            &ToWorker::Cut(Cut {
                job: 1,
                seq: 4,
                prompt: None,
            })
            .to_body(),
        )
        .unwrap();
    };
    let not_json = |s: &mut Service| write_frame(&mut s.socket, Kind::Control, b"{nope").unwrap();
    let cases: [Case; 6] = [
        ("audio for no job", &audio_for_no_job),
        ("audio out of order", &audio_out_of_order),
        ("ids that do not grow", &ids_that_do_not_grow),
        (
            "begin before the last job ended",
            &begin_before_the_last_job_ended,
        ),
        ("cut at a frame not sent", &cut_at_a_frame_not_sent),
        ("not JSON", &not_json),
    ];
    for (name, case) in cases {
        let mut s = Service::start(Fake::default());
        case(&mut s);
        assert!(s.end().0.is_err(), "{name}");
    }
}

#[test]
fn a_cancel_is_read_while_the_next_jobs_audio_streams_in() {
    // Job 1 holds the engine while the service records job 2: the worker keeps reading, so the service's writes
    // never wait and the cancel reaches job 1.
    let (started, running) = mpsc::channel();
    let mut s = Service::start(Fake {
        steps: [Step::UntilCancelled(started)].into(),
        ..Fake::default()
    });
    s.begin(1);
    s.audio(1, 0, vec![0; 160]);
    s.send(ToWorker::Finish { job: 1 });
    running.recv().unwrap();
    s.begin(2);
    // 60 s of audio in 100 ms frames, far more than the socket's buffer.
    for seq in 0..600 {
        s.audio(2, seq, vec![1; 1_600]);
    }
    s.send(ToWorker::Cancel { job: 1 });
    assert_eq!(s.reply(), FromWorker::Cancelled { job: 1 });
    s.send(ToWorker::Finish { job: 2 });
    assert_eq!(s.reply(), FromWorker::NoSpeech { job: 2, seq: 599 });
    assert_eq!(s.reply(), FromWorker::Done { job: 2 });
    let (result, fake) = s.shutdown();
    result.unwrap();
    assert_eq!(fake.runs[1].len(), 600 * 1_600);
}

#[test]
fn a_shutdown_cancels_the_running_job() {
    let (started, running) = mpsc::channel();
    let mut s = Service::start(Fake {
        steps: [Step::UntilCancelled(started)].into(),
        ..Fake::default()
    });
    s.begin(1);
    s.audio(1, 0, vec![0; 160]);
    s.send(ToWorker::Finish { job: 1 });
    running.recv().unwrap();
    // Without the cancel, the fake engine would hold the worker forever.
    s.shutdown().0.unwrap();
}

#[test]
fn a_closed_channel_cancels_the_running_job() {
    let (started, running) = mpsc::channel();
    let mut s = Service::start(Fake {
        steps: [Step::UntilCancelled(started)].into(),
        ..Fake::default()
    });
    s.begin(1);
    s.audio(1, 0, vec![0; 160]);
    s.send(ToWorker::Finish { job: 1 });
    running.recv().unwrap();
    s.socket.shutdown(std::net::Shutdown::Both).unwrap();
    s.end().0.unwrap();
}

#[test]
fn audio_past_a_jobs_cap_stops_the_worker() {
    // A begin is charged for its own frame and its job's finish and cancel.
    let limits = Limits {
        job: 3 * CONTROL_CHARGE + 2 * (100 + FRAME_CHARGE),
        held: u64::MAX,
    };
    let mut s = Service::start_with(Fake::default(), limits);
    s.begin(1);
    s.audio(1, 0, vec![0; 100]);
    s.audio(1, 1, vec![0; 100]);
    // An empty frame still counts.
    write_frame(
        &mut s.socket,
        Kind::Audio,
        &Audio {
            job: 1,
            seq: 2,
            samples: vec![],
        }
        .encode()
        .unwrap(),
    )
    .unwrap();
    assert!(matches!(s.end().0, Err(Error::Protocol(_))));
}

#[test]
fn audio_past_what_the_worker_holds_stops_it_and_answers_free_it() {
    // The worker holds a begin's own charge until its job ends.
    let limits = Limits {
        job: u64::MAX,
        held: 2 * CONTROL_CHARGE + 3 * (100 + FRAME_CHARGE),
    };
    let (started, running) = mpsc::channel();
    let mut s = Service::start_with(
        Fake {
            steps: [
                Step::Return(Ok(Outcome::NoSpeech)),
                Step::UntilCancelled(started),
            ]
            .into(),
            ..Fake::default()
        },
        limits,
    );
    // A job that has run holds nothing.
    s.begin(1);
    s.audio(1, 0, vec![0; 100]);
    s.audio(1, 1, vec![0; 100]);
    s.send(ToWorker::Finish { job: 1 });
    assert_eq!(s.reply(), FromWorker::NoSpeech { job: 1, seq: 1 });
    assert_eq!(s.reply(), FromWorker::Done { job: 1 });
    // Job 2 runs and holds its audio while job 3 records past the cap.
    s.begin(2);
    s.audio(2, 0, vec![0; 100]);
    s.audio(2, 1, vec![0; 100]);
    s.send(ToWorker::Finish { job: 2 });
    running.recv().unwrap();
    s.begin(3);
    s.audio(3, 0, vec![0; 100]);
    write_frame(
        &mut s.socket,
        Kind::Audio,
        &Audio {
            job: 3,
            seq: 1,
            samples: vec![0; 100],
        }
        .encode()
        .unwrap(),
    )
    .unwrap();
    assert!(matches!(s.end().0, Err(Error::Protocol(_))));
}

/// Job 1 holding the engine, with `held` as the cap on what the worker holds.
fn busy(held: u64) -> Service {
    let (started, running) = mpsc::channel();
    let limits = Limits {
        job: u64::MAX,
        held,
    };
    let mut s = Service::start_with(
        Fake {
            steps: [Step::UntilCancelled(started)].into(),
            ..Fake::default()
        },
        limits,
    );
    s.begin(1);
    s.audio(1, 0, vec![0; 100]);
    s.send(ToWorker::Finish { job: 1 });
    running.recv().unwrap();
    s
}

fn audio_body(job: u64, seq: u32, samples: usize) -> Vec<u8> {
    Audio {
        job,
        seq,
        samples: vec![0; samples],
    }
    .encode()
    .unwrap()
}

#[test]
fn audio_for_no_job_or_an_older_one_stops_the_worker_at_once() {
    let older = |s: &mut Service| {
        s.begin(2);
        s.raw(Kind::Audio, &audio_body(1, 1, 100));
    };
    let before_any_begin = |s: &mut Service| s.raw(Kind::Audio, &audio_body(7, 0, 100));
    let cases: [Case; 2] = [("an older job", &older), ("no job", &before_any_begin)];
    for (name, case) in cases {
        // The engine still runs job 1: only the reader can stop the worker.
        let mut s = busy(u64::MAX);
        case(&mut s);
        s.closes();
        assert!(matches!(s.end().0, Err(Error::Protocol(_))), "{name}");
    }
    let mut s = Service::start(Fake::default());
    before_any_begin(&mut s);
    s.closes();
    assert!(matches!(s.end().0, Err(Error::Protocol(_))));
}

#[test]
fn control_frames_count_against_what_the_worker_holds() {
    // Room for job 1's begin and audio, and `room` for job 2: its begin with 50 bytes of strings and two cancels.
    let room = 2 * CONTROL_CHARGE + 50;
    let held = CONTROL_CHARGE + (100 + FRAME_CHARGE) + CONTROL_CHARGE + room;
    let over = room as usize + 1;
    let begin = |prompt: usize| {
        ToWorker::Begin(Begin {
            job: 2,
            mode: Mode::Whole,
            language: None,
            prompt: Some("x".repeat(prompt)),
            vad: false,
        })
    };
    let fits = |s: &mut Service| {
        s.send(begin(50));
        s.send(ToWorker::Cancel { job: 2 });
        s.send(ToWorker::Cancel { job: 1 });
        assert_eq!(s.reply(), FromWorker::Cancelled { job: 1 });
        assert_eq!(s.reply(), FromWorker::Cancelled { job: 2 });
    };
    let long_prompt = |s: &mut Service| s.raw(Kind::Control, &begin(over).to_body());
    let many_cancels = |s: &mut Service| {
        s.send(begin(0));
        for _ in 0..3 {
            s.raw(Kind::Control, &ToWorker::Cancel { job: 99 }.to_body());
        }
    };
    let cut_prompt = |s: &mut Service| {
        s.send(begin(0));
        s.audio(2, 0, vec![]);
        let cut = ToWorker::Cut(Cut {
            job: 2,
            seq: 0,
            prompt: Some("x".repeat(over)),
        });
        s.raw(Kind::Control, &cut.to_body());
    };
    let mut s = busy(held);
    fits(&mut s);
    s.shutdown().0.unwrap();
    let cases: [Case; 3] = [
        ("a long prompt", &long_prompt),
        ("many cancels", &many_cancels),
        ("a cut's prompt", &cut_prompt),
    ];
    for (name, case) in cases {
        let mut s = busy(held);
        case(&mut s);
        s.closes();
        assert!(matches!(s.end().0, Err(Error::Protocol(_))), "{name}");
    }
}

#[test]
fn only_a_few_loads_wait() {
    use earful_engine_ipc::audio::MAX_LOADS_WAITING;
    let mut s = busy(u64::MAX);
    let file = model_file();
    let load = ToWorker::Load(Load {
        role: Role::Vad,
        file: key(1),
        device: None,
        threads: 1,
    });
    for _ in 0..=MAX_LOADS_WAITING {
        send_load(&s.socket, &load, file.as_fd()).unwrap();
    }
    s.closes();
    let (result, fake) = s.end();
    assert!(matches!(result, Err(Error::Protocol(_))));
    // The loads read before the one too many still ran; none after it.
    assert!(fake.loads.len() <= MAX_LOADS_WAITING);
}

#[test]
fn a_job_ended_early_leaves_room_for_the_frames_the_service_sent_before_it_knew() {
    use earful_engine_ipc::audio::MAX_SAMPLES;
    let (started, loading) = mpsc::channel();
    let (open, gate) = mpsc::channel();
    let mut s = Service::start(Fake {
        steps: [Step::Return(Err(RunError::Failed("no".into())))].into(),
        forget_audio: true,
        load_gate: Some((started, gate)),
        ..Fake::default()
    });
    // Sends job's next frames of the most samples while the service's `Checker` allows them; how many it sent.
    let fill = |s: &mut Service, job: u64, from: u32| {
        let mut seq = from;
        while s.checker.sent_audio(job, seq, MAX_SAMPLES).is_ok() {
            s.raw(Kind::Audio, &audio_body(job, seq, MAX_SAMPLES));
            seq += 1;
        }
        seq - from
    };
    // Job 1 fails at its first cut, and the loop then waits in a load: the service has not read the failure yet
    // and goes on recording job 1, frames the worker holds until the load ends.
    s.begin(1);
    s.audio(1, 0, vec![0; 10]);
    s.send(ToWorker::Cut(Cut {
        job: 1,
        seq: 0,
        prompt: None,
    }));
    s.load(Role::Vad, &model_file());
    loading.recv().unwrap();
    let late = fill(&mut s, 1, 1);
    assert!(late > 50, "{late}");
    // The failure frees job 1 in the `Checker`, which then lets two more jobs' audio come.
    assert!(matches!(s.reply(), FromWorker::Failed { job: 1, .. }));
    s.begin(2);
    let second = fill(&mut s, 2, 0);
    s.send(ToWorker::Finish { job: 2 });
    s.begin(3);
    let third = fill(&mut s, 3, 0);
    assert!(second > 50 && third > 0, "{second} {third}");
    // The worker read all of it without breaking.
    open.send(()).unwrap();
    assert!(matches!(s.reply(), FromWorker::Loaded(_)));
    assert!(matches!(s.reply(), FromWorker::NoSpeech { job: 2, .. }));
    assert_eq!(s.reply(), FromWorker::Done { job: 2 });
    s.send(ToWorker::Finish { job: 3 });
    assert!(matches!(s.reply(), FromWorker::NoSpeech { job: 3, .. }));
    assert_eq!(s.reply(), FromWorker::Done { job: 3 });
    s.shutdown().0.unwrap();
}
