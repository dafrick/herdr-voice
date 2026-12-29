//! The client of the speech engine worker, `earful-transcribe` (isolate-speech-engine design 2, 5, 7, 10; ADR 0024):
//! the service starts the worker, sends it models and audio over a socket pair, and checks every reply, since the
//! worker is the process a hostile model may control.
//!
//! - [`Supervisor`]: the one long-lived thread every worker is started from, since the worker's death signal fires
//!   when the thread that started it ends (design 2, step 3);
//! - [`Worker`]: one running worker: its `ready` and version check, loads with the model's open file, jobs, cancel
//!   and `shutdown`, with a reader and a writer thread and bounded channels between them and the caller, and a write
//!   timeout (design 5); `ready`, each load and each job have a deadline, and a cancel or `shutdown` the grace, past
//!   which the worker is killed (design 10, 11);
//! - [`clock`]: the clock those run on, faked in tests;
//! - [`vulkan`]: what the Vulkan worker gets: its environment and the shader cache folder;
//! - [`stderr`]: the worker's stderr, cut, rate-limited and cleaned before it is logged;
//! - [`transcriber`]: the service's [`Transcriber`](crate::transcribe::Transcriber) over it, and [`locate`]: where
//!   the worker is.
//!
//! - [`choice`]: which worker build to start, the Vulkan one first when allowed (design 9).
//!
//! The GPU crash's move to the CPU comes with its note (tasks 4.2 part 2, 4.8).

pub mod choice;
pub mod clock;
mod locate;
pub mod pin;
pub mod report;
pub mod stderr;
pub mod transcriber;
pub mod vulkan;

pub use locate::{Installed, WORKER, file_name, installed, locate};
#[cfg(any(test, feature = "test-mode"))]
pub use transcriber::SCRIPTED_WITHIN;
pub use transcriber::{
    Build, Builds, Lines, Policy, Setup, WorkerTranscriber, backoff, job_within, load_within,
};

use std::collections::VecDeque;
use std::ffi::OsString;
use std::io;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use earful_engine_ipc::audio::{MAX_JOB_SAMPLES, MAX_SAMPLES};
use earful_engine_ipc::fd::send_load;
use earful_engine_ipc::frame::{Kind, Reader, read_frame, write_frame};
use earful_engine_ipc::message::{Begin, FileKey, Load, Loaded, Ready, Role};
use earful_engine_ipc::{Audio, Checker, FromWorker, ToWorker, Violation};

use crate::transcribe::{CancelToken, FileId, OpenModel};
use clock::Clock;

/// How long the worker has to take in a frame, and to exit after `shutdown`, before it counts as hung and is
/// killed (design 10's grace).
pub const GRACE: Duration = Duration::from_secs(5);

/// How many replies, or frames to write, wait between a thread and the caller. More than the frames of the
/// longest job, so a job is queued whole without waiting and only `next`, with the job's deadline, waits for the
/// worker to read it; `send_by` waits for room only with jobs queued back to back.
const QUEUE: usize = 64;
const _: () = assert!(QUEUE > (MAX_JOB_SAMPLES as usize).div_ceil(MAX_SAMPLES) + 2);

/// A write's error, its kind kept: a timeout is a hang, a broken pipe a crash (design 10).
fn io_error(e: earful_engine_ipc::frame::FrameError) -> io::Error {
    match e {
        earful_engine_ipc::frame::FrameError::Io(e) => e,
        e => io::Error::other(e.to_string()),
    }
}

/// How often a caller waiting for a reply, a queue or an exit looks at its job's cancel token and its deadline.
const POLL: Duration = Duration::from_millis(10);

/// How long a worker has to send `ready` (design 9: the CPU worker's comes within milliseconds; this is for a
/// machine that is slow to start it, such as one under load or with a cold disk).
pub const READY_WITHIN: Duration = Duration::from_secs(30);

/// The thread workers are started from, alive as long as a [`Supervisor`] or a [`Worker`] started by it is.
#[derive(Debug, Clone)]
pub struct Supervisor {
    tx: mpsc::Sender<(Command, mpsc::Sender<io::Result<Child>>)>,
}

impl Supervisor {
    pub fn new() -> io::Result<Supervisor> {
        let (tx, rx) = mpsc::channel::<(Command, mpsc::Sender<io::Result<Child>>)>();
        std::thread::Builder::new()
            .name("earful-supervisor".into())
            .spawn(move || {
                for (mut command, reply) in rx {
                    let _ = reply.send(command.spawn());
                }
            })?;
        Ok(Supervisor { tx })
    }

