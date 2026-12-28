//! The job loop (design 5, 6, 11). A reader thread reads the channel and hands each frame to the loop, which runs
//! the engine. The reader never stops reading: a `cancel` sets its job's [`Cancel`] on the reader thread itself, so
//! it reaches a running engine at once, however much of the next job's audio comes first. Jobs run one at a time, in
//! the order they began. Each closed segment (a `cut`, or `finish` for the audio not cut yet) is run as it closes and
//! answered in order; `finish` ends the job with `done`.
//!
//! Memory is bounded by the caps of design 6, not by the socket. Every audio frame is charged its samples and
//! [`FRAME_CHARGE`] from the moment the reader reads it until the loop has run or dropped it; every control frame its
//! [`ToWorker::charge`] until the loop takes it, a `begin` until its job ends. A job past [`MAX_JOB_SAMPLES`], more
//! held in all than [`MAX_HELD_SAMPLES`], more than [`MAX_LOADS_WAITING`] loads waiting, or audio for any job but
//! the newest is a protocol break. The service's `Checker` refuses to send past the caps, counting everything until
//! the reply comes. That is never less than here, but for a job the worker ended early: the frames the service sent
//! for it before reading the reply, at most one job's cap, which the worker's held cap ([`Limits`]) leaves room for.

use std::collections::HashMap;
use std::fmt;
use std::fs::File;
use std::io::{self, Write};
use std::os::fd::OwnedFd;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex, PoisonError};

pub use earful_engine_ipc::audio::{
    CONTROL_CHARGE, FRAME_CHARGE, MAX_HELD_SAMPLES, MAX_JOB_SAMPLES, MAX_LOADS_WAITING,
};
use earful_engine_ipc::fd::{Channel, Incoming, ReceiveError};
use earful_engine_ipc::frame::{FrameError, Kind, write_frame};
use earful_engine_ipc::message::{Begin, MAX_MESSAGE, Mode, Piece, Ready, Segment, Span};
use earful_engine_ipc::{Audio, FromWorker, ToWorker};

use crate::{Cancel, Engine, Outcome, RunError};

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

/// The audio caps, in charged samples; tests set smaller ones.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// The most one job may have.
    pub job: u64,
    /// The most held at once, over every job the loop has not ended and the frames it has not taken.
    pub held: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            job: MAX_JOB_SAMPLES,
            // A job's slack over the service's cap: when the worker ends a job early (`failed`, or `cancelled` at
            // the token), the `Checker` frees all of it at the reply, but the frames the service sent for it before
            // reading the reply wait here until the loop drops them. Only the loop's current job ends early, and its
            // late frames all come before the next `begin`, so they are at most one job's cap.
            held: MAX_HELD_SAMPLES + MAX_JOB_SAMPLES,
        }
    }
}

/// What the reader thread and the loop share.
#[derive(Default)]
struct Shared {
    /// The cancel token of each job the reader has seen begin and the loop has not ended.
    cancels: Mutex<HashMap<u64, Arc<Cancel>>>,
    /// Charged samples read and not yet run, dropped or taken, and the loads read and not yet taken.
    held: AtomicU64,
    loads: AtomicUsize,
    /// Set when the reader has read its last frame: a job cancelled then ends without a reply.
    stopping: AtomicBool,
}

impl Shared {
    fn release(&self, charge: u64) {
        self.held.fetch_sub(charge, Ordering::SeqCst);
    }

    /// The reader's last frame: cancel every job, so a running engine stops at its next step.
    fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        for cancel in lock(&self.cancels).values() {
            cancel.cancel();
        }
    }
}

/// What the reader thread hands the loop.
enum Inbound {
    /// A control frame, its descriptor and its charge.
    Message(ToWorker, Option<OwnedFd>, u64),
    /// An audio frame and its charge.
    Audio(Audio, u64),
    /// The channel ended cleanly between frames.
    Closed,
    Failed(ReceiveError),
    /// A frame past a cap, or audio for a job that is not the newest.
    Broken(String),
}

