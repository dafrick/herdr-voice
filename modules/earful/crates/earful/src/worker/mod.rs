//! The client of the speech engine worker, `earful-transcribe` (isolate-speech-engine design 2, 5, 7, 10; ADR 0024):
//! the service starts the worker, sends it models and audio over a socket pair, and checks every reply, since the
//! worker is the process a hostile model may control.
//!
//! - [`Supervisor`]: the one long-lived thread every worker is started from, since the worker's death signal fires
//!   when the thread that started it ends (design 2, step 3);
//! - [`Worker`]: one running worker: its `ready` and version check, loads with the model's open file, jobs, cancel
//!   and `shutdown`, with a reader and a writer thread and bounded channels between them and the caller, and a write
//!   timeout (design 5);
//! - [`stderr`]: the worker's stderr, cut, rate-limited and cleaned before it is logged.
//!
//! Crashes, deadlines, restarts and the choice of build come later (tasks 4.2, 4.3); this is what they build on.

pub mod stderr;

use std::ffi::OsString;
use std::io;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use earful_engine_ipc::audio::MAX_SAMPLES;
use earful_engine_ipc::fd::send_load;
use earful_engine_ipc::frame::{Kind, Reader, read_frame, write_frame};
use earful_engine_ipc::message::{Begin, FileKey, Load, Loaded, Ready, Role};
use earful_engine_ipc::{Audio, Checker, FromWorker, ToWorker, Violation};

use crate::transcribe::{CancelToken, FileId, OpenModel};

/// How long the worker has to take in a frame, and to exit after `shutdown`, before it counts as hung and is
/// killed (design 10's grace).
pub const GRACE: Duration = Duration::from_secs(5);

/// How many replies, or frames to write, wait between a thread and the caller.
const QUEUE: usize = 64;

/// How often a caller waiting for a reply looks at its job's cancel token.
const CANCEL_POLL: Duration = Duration::from_millis(10);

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
    /// More arguments after `--models` (a test-mode worker's `--test-script <file>`).
    pub args: Vec<OsString>,
    /// The Earful version the worker must report: the service's own.
    pub version: String,
    /// Whether this worker may send `stats` (one started for tests or measurements).
    pub stats: bool,
    /// The grace of design 10: the write timeout, and the wait for its exit after `shutdown`.
    pub grace: Duration,
    /// Where its stderr's lines go, cleaned.
    pub stderr: stderr::Sink,
}

/// Why a worker could not do what was asked. After [`WorkerError::Start`], [`WorkerError::Violation`] and
/// [`WorkerError::Write`] the worker was killed and is no longer usable; after the others it still is.
#[derive(Debug)]
pub enum WorkerError {
    /// It could not be started.
    Start(io::Error),
    /// A reply broke the protocol (design 5), including a worker of another version and the end of the channel.
    Violation(Violation),
    /// A frame could not be written in time, or at all.
    Write(io::Error),
    /// The model file changed while the worker loaded it (design 7).
    Changed,
    /// The worker could not load the model: its message.
    LoadFailed(String),
    /// The job failed in the engine: its message.
    Failed(String),
    /// The job was cancelled.
    Cancelled,
}