    /// Starts `command` from the supervisor thread.
    fn spawn(&self, command: Command) -> io::Result<Child> {
        let (tx, rx) = mpsc::channel();
        self.tx
            .send((command, tx))
            .map_err(|_| io::Error::other("the supervisor thread has ended"))?;
        rx.recv()
            .map_err(|_| io::Error::other("the supervisor thread has ended"))?
    }
}

/// How to start a worker.
pub struct Spawn {
    /// The worker binary.
    pub binary: PathBuf,
    /// The models folder; created if it does not exist, since the worker refuses to run without it.
    pub models: PathBuf,
    /// More arguments after `--models` (a test-mode worker's `--test-script <file>`, the Vulkan worker's
    /// `--shader-cache <folder>`).
    pub args: Vec<OsString>,
    /// Its environment, on top of none: the Vulkan worker's ([`vulkan::environment`]); empty for the CPU builds.
    pub env: Vec<(OsString, OsString)>,
    /// The Earful version the worker must report: the service's own.
    pub version: String,
    /// Whether this worker may send `stats` (one started for tests or measurements).
    pub stats: bool,
    /// The grace of design 10: the write timeout, the wait for the answer to a cancel, and for its exit after
    /// `shutdown`.
    pub grace: Duration,
    /// Where its stderr's lines go, cleaned.
    pub stderr: stderr::Sink,
    /// The clock its deadlines run on.
    pub clock: Arc<dyn Clock>,
    /// How long it has to send `ready` ([`READY_WITHIN`]).
    pub ready_within: Duration,
}

/// Why a worker could not do what was asked. After [`WorkerError::Start`], [`WorkerError::Violation`],
/// [`WorkerError::Write`], [`WorkerError::Changed`], [`WorkerError::TimedOut`] and [`WorkerError::Misuse`] (but a job
/// refused before any of it was sent, and a request after `shutdown`), and a [`WorkerError::Cancelled`] not answered
/// within the grace, the worker was killed and is no longer usable ([`Worker::killed`]); after the others it still
/// is.
#[derive(Debug)]
pub enum WorkerError {
    /// A request the protocol does not allow: a bug in the service, not the worker, so it does not count as a crash.
    /// A job too long for the worker is refused with it before any of it is sent, and the worker stays; a request
    /// after [`Worker::request_shutdown`] is refused with it too.
    Misuse(&'static str),
    /// It could not be started.
    Start(io::Error),
    /// A reply broke the protocol (design 5), including a worker of another version and the end of the channel.
    Violation(Violation),
    /// A frame could not be written in time, or at all.
    Write(io::Error),
    /// The model file changed while the worker loaded it (design 7). The worker parsed bytes nobody checked, so it
    /// was killed.
    Changed,
    /// The worker could not load the model: its message.
    LoadFailed(String),
    /// The job failed in the engine: its message.
    Failed(String),
    /// The job was cancelled. When the worker did not answer the cancel within the grace, it was killed.
    Cancelled,
    /// No answer before the deadline of `ready`, a load or a job (design 10). The worker was killed.
    TimedOut(Stage),
    /// It ended before `ready`: how (`None` when it was still running after the grace and was killed), and the last
    /// line of its stderr, which says why when it refuses to run on this machine (design 10a).
    Stopped {
        status: Option<std::process::ExitStatus>,
        last_line: String,
    },
}

/// What the worker was doing when it took too long.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    Start,
    Load,
    Job,
    Stop,
}

impl std::fmt::Display for Stage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Stage::Start => "to start",
            Stage::Load => "to load the model",
            Stage::Job => "to transcribe",
            Stage::Stop => "to stop",
        })
    }
}

/// How long one request waits for its replies, kept over the calls for them: its deadline, its cancel token and
/// job, and whether `cancel` was sent.
struct Wait<'a> {
    cancel: Option<(&'a CancelToken, u64)>,
    deadline: Duration,
    cancelled: bool,
}

impl Wait<'_> {
    fn until(deadline: Duration) -> Self {
        Wait {
            cancel: None,
            deadline,
            cancelled: false,
        }
    }
}

