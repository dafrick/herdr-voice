//! The job loop (design 5, 6, 11). A reader thread reads the channel and hands each frame to the loop, which runs
//! the engine; a `cancel` sets its job's [`Cancel`] on the reader thread itself, so it reaches a running engine at
//! once. Jobs run one at a time, in the order they began. Each closed segment (a `cut`, or `finish` for the audio
//! not cut yet) is run as it closes and answered in order; `finish` ends the job with `done`.

use std::collections::HashMap;
use std::fmt;
use std::io::{self, Write};
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixStream;
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::sync::{Arc, Mutex, PoisonError};

use earful_engine_ipc::fd::{Channel, Incoming, ReceiveError};
use earful_engine_ipc::frame::{FrameError, Kind, write_frame};
use earful_engine_ipc::message::{Begin, MAX_MESSAGE, Mode, Piece, Ready, Segment, Span};
use earful_engine_ipc::{Audio, FromWorker, ToWorker};

use crate::{Cancel, Engine, Outcome, RunError};

/// Frames the reader thread holds for the loop. Audio frames are at most 1 MiB, so this bounds the worker's queue
/// to a few MiB and pushes back on the service, whose writes then wait (design 5). A `cancel` still reaches a
/// running job while the queue has room; past that the service's deadline kills the worker (design 10).
const QUEUE: usize = 4;

/// Why the worker stopped other than by `shutdown` or a closed channel: the service broke the protocol, which is a
/// bug in the service, so the worker exits (design 5).
#[derive(Debug)]
pub enum Error {
    Receive(ReceiveError),
    Protocol(String),
    Write(io::Error),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Receive(e) => write!(f, "reading from the service: {e}"),
            Error::Protocol(e) => write!(f, "the service broke the protocol: {e}"),
            Error::Write(e) => write!(f, "writing to the service: {e}"),
        }
    }
}

impl std::error::Error for Error {}

/// The cancel token of each job the reader has seen begin and the loop has not ended.
type Cancels = Arc<Mutex<HashMap<u64, Arc<Cancel>>>>;

/// What the reader thread hands the loop.
enum Inbound {
    Message(ToWorker, Option<OwnedFd>),
    Audio(Audio),
    /// The channel ended cleanly between frames.
    Closed,
    Failed(ReceiveError),
}

/// Sends `ready`, then serves jobs on `socket` until `shutdown` or the end of the channel.
pub fn serve<E: Engine + ?Sized>(
    socket: OwnedFd,
    engine: &mut E,
    ready: Ready,
) -> Result<(), Error> {
    let writer = UnixStream::from(socket.try_clone().map_err(Error::Write)?);
    let mut out = Replies(writer);
    out.send(&FromWorker::Ready(ready))?;
    let cancels = Cancels::default();
    let (tx, rx) = sync_channel(QUEUE);
    std::thread::Builder::new()
        .name("earful-transcribe-reader".into())
        .spawn({
            let cancels = Arc::clone(&cancels);
            move || read(Channel::new(socket), &cancels, &tx)
        })
        .map_err(Error::Write)?;
    Loop {
        engine,
        out,
        cancels,
        job: None,
        last_job: None,
    }
    .run(&rx)
}