impl std::fmt::Display for WorkerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            WorkerError::Start(e) => write!(f, "the speech engine could not start: {e}"),
            WorkerError::Violation(v) => write!(f, "the speech engine stopped: {v}"),
            WorkerError::Write(e) => write!(f, "the speech engine stopped: {e}"),
            WorkerError::Changed => f.write_str("the model file changed while it was loading"),
            WorkerError::LoadFailed(m) | WorkerError::Failed(m) => f.write_str(m),
            WorkerError::Cancelled => f.write_str("cancelled"),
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
    out: Option<SyncSender<Out>>,
    grace: Duration,
    next_job: u64,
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
            .current_dir("/")
            .stdin(Stdio::from(OwnedFd::from(theirs)))
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let mut child = supervisor.spawn(command).map_err(WorkerError::Start)?;
        if let Some(err) = child.stderr.take() {
            let sink = spawn.stderr;
            let _ = std::thread::Builder::new()
                .name("earful-worker-stderr".into())
                .spawn(move || stderr::forward(err, sink));
        }
        let checker = Arc::new(Mutex::new(Checker::new(&spawn.version, spawn.stats)));
        let (events_tx, events) = mpsc::sync_channel(QUEUE);
        let started = Self::threads(&socket, &checker, events_tx, spawn.grace);
        let mut worker = Worker {
            child,
            ready: placeholder_ready(),
            checker,
            events,
            out: None,
            grace: spawn.grace,
            next_job: 1,
            _supervisor: supervisor.clone(),
        };
        match started {
            Ok(out) => worker.out = Some(out),
            Err(e) => return Err(worker.fail(WorkerError::Start(e))),
        }
        match worker.next(None)? {
            FromWorker::Ready(ready) => worker.ready = ready,
            _ => return Err(worker.fail(WorkerError::Violation(Violation::NotReady))),
        }
        Ok(worker)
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
                                .map_err(|e| io::Error::other(e.to_string()))
                        }
                        Out::Load(load, file) => send_load(&socket, &load, file.as_fd()),
                        Out::Audio(body) => write_frame(&mut socket, Kind::Audio, &body)
                            .map_err(|e| io::Error::other(e.to_string())),
                    };
                    if let Err(e) = written {
                        let _ = events.send(Event::WriteFailed(e));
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

    /// Kills the worker and waits for it, then returns `error`.
    fn fail(&mut self, error: WorkerError) -> WorkerError {
        let _ = self.child.kill();
        let _ = self.child.wait();
        error
    }

    fn checker(&self) -> std::sync::MutexGuard<'_, Checker> {
        self.checker.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn send(&mut self, frame: Out) -> Result<(), WorkerError> {
        let sent = self.out.as_ref().is_some_and(|out| out.send(frame).is_ok());
        if sent {
            Ok(())
        } else {
            Err(self.fail(WorkerError::Write(io::Error::other(
                "the writer thread has ended",
            ))))
        }
    }

    /// The next reply; while it waits, a set `cancel` sends `cancel` for `job` once.
    fn next(&mut self, mut cancel: Option<(&CancelToken, u64)>) -> Result<FromWorker, WorkerError> {
        loop {
            let event = if cancel.is_some() {
                match self.events.recv_timeout(CANCEL_POLL) {
                    Ok(event) => event,
                    Err(RecvTimeoutError::Timeout) => {
                        if let Some((token, job)) = cancel
                            && token.is_cancelled()
                        {
                            cancel = None;
                            self.checker()
                                .sent_cancel(job)
                                .map_err(|e| WorkerError::Write(io::Error::other(e.0)))?;
                            self.send(Out::Message(ToWorker::Cancel { job }))?;
                        }
                        continue;
                    }
                    Err(RecvTimeoutError::Disconnected) => {
                        return Err(self.fail(WorkerError::Violation(Violation::NotReady)));
                    }
                }
            } else {
                match self.events.recv() {
                    Ok(event) => event,
                    Err(_) => return Err(self.fail(WorkerError::Violation(Violation::NotReady))),
                }
            };
            return match event {
                Event::Reply(Ok(reply)) => Ok(reply),
                Event::Reply(Err(violation)) => Err(self.fail(WorkerError::Violation(violation))),
                Event::WriteFailed(e) => Err(self.fail(WorkerError::Write(e))),
            };
        }
    }

    /// Loads `model` for `role` on `device` with `threads` threads, sending its open file, and checks after the load
    /// that the file is unchanged (design 7).
    pub fn load(
        &mut self,
        role: Role,
        model: &OpenModel,
        device: Option<u32>,
        threads: u32,
    ) -> Result<Loaded, WorkerError> {
        let file = key(model.id());
        let fd = model.try_clone_fd().map_err(WorkerError::Write)?;
        self.checker()
            .sent_load(role, file, device)
            .map_err(|e| WorkerError::Write(io::Error::other(e.0)))?;
        let load = ToWorker::Load(Load {
            role,
            file,
            device,
            threads,
        });
        self.send(Out::Load(load, fd))?;
        let reply = self.next(None)?;
        match reply {
            FromWorker::Loaded(loaded) if model.unchanged() => Ok(loaded),
            FromWorker::Loaded(_) => Err(WorkerError::Changed),
            FromWorker::LoadFailed { message, .. } => Err(WorkerError::LoadFailed(message)),
            _ => Err(self.fail(WorkerError::Violation(Violation::UnexpectedLoad))),
        }
    }

    /// Runs one whole job on `samples` (16 kHz), with `begin`'s settings; its job id is the worker's next. A set
    /// `cancel` cancels it at the engine's next step.
    pub fn run(
        &mut self,
        mut begin: Begin,
        samples: &[i16],
        cancel: &CancelToken,
    ) -> Result<Vec<SegmentResult>, WorkerError> {
        let job = self.next_job;
        self.next_job += 1;
        begin.job = job;
        let misuse =
            |e: earful_engine_ipc::check::Misuse| WorkerError::Write(io::Error::other(e.0));
        self.checker().sent_begin(&begin).map_err(misuse)?;
        self.send(Out::Message(ToWorker::Begin(begin)))?;
        for (seq, chunk) in samples.chunks(MAX_SAMPLES).enumerate() {
            let seq = u32::try_from(seq).unwrap_or(u32::MAX);
            self.checker()
                .sent_audio(job, seq, chunk.len())
                .map_err(misuse)?;
            let body = Audio {
                job,
                seq,
                samples: chunk.to_vec(),
            }
            .encode()
            .map_err(|e| WorkerError::Write(io::Error::other(e.to_string())))?;
            self.send(Out::Audio(body))?;
        }
        self.checker().sent_finish(job).map_err(misuse)?;
        self.send(Out::Message(ToWorker::Finish { job }))?;
        let mut results = Vec::new();
        loop {
            match self.next(Some((cancel, job)))? {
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

    /// Sends `shutdown` and waits for the worker to exit, at most the grace; then kills it (design 10). Its exit
    /// status, and whether it had to be killed.
    pub fn shutdown(mut self) -> (io::Result<ExitStatus>, bool) {
        let _ = self.send(Out::Message(ToWorker::Shutdown {}));
        self.out = None;
        let deadline = Instant::now() + self.grace;
        loop {
            match self.child.try_wait() {
                Ok(Some(status)) => return (Ok(status), false),
                Ok(None) if Instant::now() < deadline => std::thread::sleep(CANCEL_POLL),
                Ok(None) => {
                    let _ = self.child.kill();
                    return (self.child.wait(), true);
                }
                Err(e) => return (Err(e), false),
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
        sandbox: earful_engine_ipc::message::Sandbox {
            confined: vec![],
            landlock_abi: None,
        },
    }
}