impl std::fmt::Display for WorkerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            WorkerError::Start(e) => write!(f, "the speech engine could not start: {e}"),
            WorkerError::Misuse(m) => write!(f, "the service misused the speech engine: {m}"),
            WorkerError::Violation(v) => write!(f, "the speech engine stopped: {v}"),
            WorkerError::Write(e) => write!(f, "the speech engine stopped: {e}"),
            WorkerError::Changed => f.write_str("the model file changed while it was loading"),
            WorkerError::LoadFailed(m) | WorkerError::Failed(m) => f.write_str(m),
            WorkerError::Cancelled => f.write_str("cancelled"),
            WorkerError::TimedOut(stage) => write!(f, "the speech engine took too long {stage}"),
            WorkerError::Stopped { status, last_line } => match status {
                Some(status) => write!(
                    f,
                    "the speech engine stopped before it was ready ({status}): {last_line}"
                ),
                None => write!(
                    f,
                    "the speech engine stopped before it was ready: {last_line}"
                ),
            },
        }
    }
}

impl WorkerError {
    /// What the person reads about it (the outcome's detail); its `Display` is the log's.
    pub fn plain(&self) -> crate::transcribe::Plain {
        use crate::transcribe::Plain;
        match self {
            WorkerError::Violation(Violation::TooMuchText | Violation::TooManySegments) => {
                Plain::TooMuchText
            }
            WorkerError::Violation(_) => Plain::Stopped,
            // A write past its timeout is a hang: the worker stopped reading (design 5).
            WorkerError::Write(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                Plain::TookTooLong
            }
            WorkerError::Write(_) => Plain::Stopped,
            WorkerError::TimedOut(Stage::Start) => Plain::TookTooLongToStart,
            WorkerError::TimedOut(Stage::Load) => Plain::TookTooLongToLoad,
            WorkerError::TimedOut(Stage::Job) => Plain::TookTooLong,
            WorkerError::TimedOut(Stage::Stop) => Plain::TookTooLongToStop,
            WorkerError::Start(_) | WorkerError::Stopped { .. } => Plain::CouldNotStart,
            WorkerError::Failed(_)
            | WorkerError::LoadFailed(_)
            | WorkerError::Changed
            | WorkerError::Cancelled => Plain::CouldNotTranscribe,
            WorkerError::Misuse(_) => Plain::Misused,
        }
    }
}

/// What the reader and writer threads tell the caller.
enum Event {
    Reply(Result<FromWorker, Violation>),
    WriteFailed(io::Error),
}

/// A frame for the writer thread.
enum Out {
    Message(ToWorker),
    Load(ToWorker, OwnedFd),
    Audio(Vec<u8>),
}

/// One closed segment's result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SegmentResult {
    Speech(earful_engine_ipc::message::Segment),
    NoSpeech { seq: u32 },
}

/// One running worker. Dropping it kills it.
pub struct Worker {
    child: Child,
    ready: Ready,
    checker: Arc<Mutex<Checker>>,
    events: Receiver<Event>,
    /// Events `send_by` took while it waited for room in the queue, for `next`.
    early: VecDeque<Event>,
    out: Option<SyncSender<Out>>,
    grace: Duration,
    clock: Arc<dyn Clock>,
    next_job: u64,
    /// Whether it was killed ([`Worker::fail`]).
    killed: bool,
    /// Whether `shutdown` was sent.
    shutdown_sent: bool,
    _supervisor: Supervisor,
}