/// The reader thread: every frame to the loop, and each `cancel` to its job's token first.
fn read(mut channel: Channel<OwnedFd>, cancels: &Cancels, tx: &SyncSender<Inbound>) {
    loop {
        let inbound = match channel.receive() {
            Ok(Incoming::Control(message, fd)) => {
                match &message {
                    ToWorker::Begin(begin) => {
                        lock(cancels).insert(begin.job, Arc::new(Cancel::new()));
                    }
                    ToWorker::Cancel { job } => {
                        if let Some(cancel) = lock(cancels).get(job) {
                            cancel.cancel();
                        }
                    }
                    _ => {}
                }
                Inbound::Message(message, fd)
            }
            Ok(Incoming::Audio(audio)) => Inbound::Audio(audio),
            Err(ReceiveError::Frame(FrameError::Closed)) => Inbound::Closed,
            Err(e) => Inbound::Failed(e),
        };
        let last = matches!(
            inbound,
            Inbound::Closed | Inbound::Failed(_) | Inbound::Message(ToWorker::Shutdown {}, _)
        );
        // The loop has stopped when the send fails; so does the reader.
        if tx.send(inbound).is_err() || last {
            return;
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The replies, each frame written whole.
struct Replies(UnixStream);

impl Replies {
    fn send(&mut self, reply: &FromWorker) -> Result<(), Error> {
        write_frame(&mut self.0, Kind::Reply, &reply.to_body()).map_err(|e| match e {
            FrameError::Io(e) => Error::Write(e),
            e => Error::Write(io::Error::other(e.to_string())),
        })?;
        self.0.flush().map_err(Error::Write)
    }
}

/// The job being fed.
struct Job {
    begin: Begin,
    cancel: Arc<Cancel>,
    next_seq: u32,
    /// The audio not cut yet, the job's sample where it starts, and where each of its frames ends in it.
    open: Vec<i16>,
    open_start: u64,
    frames: Vec<(u32, usize)>,
    /// Ended with `done`, `failed` or `cancelled`: what the service still sends for it is dropped.
    ended: bool,
}

struct Loop<'a, E: Engine + ?Sized> {
    engine: &'a mut E,
    out: Replies,
    cancels: Cancels,
    job: Option<Job>,
    last_job: Option<u64>,
}

fn protocol(what: impl Into<String>) -> Error {
    Error::Protocol(what.into())
}

impl<E: Engine + ?Sized> Loop<'_, E> {
    fn run(mut self, rx: &Receiver<Inbound>) -> Result<(), Error> {
        loop {
            // The reader ends only after `Closed`, `Failed` or `shutdown`, so a closed queue is the same end.
            let Ok(inbound) = rx.recv() else {
                return Ok(());
            };
            match inbound {
                Inbound::Closed => return Ok(()),
                Inbound::Failed(e) => return Err(Error::Receive(e)),
                Inbound::Audio(audio) => self.audio(audio)?,
                Inbound::Message(ToWorker::Shutdown {}, _) => return Ok(()),
                Inbound::Message(ToWorker::Load(load), fd) => {
                    // The channel guarantees one descriptor with each load.
                    let fd = fd.ok_or_else(|| protocol("a load without its file"))?;
                    let reply = match self.engine.load(&load, fd) {
                        Ok(loaded) => FromWorker::Loaded(loaded),
                        Err(message) => FromWorker::LoadFailed {
                            role: load.role,
                            file: load.file,
                            message: clean(&message),
                        },
                    };
                    self.out.send(&reply)?;
                }
                Inbound::Message(ToWorker::Begin(begin), _) => self.begin(begin)?,
                Inbound::Message(ToWorker::Cut(cut), _) => {
                    if let Some(job) = self.feeding(cut.job)? {
                        let at = job
                            .frames
                            .iter()
                            .position(|&(seq, _)| seq == cut.seq)
                            .ok_or_else(|| {
                                protocol("a cut at a frame not sent since the last cut")
                            })?;
                        self.close(at)?;
                    }
                }
                Inbound::Message(ToWorker::Finish { job }, _) => {
                    if let Some(job) = self.feeding(job)? {
                        if let Some(last) = job.frames.len().checked_sub(1) {
                            self.close(last)?;
                        }
                        if let Some(job) = self.job.as_ref().filter(|j| !j.ended) {
                            let id = job.begin.job;
                            self.end(FromWorker::Done { job: id })?;
                        }
                    }
                }
                Inbound::Message(ToWorker::Cancel { job }, _) => {
                    // A cancel for a job that has ended or never began changes nothing.
                    if self
                        .job
                        .as_ref()
                        .is_some_and(|j| j.begin.job == job && !j.ended)
                    {
                        self.end(FromWorker::Cancelled { job })?;
                    }
                }
            }
        }
    }

    fn begin(&mut self, begin: Begin) -> Result<(), Error> {
        if self.job.as_ref().is_some_and(|j| !j.ended) {
            return Err(protocol("a job began before the last one ended"));
        }
        if self.last_job.is_some_and(|last| begin.job <= last) {
            return Err(protocol("job ids must grow"));
        }
        self.last_job = Some(begin.job);
        let cancel = lock(&self.cancels)
            .get(&begin.job)
            .cloned()
            .unwrap_or_default();
        let id = begin.job;
        let mode = begin.mode;
        self.job = Some(Job {
            begin,
            cancel,
            next_seq: 0,
            open: Vec::new(),
            open_start: 0,
            frames: Vec::new(),
            ended: false,
        });
        if mode != Mode::Whole {
            self.end(FromWorker::Failed {
                job: id,
                message: "a job mode this worker does not know".into(),
            })?;
        }
        Ok(())
    }

    fn audio(&mut self, audio: Audio) -> Result<(), Error> {
        let Some(job) = self.feeding(audio.job)? else {
            return Ok(());
        };
        if audio.seq != job.next_seq {
            return Err(protocol("audio out of order"));
        }
        job.next_seq = job
            .next_seq
            .checked_add(1)
            .ok_or_else(|| protocol("too many audio frames"))?;
        job.open.extend_from_slice(&audio.samples);
        job.frames.push((audio.seq, job.open.len()));
        Ok(())
    }

    /// The job `id` if it is being fed; `None` when it has ended (what comes for it is dropped). A job that never
    /// began is a protocol error.
    fn feeding(&mut self, id: u64) -> Result<Option<&mut Job>, Error> {
        match self.job.as_mut() {
            Some(job) if job.begin.job == id => Ok((!job.ended).then_some(job)),
            _ => Err(protocol(format!("a frame for job {id}, which never began"))),
        }
    }

    /// Runs the open audio up to the end of frame `frames[at]` as one closed segment, and answers it.
    fn close(&mut self, at: usize) -> Result<(), Error> {
        let Some(job) = self.job.as_mut() else {
            return Ok(());
        };
        let (seq, end) = job.frames[at];
        let audio: Vec<i16> = job.open.drain(..end).collect();
        job.frames.drain(..=at);
        for frame in &mut job.frames {
            frame.1 -= end;
        }
        let start = job.open_start;
        job.open_start += end as u64;
        let id = job.begin.job;
        let result = if job.cancel.is_cancelled() {
            Err(RunError::Cancelled)
        } else {
            self.engine.run(&job.begin, &audio, &job.cancel)
        };
        match result {
            Ok(Outcome::Speech { span, pieces }) => {
                let place = |s: u64, e: u64| {
                    let len = audio.len() as u64;
                    let (s, e) = (s.min(len), e.min(len));
                    (start + s, start + e.max(s))
                };
                let (s, e) = place(span.start, span.end);
                let pieces = pieces
                    .into_iter()
                    .map(|p| {
                        let (s, e) = place(p.start, p.end);
                        Piece {
                            text: p.text,
                            start: s,
                            end: e,
                        }
                    })
                    .collect();
                self.out.send(&FromWorker::Segment(Segment {
                    job: id,
                    seq,
                    span: Span { start: s, end: e },
                    pieces,
                }))
            }
            Ok(Outcome::NoSpeech) => self.out.send(&FromWorker::NoSpeech { job: id, seq }),
            Err(RunError::Failed(message)) => self.end(FromWorker::Failed {
                job: id,
                message: clean(&message),
            }),
            Err(RunError::Cancelled) => self.end(FromWorker::Cancelled { job: id }),
        }
    }

    /// Ends the job with `reply`.
    fn end(&mut self, reply: FromWorker) -> Result<(), Error> {
        if let Some(job) = self.job.as_mut() {
            job.ended = true;
            job.open = Vec::new();
            job.frames.clear();
            lock(&self.cancels).remove(&job.begin.job);
        }
        self.out.send(&reply)
    }
}

/// A message the service may log and show: control characters, line and paragraph separators and bidirectional
/// marks (the characters `earful-engine-ipc` refuses in a message) become spaces, and it is cut to the limit.
fn clean(message: &str) -> String {
    let reorders = |c: char| matches!(c, '\u{2028}' | '\u{2029}' | '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
    let mut out = String::new();
    for c in message.chars() {
        let c = if c.is_control() || reorders(c) {
            ' '
        } else {
            c
        };
        if out.len() + c.len_utf8() > MAX_MESSAGE {
            break;
        }
        out.push(c);
    }
    out
}

#[cfg(test)]
mod tests;