/// Sends `ready`, then serves jobs on `socket` until `shutdown` or the end of the channel.
pub fn serve<E: Engine + ?Sized>(
    socket: OwnedFd,
    engine: &mut E,
    ready: Ready,
) -> Result<(), Error> {
    serve_with(socket, engine, ready, Limits::default())
}

/// [`serve`] with other caps.
pub fn serve_with<E: Engine + ?Sized>(
    socket: OwnedFd,
    engine: &mut E,
    ready: Ready,
    limits: Limits,
) -> Result<(), Error> {
    let writer = File::from(socket.try_clone().map_err(Error::Write)?);
    let mut out = Replies(writer);
    out.send(&FromWorker::Ready(ready))?;
    let shared = Arc::new(Shared::default());
    let (tx, rx) = channel();
    std::thread::Builder::new()
        .name("earful-transcribe-reader".into())
        .spawn({
            let shared = Arc::clone(&shared);
            move || read(Channel::new(socket), &shared, limits, &tx)
        })
        .map_err(Error::Write)?;
    Loop {
        engine,
        out,
        shared,
        job: None,
        last_job: None,
    }
    .run(&rx)
}

/// What a `begin` holds while its job runs: its charge less the `finish` and `cancel` it covers, which are charged
/// when they come.
fn begin_held(message: &ToWorker) -> u64 {
    message.charge() - 2 * CONTROL_CHARGE
}