impl Worker {
    /// Starts a worker from `supervisor` and waits for its `ready`, which must report `spawn.version`.
    pub fn start(supervisor: &Supervisor, spawn: Spawn) -> Result<Worker, WorkerError> {
        std::fs::create_dir_all(&spawn.models).map_err(WorkerError::Start)?;
        let (socket, theirs) = UnixStream::pair().map_err(WorkerError::Start)?;
        let mut command = Command::new(&spawn.binary);
        command
            .arg("--service-pid")
            .arg(std::process::id().to_string())
            .arg("--models")
            .arg(&spawn.models)
            .args(&spawn.args)
            .env_clear()
            .envs(spawn.env.iter().map(|(n, v)| (n, v)))
            .current_dir("/")
            .stdin(Stdio::from(OwnedFd::from(theirs)))
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let mut child = supervisor.spawn(command).map_err(WorkerError::Start)?;
        // Its last stderr line, for a worker that ends before `ready` (design 10a).
        let last_line = Arc::new(Mutex::new(String::new()));
        let mut sink = spawn.stderr;
        let seen = Arc::clone(&last_line);
        let reader = child.stderr.take().and_then(|err| {
            stderr::spawn(
                err,
                Box::new(move |line: &str| {
                    // As the worker wrote it: without the prefix `stderr::clean` adds.
                    let own = line.strip_prefix("earful-transcribe: ").unwrap_or(line);
                    if !own.trim().is_empty() {
                        *seen.lock().unwrap_or_else(|e| e.into_inner()) = own.to_owned();
                    }
                    sink(line);
                }),
            )
        });
        let checker = Arc::new(Mutex::new(Checker::new(&spawn.version, spawn.stats)));
        let (events_tx, events) = mpsc::sync_channel(QUEUE);
        let started = Self::threads(&socket, &checker, events_tx, spawn.grace);
        let mut worker = Worker {
            child,
            ready: placeholder_ready(),
            checker,
            events,
            early: VecDeque::new(),
            out: None,
            grace: spawn.grace,
            clock: Arc::clone(&spawn.clock),
            next_job: 1,
            killed: false,
            shutdown_sent: false,
            _supervisor: supervisor.clone(),
        };
        match started {
            Ok(out) => worker.out = Some(out),
            Err(e) => return Err(worker.fail(WorkerError::Start(e))),
        }
        let deadline = worker.clock.deadline(spawn.ready_within);
        match worker.next(&mut Wait::until(deadline), Stage::Start) {
            Ok(FromWorker::Ready(ready)) => worker.ready = ready,
            Ok(_) => return Err(worker.fail(WorkerError::Violation(Violation::NotReady))),
            Err(WorkerError::Violation(Violation::Frame(
                earful_engine_ipc::FrameError::Closed | earful_engine_ipc::FrameError::Truncated,
            ))) => return Err(worker.stopped(reader, &last_line)),
            Err(e) => return Err(e),
        }
        Ok(worker)
    }

    /// The worker closed the channel before `ready`: it is ending. Waits for its exit up to the grace (else kills
    /// it) and for its stderr to end, so the error has its status and last line.
    fn stopped(
        &mut self,
        reader: Option<std::thread::JoinHandle<()>>,
        last_line: &Mutex<String>,
    ) -> WorkerError {
        let until = std::time::Instant::now() + self.grace;
        let status = loop {
            match self.child.try_wait() {
                Ok(Some(status)) => break Some(status),
                Ok(None) if std::time::Instant::now() < until => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                _ => break None,
            }
        };
        self.killed = true;
        let _ = self.child.kill();
        let _ = self.child.wait();
        // Its stderr ends with it; a pipe still held open by something else is not waited for past the grace.
        if let Some(reader) = reader {
            while !reader.is_finished() && std::time::Instant::now() < until {
                std::thread::sleep(Duration::from_millis(5));
            }
            if reader.is_finished() {
                let _ = reader.join();
            }
        }
        WorkerError::Stopped {
            status,
            last_line: last_line.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        }
    }

    /// The reader and writer threads on `socket`; the writer's queue.
    fn threads(
        socket: &UnixStream,
        checker: &Arc<Mutex<Checker>>,
        events: SyncSender<Event>,
        grace: Duration,
    ) -> io::Result<SyncSender<Out>> {
        let mut reading = socket.try_clone()?;
        let writing = socket.try_clone()?;
        writing.set_write_timeout(Some(grace))?;
        let checker = Arc::clone(checker);
        let replies = events.clone();
        std::thread::Builder::new()
            .name("earful-worker-reader".into())
            .spawn(move || {
                loop {
                    let reply = read_frame(&mut reading, Reader::Service)
                        .map_err(Violation::Frame)
                        .and_then(|frame| match checker.lock() {
                            Ok(mut checker) => checker.check(&frame.body),
                            Err(_) => Err(Violation::NotReady),
                        });
                    let last = reply.is_err();
                    if replies.send(Event::Reply(reply)).is_err() || last {
                        return;
                    }
                }
            })?;
        let (out, frames) = mpsc::sync_channel::<Out>(QUEUE);
        std::thread::Builder::new()
            .name("earful-worker-writer".into())
            .spawn(move || {
                let mut socket = writing;
                for frame in frames {
                    let written = match frame {
                        Out::Message(message) => {
                            write_frame(&mut socket, Kind::Control, &message.to_body())
                                .map_err(io_error)
                        }
                        Out::Load(load, file) => send_load(&socket, &load, file.as_fd()),
                        Out::Audio(body) => {
                            write_frame(&mut socket, Kind::Audio, &body).map_err(io_error)
                        }
                    };
                    if let Err(e) = written {
                        // Never wait on the queue: the reader may have filled it while the caller was sending, and
                        // the caller learns of the end anyway, as its next frame finds no writer.
                        let _ = events.try_send(Event::WriteFailed(e));
                        return;
                    }
                }
            })?;
        Ok(out)
    }

    /// What the worker reported as it started.
    pub fn ready(&self) -> &Ready {
        &self.ready
    }

    /// The worker's pid.
    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    /// Whether it was killed after a failure, and so is no longer usable.
    pub fn killed(&self) -> bool {
        self.killed
    }

    /// How it exited by itself, if it has, as a worker that crashed while idle has; it is then reaped.
    pub fn exit_status(&mut self) -> Option<ExitStatus> {
        self.child.try_wait().ok().flatten()
    }

    /// A request after `shutdown` is a misuse; the worker is leaving anyway, so it is not killed for it.
    fn not_leaving(&self) -> Result<(), WorkerError> {
        if self.shutdown_sent {
            Err(WorkerError::Misuse("a request after shutdown"))
        } else {
            Ok(())
        }
    }

    /// Kills the worker and waits for it, then returns `error`.
    fn fail(&mut self, error: WorkerError) -> WorkerError {
        self.killed = true;
        let _ = self.child.kill();
        let _ = self.child.wait();
        error
    }

    fn checker(&self) -> std::sync::MutexGuard<'_, Checker> {
        self.checker.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Queues `frame` for the writer, waiting for room at most until `deadline` on the clock: a worker that reads
    /// slowly but steadily never trips the write timeout of each `write(2)`, so the job's deadline bounds it too.
    fn send_by(
        &mut self,
        mut frame: Out,
        deadline: Duration,
        stage: Stage,
    ) -> Result<(), WorkerError> {
        loop {
            let Some(out) = self.out.as_ref() else {
                return Err(self.writer_ended());
            };
            match out.try_send(frame) {
                Ok(()) => return Ok(()),
                Err(mpsc::TrySendError::Disconnected(_)) => return Err(self.writer_ended()),
                Err(mpsc::TrySendError::Full(back)) => frame = back,
            }
            if self.clock.now() >= deadline {
                return Err(self.fail(WorkerError::TimedOut(stage)));
            }
            // A write that failed meanwhile says why, rather than the writer's end; a reply waits for `next`.
            match self.events.try_recv() {
                Ok(Event::WriteFailed(e)) => return Err(self.fail(WorkerError::Write(e))),
                Ok(event) => self.early.push_back(event),
                Err(_) => {}
            }
            std::thread::sleep(POLL);
        }
    }