/// The reader thread: every frame to the loop, each `cancel` to its job's token first, and each frame charged
/// against the caps.
fn read(mut channel: Channel<OwnedFd>, shared: &Shared, limits: Limits, tx: &Sender<Inbound>) {
    // The newest job and its charge, as the service counts it: only it may get audio and cuts (design 6).
    let mut newest: Option<(u64, u64)> = None;
    let charge = |job: Option<u64>, per_job: u64, held: u64, newest: &mut Option<(u64, u64)>| {
        let all = shared.held.fetch_add(held, Ordering::SeqCst) + held;
        if let Some(job) = job {
            match newest {
                Some((id, charged)) if *id == job => {
                    *charged += per_job;
                    if *charged > limits.job {
                        return Err(format!("more than a job may have, in job {job}"));
                    }
                }
                _ => return Err(format!("a frame for job {job}, which is not the newest")),
            }
        }
        if all > limits.held {
            return Err("more than the worker holds".into());
        }
        Ok(held)
    };
    loop {
        let inbound = match channel.receive() {
            Ok(Incoming::Control(message, fd)) => {
                let charged = match &message {
                    ToWorker::Begin(begin) => {
                        lock(&shared.cancels).insert(begin.job, Arc::new(Cancel::new()));
                        newest = Some((begin.job, 0));
                        charge(
                            Some(begin.job),
                            message.charge(),
                            begin_held(&message),
                            &mut newest,
                        )
                    }
                    ToWorker::Cancel { job } => {
                        if let Some(cancel) = lock(&shared.cancels).get(job) {
                            cancel.cancel();
                        }
                        charge(None, 0, message.charge(), &mut newest)
                    }
                    ToWorker::Cut(cut) => charge(
                        Some(cut.job),
                        message.charge(),
                        message.charge(),
                        &mut newest,
                    ),
                    ToWorker::Load(_) => {
                        if shared.loads.fetch_add(1, Ordering::SeqCst) >= MAX_LOADS_WAITING {
                            Err("more loads waiting than the worker holds".into())
                        } else {
                            Ok(0)
                        }
                    }
                    ToWorker::Finish { .. } | ToWorker::Shutdown {} => {
                        charge(None, 0, message.charge(), &mut newest)
                    }
                };
                match charged {
                    Ok(charged) => Inbound::Message(message, fd, charged),
                    Err(e) => Inbound::Broken(e),
                }
            }
            Ok(Incoming::Audio(audio)) => {
                let held = audio.samples.len() as u64 + FRAME_CHARGE;
                match charge(Some(audio.job), held, held, &mut newest) {
                    Ok(held) => Inbound::Audio(audio, held),
                    Err(e) => Inbound::Broken(e),
                }
            }
            Err(ReceiveError::Frame(FrameError::Closed)) => Inbound::Closed,
            Err(e) => Inbound::Failed(e),
        };
        let last = matches!(
            inbound,
            Inbound::Closed
                | Inbound::Failed(_)
                | Inbound::Broken(_)
                | Inbound::Message(ToWorker::Shutdown {}, _, _)
        );
        if last {
            shared.stop();
        }
        // The loop has stopped when the send fails; so does the reader.
        if tx.send(inbound).is_err() || last {
            return;
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The replies, each frame written whole, with plain `write` through a `File`: a `UnixStream` writes with `send`,
/// which the system call filter refuses with every other way to send on a socket (design 2a).
struct Replies(File);

impl Replies {
    fn send(&mut self, reply: &FromWorker) -> Result<(), Error> {
        write_frame(&mut self.0, Kind::Reply, &reply.to_body()).map_err(|e| match e {
            FrameError::Io(e) => Error::Write(e),
            e => Error::Write(io::Error::other(e.to_string())),
        })?;
        self.0.flush().map_err(Error::Write)
    }
}

/// An audio frame not cut yet: its sequence number, where it ends in the open audio, and its charge.
struct Frame {
    seq: u32,
    end: usize,
    charge: u64,
}

/// The job being fed.
struct Job {
    begin: Begin,
    /// What its begin holds until the job ends.
    charge: u64,
    cancel: Arc<Cancel>,
    next_seq: u32,
    /// The audio not cut yet, the job's sample where it starts, and its frames.
    open: Vec<i16>,
    open_start: u64,
    frames: Vec<Frame>,
    /// Ended with `done`, `failed` or `cancelled`: what the service still sends for it is dropped.
    ended: bool,
}

struct Loop<'a, E: Engine + ?Sized> {
    engine: &'a mut E,
    out: Replies,
    shared: Arc<Shared>,
    job: Option<Job>,
    last_job: Option<u64>,
}

fn protocol(what: impl Into<String>) -> Error {
    Error::Protocol(what.into())
}

impl<E: Engine + ?Sized> Loop<'_, E> {
    fn run(mut self, rx: &Receiver<Inbound>) -> Result<(), Error> {
        loop {
            // The reader ends only after its last frame, so a closed queue is the same end.
            let Ok(inbound) = rx.recv() else {
                return Ok(());
            };
            match inbound {
                Inbound::Closed => return Ok(()),
                Inbound::Failed(e) => return Err(Error::Receive(e)),
                Inbound::Broken(e) => return Err(Error::Protocol(e)),
                Inbound::Audio(audio, charge) => self.audio(audio, charge)?,
                Inbound::Message(ToWorker::Shutdown {}, _, _) => {
                    self.engine.shutdown();
                    return Ok(());
                }
                Inbound::Message(message, fd, charge) => self.message(message, fd, charge)?,
            }
        }
    }

    /// A control frame, which the loop now holds: its charge is released, but for a `begin`'s.
    fn message(
        &mut self,
        message: ToWorker,
        fd: Option<OwnedFd>,
        charge: u64,
    ) -> Result<(), Error> {
        if matches!(message, ToWorker::Load(_)) {
            self.shared.loads.fetch_sub(1, Ordering::SeqCst);
        }
        if !matches!(message, ToWorker::Begin(_)) {
            self.shared.release(charge);
        }
        match message {
            // Handled by the loop.
            ToWorker::Shutdown {} => {}
            ToWorker::Load(load) => {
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
            ToWorker::Begin(begin) => self.begin(begin, charge)?,
            ToWorker::Cut(cut) => {
                if let Some(job) = self.feeding(cut.job)? {
                    let at = job
                        .frames
                        .iter()
                        .position(|f| f.seq == cut.seq)
                        .ok_or_else(|| protocol("a cut at a frame not sent since the last cut"))?;
                    self.close(at)?;
                }
            }
            ToWorker::Finish { job } => {
                if let Some(job) = self.feeding(job)? {
                    if let Some(last) = job.frames.len().checked_sub(1) {
                        self.close(last)?;
                    }
                    if let Some(job) = self.job.as_ref().filter(|j| !j.ended) {
                        let id = job.begin.job;
                        self.end(Some(FromWorker::Done { job: id }))?;
                    }
                }
            }
            ToWorker::Cancel { job } => {
                // A cancel for a job that has ended or never began changes nothing.
                if self
                    .job
                    .as_ref()
                    .is_some_and(|j| j.begin.job == job && !j.ended)
                {
                    self.end(Some(FromWorker::Cancelled { job }))?;
                }
            }
        }
        Ok(())
    }

    /// A new job: only once the one before it got `finish` or `cancel` (or ended with `failed`), as design 6 and
    /// the service's `Checker` say.
    fn begin(&mut self, begin: Begin, charge: u64) -> Result<(), Error> {
        if self.job.as_ref().is_some_and(|j| !j.ended) {
            return Err(protocol(
                "a job began before the last one got finish or cancel",
            ));
        }
        if self.last_job.is_some_and(|last| begin.job <= last) {
            return Err(protocol("job ids must grow"));
        }
        self.last_job = Some(begin.job);
        let cancel = lock(&self.shared.cancels)
            .get(&begin.job)
            .cloned()
            .unwrap_or_default();
        let id = begin.job;
        let mode = begin.mode;
        self.job = Some(Job {
            begin,
            charge,
            cancel,
            next_seq: 0,
            open: Vec::new(),
            open_start: 0,
            frames: Vec::new(),
            ended: false,
        });
        if mode != Mode::Whole {
            self.end(Some(FromWorker::Failed {
                job: id,
                message: "a job mode this worker does not know".into(),
            }))?;
        }
        Ok(())
    }

    fn audio(&mut self, audio: Audio, charge: u64) -> Result<(), Error> {
        let job = match self.feeding(audio.job) {
            Ok(Some(job)) => job,
            Ok(None) => {
                self.shared.release(charge);
                return Ok(());
            }
            Err(e) => return Err(e),
        };
        if audio.seq != job.next_seq {
            return Err(protocol("audio out of order"));
        }
        job.next_seq = job
            .next_seq
            .checked_add(1)
            .ok_or_else(|| protocol("too many audio frames"))?;
        job.open.extend_from_slice(&audio.samples);
        job.frames.push(Frame {
            seq: audio.seq,
            end: job.open.len(),
            charge,
        });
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
        let Frame { seq, end, .. } = job.frames[at];
        let audio: Vec<i16> = if at + 1 == job.frames.len() {
            std::mem::take(&mut job.open)
        } else {
            job.open.drain(..end).collect()
        };
        let charge: u64 = job.frames.drain(..=at).map(|f| f.charge).sum();
        for frame in &mut job.frames {
            frame.end -= end;
        }
        let start = job.open_start;
        job.open_start += end as u64;
        let id = job.begin.job;
        let result = if job.cancel.is_cancelled() {
            Err(RunError::Cancelled)
        } else {
            self.engine.run(&job.begin, &audio, &job.cancel)
        };
        let len = audio.len() as u64;
        drop(audio);
        self.shared.release(charge);
        match result {
            Ok(Outcome::Speech { span, pieces }) => {
                let place = |s: u64, e: u64| {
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
            Err(RunError::Failed(message)) => self.end(Some(FromWorker::Failed {
                job: id,
                message: clean(&message),
            })),
            // Cancelled because the reader stopped: no cancel to answer, and the loop ends next.
            Err(RunError::Cancelled) if self.shared.stopping.load(Ordering::SeqCst) => {
                self.end(None)
            }
            Err(RunError::Cancelled) => self.end(Some(FromWorker::Cancelled { job: id })),
        }
    }

    /// Ends the job, freeing its audio and its begin's charge, with `reply` if there is one.
    fn end(&mut self, reply: Option<FromWorker>) -> Result<(), Error> {
        if let Some(job) = self.job.as_mut() {
            job.ended = true;
            job.open = Vec::new();
            let charge: u64 = job.frames.drain(..).map(|f| f.charge).sum::<u64>()
                + std::mem::take(&mut job.charge);
            self.shared.release(charge);
            lock(&self.shared.cancels).remove(&job.begin.job);
        }
        match reply {
            Some(reply) => self.out.send(&reply),
            None => Ok(()),
        }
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