    fn writer_ended(&mut self) -> WorkerError {
        self.fail(WorkerError::Write(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "the writer thread has ended",
        )))
    }

    /// Queues `frame` with no deadline of its own: `shutdown`, whose wait is the grace.
    fn send(&mut self, frame: Out) -> Result<(), WorkerError> {
        let deadline = self.clock.now() + self.grace;
        self.send_by(frame, deadline, Stage::Stop)
    }

    /// The next reply, by `wait`'s deadline on the clock (else the worker is killed for taking too long at
    /// `stage`). While it waits, a set cancel token sends `cancel` for its job once, and the worker then has the
    /// grace to answer it (never past the job's own deadline), else it is killed and the job counts as cancelled
    /// (design 10, 11). `wait` is the job's, kept over the calls for its replies.
    fn next(&mut self, wait: &mut Wait<'_>, stage: Stage) -> Result<FromWorker, WorkerError> {
        loop {
            let event = match self.early.pop_front() {
                Some(event) => event,
                None => match self.events.recv_timeout(POLL) {
                    Ok(event) => event,
                    Err(RecvTimeoutError::Timeout) => {
                        if self.clock.now() >= wait.deadline {
                            let error = if wait.cancelled {
                                WorkerError::Cancelled
                            } else {
                                WorkerError::TimedOut(stage)
                            };
                            return Err(self.fail(error));
                        }
                        if let Some((token, job)) = wait.cancel
                            && token.is_cancelled()
                        {
                            wait.cancel = None;
                            match cancel_running(&self.checker, job) {
                                Ok(true) => {
                                    wait.cancelled = true;
                                    wait.deadline =
                                        wait.deadline.min(self.clock.deadline(self.grace));
                                    self.send_by(
                                        Out::Message(ToWorker::Cancel { job }),
                                        wait.deadline,
                                        stage,
                                    )?;
                                }
                                // It ended meanwhile: its last reply is in the queue.
                                Ok(false) => {}
                                Err(e) => return Err(self.fail(WorkerError::Misuse(e.0))),
                            }
                        }
                        continue;
                    }
                    Err(RecvTimeoutError::Disconnected) => {
                        return Err(self.fail(WorkerError::Violation(Violation::NotReady)));
                    }
                },
            };
            return match event {
                Event::Reply(Ok(reply)) => Ok(reply),
                Event::Reply(Err(violation)) => Err(self.fail(WorkerError::Violation(violation))),
                Event::WriteFailed(e) => Err(self.fail(WorkerError::Write(e))),
            };
        }
    }

    /// Loads `model` for `role` on `device` with `threads` threads, sending its open file, and checks after the load
    /// that the file is unchanged (design 7). Without an answer `within` that, the worker is killed.
    pub fn load(
        &mut self,
        role: Role,
        model: &OpenModel,
        device: Option<u32>,
        threads: u32,
        within: Duration,
    ) -> Result<Loaded, WorkerError> {
        self.not_leaving()?;
        let deadline = self.clock.deadline(within);
        let file = key(model.id());
        let fd = model.try_clone_fd().map_err(WorkerError::Write)?;
        let sent = self.checker().sent_load(role, file, device);
        if let Err(e) = sent {
            return Err(self.fail(WorkerError::Misuse(e.0)));
        }
        let load = ToWorker::Load(Load {
            role,
            file,
            device,
            threads,
        });
        self.send_by(Out::Load(load, fd), deadline, Stage::Load)?;
        let reply = self.next(&mut Wait::until(deadline), Stage::Load)?;
        match reply {
            FromWorker::Loaded(loaded) if model.unchanged() => Ok(loaded),
            FromWorker::Loaded(_) => Err(self.fail(WorkerError::Changed)),
            FromWorker::LoadFailed { message, .. } => Err(WorkerError::LoadFailed(message)),
            _ => Err(self.fail(WorkerError::Violation(Violation::UnexpectedLoad))),
        }
    }

    /// Runs one whole job on `samples` (16 kHz), with `begin`'s settings; its job id is the worker's next. A set
    /// `cancel` cancels it at the engine's next step. Without its last reply `within` that, from before the audio is
    /// sent, the worker is killed.
    pub fn run(
        &mut self,
        mut begin: Begin,
        samples: &[i16],
        cancel: &CancelToken,
        within: Duration,
    ) -> Result<Vec<SegmentResult>, WorkerError> {
        self.not_leaving()?;
        let deadline = self.clock.deadline(within);
        let job = self.next_job;
        begin.job = job;
        // The whole job is checked before any of it is sent, so a refusal leaves nothing half sent.
        if !fits(&begin, samples.len()) {
            return Err(WorkerError::Misuse("more than a job may have"));
        }
        self.next_job += 1;
        let sent = self.checker().sent_begin(&begin);
        self.misuse(sent)?;
        self.send_by(Out::Message(ToWorker::Begin(begin)), deadline, Stage::Job)?;
        for (seq, chunk) in samples.chunks(MAX_SAMPLES).enumerate() {
            let seq = u32::try_from(seq).unwrap_or(u32::MAX);
            let sent = self.checker().sent_audio(job, seq, chunk.len());
            self.misuse(sent)?;
            let body = Audio {
                job,
                seq,
                samples: chunk.to_vec(),
            }
            .encode()
            .map_err(|e| WorkerError::Write(io::Error::other(e.to_string())))?;
            self.send_by(Out::Audio(body), deadline, Stage::Job)?;
        }
        let sent = self.checker().sent_finish(job);
        self.misuse(sent)?;
        self.send_by(Out::Message(ToWorker::Finish { job }), deadline, Stage::Job)?;
        let mut results = Vec::new();
        let mut wait = Wait {
            cancel: Some((cancel, job)),
            deadline,
            cancelled: false,
        };
        loop {
            match self.next(&mut wait, Stage::Job)? {
                FromWorker::Segment(segment) => results.push(SegmentResult::Speech(segment)),
                FromWorker::NoSpeech { seq, .. } => results.push(SegmentResult::NoSpeech { seq }),
                FromWorker::Done { .. } => return Ok(results),
                FromWorker::Failed { message, .. } => return Err(WorkerError::Failed(message)),
                FromWorker::Cancelled { .. } => return Err(WorkerError::Cancelled),
                FromWorker::Stats(_) => {}
                _ => return Err(self.fail(WorkerError::Violation(Violation::OutOfOrder))),
            }
        }
    }

    /// A refused request: the worker is killed, as after any bug of the service's in the protocol.
    fn misuse(
        &mut self,
        sent: Result<(), earful_engine_ipc::check::Misuse>,
    ) -> Result<(), WorkerError> {
        sent.map_err(|e| self.fail(WorkerError::Misuse(e.0)))
    }

    /// Sends `shutdown`, once; [`Worker::shutdown`] then waits for the exit.
    pub fn request_shutdown(&mut self) -> Result<(), WorkerError> {
        if !self.shutdown_sent {
            self.shutdown_sent = true;
            self.send(Out::Message(ToWorker::Shutdown {}))?;
        }
        Ok(())
    }

    /// Sends `shutdown` unless [`Worker::request_shutdown`] did, and waits for the worker to exit, at most the grace
    /// from now; then kills it (design 10). Its exit status, and whether it was killed (also earlier, by a failure).
    pub fn shutdown(mut self) -> (io::Result<ExitStatus>, bool) {
        let _ = self.request_shutdown();
        self.out = None;
        let deadline = self.clock.deadline(self.grace);
        loop {
            match self.child.try_wait() {
                Ok(Some(status)) => return (Ok(status), self.killed),
                Ok(None) if self.clock.now() < deadline => std::thread::sleep(POLL),
                Ok(None) => {
                    self.killed = true;
                    let _ = self.child.kill();
                    return (self.child.wait(), true);
                }
                Err(e) => return (Err(e), self.killed),
            }
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Marks `job` cancelled if it is still running, under one lock with the reader's check of its replies: a job whose
/// last reply was checked meanwhile gets no `cancel`, which the checker would refuse.
fn cancel_running(
    checker: &Mutex<Checker>,
    job: u64,
) -> Result<bool, earful_engine_ipc::check::Misuse> {
    let mut checker = checker.lock().unwrap_or_else(|e| e.into_inner());
    if !checker.running(job) {
        return Ok(false);
    }
    checker.sent_cancel(job).map(|()| true)
}

/// Whether a whole job of `samples` samples fits what one job may have (`MAX_JOB_SAMPLES`), charged as the
/// `Checker` charges it: the `begin` and each audio frame.
fn fits(begin: &Begin, samples: usize) -> bool {
    use earful_engine_ipc::audio::FRAME_CHARGE;
    let frames = samples.div_ceil(MAX_SAMPLES) as u64;
    let charge = ToWorker::Begin(begin.clone()).charge() + samples as u64 + frames * FRAME_CHARGE;
    charge <= MAX_JOB_SAMPLES
}

/// The protocol's file key for a file identity.
pub fn key(id: FileId) -> FileKey {
    let (dev, ino, size, ctime, ctime_nsec, mtime, mtime_nsec) = id;
    FileKey {
        dev,
        ino,
        size,
        ctime,
        ctime_nsec,
        mtime,
        mtime_nsec,
    }
}

/// A `ready` that stands for none until the worker's arrives.
fn placeholder_ready() -> Ready {
    Ready {
        version: String::new(),
        ipc: 0,
        devices: vec![],
        cpu_features: vec![],
        sandbox: earful_engine_ipc::message::Sandbox {
            confined: vec![],
            landlock_abi: None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // timing: the hang ceiling itself, not a limit on what a test waits for.
    const HANG: Duration = Duration::from_secs(60);
    use earful_engine_ipc::message::{Mode, Sandbox, Stats};

    const VERSION: &str = "1.2.3";

    fn ready() -> FromWorker {
        FromWorker::Ready(Ready {
            version: VERSION.into(),
            ipc: earful_engine_ipc::message::IPC_VERSION,
            devices: vec![],
            cpu_features: vec![],
            sandbox: Sandbox {
                confined: vec![],
                landlock_abi: None,
            },
        })
    }

    fn begin(job: u64) -> Begin {
        Begin {
            job,
            mode: Mode::Whole,
            language: None,
            prompt: None,
            vad: false,
        }
    }

    #[test]
    fn a_cancel_that_crosses_done_is_not_sent() {
        let checker = Mutex::new(Checker::new(VERSION, false));
        {
            let mut c = checker.lock().unwrap();
            c.check(&ready().to_body()).unwrap();
            c.sent_begin(&begin(1)).unwrap();
            c.sent_finish(1).unwrap();
            c.sent_begin(&begin(2)).unwrap();
            c.sent_finish(2).unwrap();
            // Job 1's `done` is checked before the cancel is looked at.
            c.check(&FromWorker::Done { job: 1 }.to_body()).unwrap();
        }
        assert_eq!(cancel_running(&checker, 1), Ok(false));
        // A job still running is cancelled once, and its `cancelled` is then accepted.
        assert_eq!(cancel_running(&checker, 2), Ok(true));
        assert!(
            checker
                .lock()
                .unwrap()
                .check(&FromWorker::Cancelled { job: 2 }.to_body())
                .is_ok()
        );
    }

    #[test]
    fn a_job_fits_only_with_its_charges() {
        use earful_engine_ipc::audio::MAX_JOB_SAMPLES;
        assert!(fits(&begin(1), 16_000));
        assert!(!fits(&begin(1), MAX_JOB_SAMPLES as usize));
        // What `fits` allows, the checker takes frame by frame.
        let most = MAX_JOB_SAMPLES as usize - 1024 * 1024;
        assert!(fits(&begin(1), most));
        let mut c = Checker::new(VERSION, false);
        c.check(&ready().to_body()).unwrap();
        c.sent_begin(&begin(1)).unwrap();
        let mut left = most;
        let mut seq = 0;
        while left > 0 {
            let n = left.min(MAX_SAMPLES);
            c.sent_audio(1, seq, n).unwrap();
            left -= n;
            seq += 1;
        }
    }

    #[test]
    fn a_writer_that_fails_while_replies_flood_in_never_blocks() {
        let (ours, mut theirs) = UnixStream::pair().unwrap();
        let checker = Arc::new(Mutex::new(Checker::new(VERSION, true)));
        // A queue that is full: nobody takes from it, as when replies flood in while the caller is still sending.
        let (events, _queue) = mpsc::sync_channel(0);
        // timing: the write timeout; any value ends the same way, a short one only makes the test quicker.
        let out = Worker::threads(&ours, &checker, events, Duration::from_millis(20)).unwrap();
        let mut replies = vec![ready()];
        replies.extend((0..100).map(|_| {
            FromWorker::Stats(Stats {
                loads: 0,
                vad_loads: 0,
                inferences: 0,
                aborts: 0,
            })
        }));
        for reply in replies {
            write_frame(&mut theirs, Kind::Reply, &reply.to_body()).unwrap();
        }
        // The worker never reads; the caller sends audio until the writer is gone.
        let (done, ended) = mpsc::channel();
        std::thread::spawn(move || {
            let frame = vec![0u8; 1 << 16];
            while out.send(Out::Audio(frame.clone())).is_ok() {}
            let _ = done.send(());
        });
        assert!(
            ended.recv_timeout(HANG).is_ok(),
            "the caller blocked for good"
        );
        drop(theirs);
    }

    #[test]
    fn each_worker_failure_has_its_plain_sentence() {
        use crate::transcribe::Plain;
        let io = |kind| io::Error::new(kind, "x");
        let cases = [
            (
                WorkerError::Violation(Violation::Frame(earful_engine_ipc::FrameError::Closed)),
                Plain::Stopped,
            ),
            (
                WorkerError::Violation(Violation::OutOfOrder),
                Plain::Stopped,
            ),
            (
                WorkerError::Violation(Violation::TooMuchText),
                Plain::TooMuchText,
            ),
            (
                WorkerError::Violation(Violation::TooManySegments),
                Plain::TooMuchText,
            ),
            (
                WorkerError::Write(io(io::ErrorKind::BrokenPipe)),
                Plain::Stopped,
            ),
            // A write that timed out is a hang: the worker stopped reading (design 5).
            (
                WorkerError::Write(io(io::ErrorKind::TimedOut)),
                Plain::TookTooLong,
            ),
            (
                WorkerError::Write(io(io::ErrorKind::WouldBlock)),
                Plain::TookTooLong,
            ),
            (
                WorkerError::TimedOut(Stage::Start),
                Plain::TookTooLongToStart,
            ),
            (WorkerError::TimedOut(Stage::Load), Plain::TookTooLongToLoad),
            (WorkerError::TimedOut(Stage::Job), Plain::TookTooLong),
            (WorkerError::TimedOut(Stage::Stop), Plain::TookTooLongToStop),
            (
                WorkerError::Start(io(io::ErrorKind::NotFound)),
                Plain::CouldNotStart,
            ),
            (
                WorkerError::Stopped {
                    status: None,
                    last_line: "x".into(),
                },
                Plain::CouldNotStart,
            ),
            (
                WorkerError::Failed("ggml said no".into()),
                Plain::CouldNotTranscribe,
            ),
            (WorkerError::Misuse("a job too long"), Plain::Misused),
        ];
        for (error, plain) in cases {
            assert_eq!(error.plain(), plain, "{error}");
        }
    }
}
