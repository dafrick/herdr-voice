//! The service's check of every reply (design 5: trust runs one way). The worker is the process a hostile model may
//! control, so the service records what it sent and [`Checker::check`] refuses any reply that does not fit it: one
//! it did not ask for, out of order, times outside the audio, or more text and segments than speech produces.

use std::collections::VecDeque;
use std::fmt;
use std::io::Read;

use crate::MessageError;
use crate::audio::{
    FRAME_CHARGE, MAX_HELD_SAMPLES, MAX_JOB_SAMPLES, MAX_LOADS_WAITING, SAMPLE_RATE,
};
use crate::frame::{FrameError, Reader, read_frame};
use crate::message::{Backend, Begin, Cut, FileKey, FromWorker, IPC_VERSION, Role, ToWorker};

/// Characters of text per second of audio: about what fast speech produces. The transcript is a compromised
/// worker's only way out (design 4), so the bound is tight.
pub const CHARS_PER_SECOND: u64 = 25;
/// Characters allowed per job on top of [`CHARS_PER_SECOND`].
pub const CHARS_PER_JOB: u64 = 64;
/// Whisper segments per second of audio, and per job on top.
pub const SEGMENTS_PER_SECOND: u64 = 1;
pub const SEGMENTS_PER_JOB: u64 = 4;

/// A reply the service refuses. Each is treated as a crash: the worker is killed and the job fails (design 10).
#[derive(Debug)]
pub enum Violation {
    Frame(FrameError),
    Message(MessageError),
    /// A reply before `ready`, or a second `ready`.
    NotReady,
    AgainReady,
    /// A worker of another Earful version or IPC version.
    Version {
        version: String,
        ipc: u32,
    },
    /// A load reply for no load, or not for the oldest one waiting.
    UnexpectedLoad,
    /// A `loaded` that does not fit its load: on a GPU when the load named none, or a multilingual voice activity
    /// model.
    WrongLoaded,
    /// `stats` from a worker the service did not start for tests or measurements.
    Unasked,
    /// A reply for a job the service never began or that has ended.
    UnknownJob(u64),
    /// A reply for a job that is not the oldest one running, or for a segment that is not the next one closed.
    OutOfOrder,
    /// `done` before every closed segment has its reply, or before `finish`; `cancelled` without a cancel.
    Early,
    /// A span or segment time outside the closed segment's audio, or ending before it starts.
    OutsideAudio,
    TooMuchText,
    TooManySegments,
    /// A control character in the text (Whisper produces none; a terminal would act on them).
    ControlCharacter,
}

impl Violation {
    /// Whether this violation counts as a crash of a GPU worker, which moves Earful to the CPU (isolate-speech-engine
    /// design 9). A reply over the job's text or segment budget does not: a model that repeats itself does that on
    /// any backend, so the dictation ends without a retry on the CPU and `backend` stays as it is.
    pub fn is_gpu_crash(&self) -> bool {
        !matches!(self, Violation::TooMuchText | Violation::TooManySegments)
    }
}

impl fmt::Display for Violation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Violation::Frame(e) => write!(f, "{e}"),
            Violation::Message(e) => write!(f, "{e}"),
            Violation::NotReady => write!(f, "a reply before ready"),
            Violation::AgainReady => write!(f, "a second ready"),
            Violation::Version { version, ipc } => {
                write!(f, "a worker of version {version} (IPC {ipc})")
            }
            Violation::UnexpectedLoad => write!(f, "a load reply for no load waiting"),
            Violation::WrongLoaded => write!(f, "a loaded reply that does not fit its load"),
            Violation::Unasked => write!(f, "stats nobody asked for"),
            Violation::UnknownJob(job) => write!(f, "a reply for unknown job {job}"),
            Violation::OutOfOrder => write!(f, "a reply out of order"),
            Violation::Early => write!(f, "a job ended before its replies"),
            Violation::OutsideAudio => write!(f, "times outside the audio"),
            Violation::TooMuchText => write!(f, "more text than the audio can hold"),
            Violation::TooManySegments => write!(f, "more segments than the audio can hold"),
            Violation::ControlCharacter => write!(f, "a control character in the text"),
        }
    }
}

impl std::error::Error for Violation {}

/// A use of the checker that does not fit what was sent before: a bug in the service, not the worker.
#[derive(Debug, PartialEq, Eq)]
pub struct Misuse(pub &'static str);

#[derive(Debug)]
struct Closed {
    seq: u32,
    start: u64,
    end: u64,
    /// The charged samples of its frames ([`FRAME_CHARGE`]) and its cut, freed by its reply.
    charge: u64,
}

#[derive(Debug)]
struct Job {
    id: u64,
    /// The next audio frame's sequence number, and each frame's end and charge since the last cut.
    next_seq: u32,
    frames: VecDeque<(u32, u64, u64)>,
    /// Charged samples sent (its begin, audio and cuts), and those whose closed segment has its reply.
    charged: u64,
    freed: u64,
    /// Samples sent, and where the audio not cut yet starts.
    samples: u64,
    open_start: u64,
    /// Closed segments without a reply, oldest first.
    closed: VecDeque<Closed>,
    /// Samples of the closed segments answered so far, and the text and segments in their replies.
    answered: u64,
    chars: u64,
    segments: u64,
    finished: bool,
    cancelled: bool,
}

/// What the service sent, and the check of the worker's replies against it.
#[derive(Debug)]
pub struct Checker {
    version: String,
    stats: bool,
    ready: bool,
    /// Loads waiting for a reply: role, file and whether a GPU was named.
    loads: VecDeque<(Role, FileKey, bool)>,
    jobs: VecDeque<Job>,
    last_job: Option<u64>,
}

impl Checker {
    /// A checker for a worker that must report Earful `version`. Only a worker started for tests or measurements
    /// sends `stats` (`stats`); from any other it is a violation.
    pub fn new(version: &str, stats: bool) -> Self {
        Checker {
            version: version.to_owned(),
            stats,
            ready: false,
            loads: VecDeque::new(),
            jobs: VecDeque::new(),
            last_job: None,
        }
    }

    /// A load of `file` for `role`, onto `device` (`None`: the CPU).
    /// At most [`MAX_LOADS_WAITING`] wait for their reply.
    pub fn sent_load(
        &mut self,
        role: Role,
        file: FileKey,
        device: Option<u32>,
    ) -> Result<(), Misuse> {
        if self.loads.len() >= MAX_LOADS_WAITING {
            return Err(Misuse("more loads waiting than the worker holds"));
        }
        self.loads.push_back((role, file, device.is_some()));
        Ok(())
    }

    fn held(&self) -> u64 {
        self.jobs.iter().map(|j| j.charged - j.freed).sum()
    }

    /// A new job; ids only grow, and a job begins only after the one before it got `finish` or `cancel`
    /// (isolate-speech-engine design 6), though that one may still wait for its replies. Its charge
    /// ([`ToWorker::charge`]) counts until the job ends.
    pub fn sent_begin(&mut self, begin: &Begin) -> Result<(), Misuse> {
        let job = begin.job;
        let charge = ToWorker::Begin(begin.clone()).charge();
        if self.last_job.is_some_and(|last| job <= last) {
            return Err(Misuse("job ids must grow"));
        }
        if self
            .jobs
            .back()
            .is_some_and(|j| !j.finished && !j.cancelled)
        {
            return Err(Misuse(
                "a job began before the last one got finish or cancel",
            ));
        }
        if self.held() + charge > MAX_HELD_SAMPLES {
            return Err(Misuse("more than the worker holds"));
        }
        self.last_job = Some(job);
        self.jobs.push_back(Job {
            id: job,
            next_seq: 0,
            frames: VecDeque::new(),
            charged: charge,
            freed: 0,
            samples: 0,
            open_start: 0,
            closed: VecDeque::new(),
            answered: 0,
            chars: 0,
            segments: 0,
            finished: false,
            cancelled: false,
        });
        Ok(())
    }

    fn job_mut(&mut self, job: u64) -> Result<&mut Job, Misuse> {
        self.jobs
            .iter_mut()
            .find(|j| j.id == job)
            .ok_or(Misuse("no such job"))
    }

    /// An audio frame of `samples` samples, within [`MAX_JOB_SAMPLES`] for its job and [`MAX_HELD_SAMPLES`] in all.
    pub fn sent_audio(&mut self, job: u64, seq: u32, samples: usize) -> Result<(), Misuse> {
        let charge = samples as u64 + FRAME_CHARGE;
        let held = self.held();
        let j = self.job_mut(job)?;
        if j.finished || j.cancelled || seq != j.next_seq {
            return Err(Misuse("audio out of order or after finish or cancel"));
        }
        within(j, held, charge)?;
        j.next_seq = seq.checked_add(1).ok_or(Misuse("too many audio frames"))?;
        j.charged += charge;
        j.samples += samples as u64;
        let end = j.samples;
        j.frames.push_back((seq, end, charge));
        Ok(())
    }

    /// A cut after frame `seq`. Its charge ([`ToWorker::charge`]) counts until its segment's reply.
    pub fn sent_cut(&mut self, cut: &Cut) -> Result<(), Misuse> {
        let (job, seq) = (cut.job, cut.seq);
        let cut_charge = ToWorker::Cut(cut.clone()).charge();
        let held = self.held();
        let j = self.job_mut(job)?;
        if j.finished || j.cancelled {
            return Err(Misuse("cut after finish or cancel"));
        }
        let at = j
            .frames
            .iter()
            .position(|&(s, _, _)| s == seq)
            .ok_or(Misuse("cut at a frame not sent since the last cut"))?;
        within(j, held, cut_charge)?;
        j.charged += cut_charge;
        let end = j.frames[at].1;
        let charge = cut_charge + j.frames.drain(..=at).map(|f| f.2).sum::<u64>();
        j.closed.push_back(Closed {
            seq,
            start: j.open_start,
            end,
            charge,
        });
        j.open_start = end;
        Ok(())
    }

    /// No more audio: what is not cut yet, if anything, is the last closed segment. Its charge came with the begin.
    pub fn sent_finish(&mut self, job: u64) -> Result<(), Misuse> {
        let j = self.job_mut(job)?;
        if j.finished || j.cancelled {
            return Err(Misuse("finish twice or after cancel"));
        }
        if let Some(&(seq, end, _)) = j.frames.back() {
            let charge = j.frames.drain(..).map(|f| f.2).sum();
            j.closed.push_back(Closed {
                seq,
                start: j.open_start,
                end,
                charge,
            });
            j.open_start = end;
        }
        j.finished = true;
        Ok(())
    }

    /// At most one per job; its charge came with the begin.
    pub fn sent_cancel(&mut self, job: u64) -> Result<(), Misuse> {
        let j = self.job_mut(job)?;
        if j.cancelled {
            return Err(Misuse("cancel twice"));
        }
        j.cancelled = true;
        Ok(())
    }

    /// Whether a job is still waiting for replies.
    pub fn running(&self, job: u64) -> bool {
        self.jobs.iter().any(|j| j.id == job)
    }

    /// Reads one reply frame from `r` and checks it.
    pub fn read<R: Read>(&mut self, r: &mut R) -> Result<FromWorker, Violation> {
        let frame = read_frame(r, Reader::Service).map_err(Violation::Frame)?;
        self.check(&frame.body)
    }

    /// The reply in a reply frame's `body`, if it fits what was sent.
    pub fn check(&mut self, body: &[u8]) -> Result<FromWorker, Violation> {
        // The version first: a worker of another one may not send a `ready` this one can parse.
        if !self.ready
            && let Some((version, ipc)) = FromWorker::ready_identity(body)
            && (version != self.version || ipc != IPC_VERSION)
        {
            return Err(Violation::Version { version, ipc });
        }
        let reply = FromWorker::parse(body).map_err(Violation::Message)?;
        if !self.ready {
            let FromWorker::Ready(ready) = &reply else {
                return Err(Violation::NotReady);
            };
            if ready.version != self.version || ready.ipc != IPC_VERSION {
                return Err(Violation::Version {
                    version: ready.version.clone(),
                    ipc: ready.ipc,
                });
            }
            self.ready = true;
            return Ok(reply);
        }
        match &reply {
            FromWorker::Ready(_) => return Err(Violation::AgainReady),
            FromWorker::Loaded(loaded) => {
                let gpu = self.load_answered(loaded.role, loaded.file)?;
                // A load onto a GPU may fall back to the CPU (design 8); one onto the CPU stays there.
                if (loaded.backend == Backend::Vulkan && !gpu)
                    || (loaded.role == Role::Vad && loaded.multilingual)
                {
                    return Err(Violation::WrongLoaded);
                }
            }
            FromWorker::LoadFailed { role, file, .. } => {
                self.load_answered(*role, *file)?;
            }
            FromWorker::Segment(segment) => {
                let j = self.front(segment.job)?;
                let closed = j.closed.front().ok_or(Violation::OutOfOrder)?;
                if closed.seq != segment.seq {
                    return Err(Violation::OutOfOrder);
                }
                let inside = |start: u64, end: u64| {
                    closed.start <= start && start <= end && end <= closed.end
                };
                if !inside(segment.span.start, segment.span.end)
                    || !segment.pieces.iter().all(|p| inside(p.start, p.end))
                {
                    return Err(Violation::OutsideAudio);
                }
                let answered = j.answered + (closed.end - closed.start);
                let mut chars = j.chars;
                for p in &segment.pieces {
                    if p.text.chars().any(char::is_control) {
                        return Err(Violation::ControlCharacter);
                    }
                    chars += p.text.chars().count() as u64;
                }
                if chars > CHARS_PER_JOB + (CHARS_PER_SECOND * answered).div_ceil(SAMPLE_RATE) {
                    return Err(Violation::TooMuchText);
                }
                let segments = j.segments + segment.pieces.len() as u64;
                if segments
                    > SEGMENTS_PER_JOB + (SEGMENTS_PER_SECOND * answered).div_ceil(SAMPLE_RATE)
                {
                    return Err(Violation::TooManySegments);
                }
                j.answered = answered;
                j.chars = chars;
                j.segments = segments;
                j.freed += closed.charge;
                j.closed.pop_front();
            }
            FromWorker::NoSpeech { job, seq } => {
                let j = self.front(*job)?;
                let closed = j.closed.front().ok_or(Violation::OutOfOrder)?;
                if closed.seq != *seq {
                    return Err(Violation::OutOfOrder);
                }
                j.answered += closed.end - closed.start;
                j.freed += closed.charge;
                j.closed.pop_front();
            }
            FromWorker::Done { job } => {
                let j = self.front(*job)?;
                if !j.finished || !j.closed.is_empty() {
                    return Err(Violation::Early);
                }
                self.jobs.pop_front();
            }
            FromWorker::Cancelled { job } => {
                if !self.front(*job)?.cancelled {
                    return Err(Violation::Early);
                }
                self.jobs.pop_front();
            }
            FromWorker::Failed { job, .. } => {
                self.front(*job)?;
                self.jobs.pop_front();
            }
            FromWorker::Stats(_) => {
                if !self.stats {
                    return Err(Violation::Unasked);
                }
            }
        }
        Ok(reply)
    }

    /// Takes the oldest load, which must be `role` and `file`; whether it named a GPU.
    fn load_answered(&mut self, role: Role, file: FileKey) -> Result<bool, Violation> {
        match self.loads.front() {
            Some(&(r, f, gpu)) if r == role && f == file => {
                self.loads.pop_front();
                Ok(gpu)
            }
            _ => Err(Violation::UnexpectedLoad),
        }
    }

    /// The oldest running job, which must be `job`.
    fn front(&mut self, job: u64) -> Result<&mut Job, Violation> {
        if !self.jobs.iter().any(|j| j.id == job) {
            return Err(Violation::UnknownJob(job));
        }
        match self.jobs.front_mut() {
            Some(j) if j.id == job => Ok(j),
            _ => Err(Violation::OutOfOrder),
        }
    }
}

/// Whether `charge` more fits [`MAX_JOB_SAMPLES`] for job `j` and [`MAX_HELD_SAMPLES`] on top of `held`.
fn within(j: &Job, held: u64, charge: u64) -> Result<(), Misuse> {
    if j.charged + charge > MAX_JOB_SAMPLES {
        return Err(Misuse("more than a job may have"));
    }
    if held + charge > MAX_HELD_SAMPLES {
        return Err(Misuse("more than the worker holds"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::{Kind, encode};
    use crate::message::*;

    const VERSION: &str = "0.1.1";

    fn key(n: u64) -> FileKey {
        FileKey {
            dev: 1,
            ino: n,
            size: 3,
            ctime: 4,
            ctime_nsec: 5,
            mtime: 6,
            mtime_nsec: 7,
        }
    }

    fn ready_body(version: &str, ipc: u32) -> Vec<u8> {
        FromWorker::Ready(Ready {
            version: version.into(),
            ipc,
            devices: vec![],
            cpu_features: vec![],
            sandbox: Sandbox {
                confined: vec![Confined::Syscalls],
                landlock_abi: Some(6),
            },
        })
        .to_body()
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

    fn cut(job: u64, seq: u32) -> Cut {
        Cut {
            job,
            seq,
            prompt: None,
        }
    }

    fn ready() -> Checker {
        let mut c = Checker::new(VERSION, false);
        c.check(&ready_body(VERSION, IPC_VERSION)).unwrap();
        c
    }

    /// A job with `seconds` of audio in one frame, finished.
    fn finished(c: &mut Checker, job: u64, seconds: u64) {
        c.sent_begin(&begin(job)).unwrap();
        c.sent_audio(job, 0, (seconds * SAMPLE_RATE) as usize)
            .unwrap();
        c.sent_finish(job).unwrap();
    }

    fn segment(job: u64, seq: u32, span: (u64, u64), pieces: &[(&str, u64, u64)]) -> Vec<u8> {
        FromWorker::Segment(Segment {
            job,
            seq,
            span: Span {
                start: span.0,
                end: span.1,
            },
            pieces: pieces
                .iter()
                .map(|&(t, s, e)| Piece {
                    text: t.into(),
                    start: s,
                    end: e,
                })
                .collect(),
        })
        .to_body()
    }

    #[test]
    fn a_whole_job_passes() {
        let mut c = ready();
        c.sent_load(Role::Vad, key(1), None).unwrap();
        c.sent_load(Role::Whisper, key(2), Some(0)).unwrap();
        let loaded = |role, n| {
            FromWorker::Loaded(Loaded {
                role,
                file: key(n),
                backend: Backend::Cpu,
                multilingual: false,
            })
            .to_body()
        };
        c.check(&loaded(Role::Vad, 1)).unwrap();
        c.check(&loaded(Role::Whisper, 2)).unwrap();
        finished(&mut c, 1, 5);
        c.check(&segment(
            1,
            0,
            (8_000, 72_000),
            &[(" Hello there.", 8_000, 40_000), (" Bye.", 40_000, 72_000)],
        ))
        .unwrap();
        assert!(c.running(1));
        c.check(&FromWorker::Done { job: 1 }.to_body()).unwrap();
        assert!(!c.running(1));
    }

    #[test]
    fn nothing_comes_before_ready_and_ready_comes_once() {
        let mut c = Checker::new(VERSION, false);
        assert!(matches!(
            c.check(&FromWorker::Done { job: 1 }.to_body()),
            Err(Violation::NotReady)
        ));
        let mut c = ready();
        assert!(matches!(
            c.check(&ready_body(VERSION, IPC_VERSION)),
            Err(Violation::AgainReady)
        ));
    }

    #[test]
    fn a_worker_of_another_version_is_refused() {
        let mut c = Checker::new(VERSION, false);
        assert!(matches!(
            c.check(&ready_body("0.1.0", IPC_VERSION)),
            Err(Violation::Version { .. })
        ));
        let mut c = Checker::new(VERSION, false);
        assert!(matches!(
            c.check(&ready_body(VERSION, IPC_VERSION + 1)),
            Err(Violation::Version { .. })
        ));
    }

    /// A worker of an older protocol sends a `ready` this one cannot parse (version 1 had no `cpu_features`): its
    /// version and protocol are read first, so it is refused as another version, a broken install (design 3),
    /// not as a malformed message.
    #[test]
    fn a_ready_of_an_older_protocol_is_another_version_not_a_malformed_message() {
        let older = format!(
            r#"{{"type":"ready","version":"{VERSION}","ipc":1,"devices":[],"sandbox":{{"confined":[],"landlock_abi":null}}}}"#
        );
        let mut c = Checker::new(VERSION, false);
        assert!(
            matches!(
                c.check(older.as_bytes()),
                Err(Violation::Version { ref version, ipc: 1 }) if version == VERSION
            ),
            "{:?}",
            Checker::new(VERSION, false).check(older.as_bytes())
        );
        // The same version and protocol with a field missing is still a malformed message.
        let broken = older.replace(r#""ipc":1"#, &format!(r#""ipc":{IPC_VERSION}"#));
        assert!(matches!(
            Checker::new(VERSION, false).check(broken.as_bytes()),
            Err(Violation::Message(_))
        ));
        // A version past its bound is not echoed: the message is malformed.
        let long = older.replace(VERSION, &"9".repeat(4096));
        assert!(matches!(
            Checker::new(VERSION, false).check(long.as_bytes()),
            Err(Violation::Message(_))
        ));
    }

    #[test]
    fn a_load_reply_must_answer_the_oldest_load() {
        let mut c = ready();
        let failed = |role, n| {
            FromWorker::LoadFailed {
                role,
                file: key(n),
                message: "no".into(),
            }
            .to_body()
        };
        assert!(matches!(
            c.check(&failed(Role::Whisper, 1)),
            Err(Violation::UnexpectedLoad)
        ));
        c.sent_load(Role::Whisper, key(1), None).unwrap();
        c.sent_load(Role::Whisper, key(2), None).unwrap();
        assert!(matches!(
            c.check(&failed(Role::Whisper, 2)),
            Err(Violation::UnexpectedLoad)
        ));
        assert!(matches!(
            c.check(&failed(Role::Vad, 1)),
            Err(Violation::UnexpectedLoad)
        ));
        c.check(&failed(Role::Whisper, 1)).unwrap();
        c.check(&failed(Role::Whisper, 2)).unwrap();
    }

    #[test]
    fn replies_for_unknown_or_ended_jobs_are_refused() {
        let mut c = ready();
        assert!(matches!(
            c.check(&FromWorker::Done { job: 9 }.to_body()),
            Err(Violation::UnknownJob(9))
        ));
        finished(&mut c, 1, 1);
        c.check(&FromWorker::NoSpeech { job: 1, seq: 0 }.to_body())
            .unwrap();
        c.check(&FromWorker::Done { job: 1 }.to_body()).unwrap();
        assert!(matches!(
            c.check(&FromWorker::Done { job: 1 }.to_body()),
            Err(Violation::UnknownJob(1))
        ));
        assert!(matches!(
            c.check(
                &FromWorker::Failed {
                    job: 1,
                    message: String::new()
                }
                .to_body()
            ),
            Err(Violation::UnknownJob(1))
        ));
    }

    #[test]
    fn replies_out_of_order_are_refused() {
        let mut c = ready();
        finished(&mut c, 1, 1);
        finished(&mut c, 2, 1);
        // Job 2's reply while job 1 runs.
        assert!(matches!(
            c.check(&FromWorker::NoSpeech { job: 2, seq: 0 }.to_body()),
            Err(Violation::OutOfOrder)
        ));
        // A segment reply for a frame that closed no segment.
        assert!(matches!(
            c.check(&FromWorker::NoSpeech { job: 1, seq: 1 }.to_body()),
            Err(Violation::OutOfOrder)
        ));
        c.check(&FromWorker::NoSpeech { job: 1, seq: 0 }.to_body())
            .unwrap();
        // A second reply for the same segment.
        assert!(matches!(
            c.check(&FromWorker::NoSpeech { job: 1, seq: 0 }.to_body()),
            Err(Violation::OutOfOrder)
        ));
    }

    #[test]
    fn closed_segments_are_answered_in_order() {
        let mut c = ready();
        c.sent_begin(&begin(1)).unwrap();
        c.sent_audio(1, 0, 16_000).unwrap();
        c.sent_audio(1, 1, 16_000).unwrap();
        c.sent_cut(&cut(1, 1)).unwrap();
        c.sent_audio(1, 2, 16_000).unwrap();
        c.sent_finish(1).unwrap();
        assert!(matches!(
            c.check(&segment(1, 2, (32_000, 48_000), &[])),
            Err(Violation::OutOfOrder)
        ));
        c.check(&segment(1, 1, (0, 32_000), &[("a", 0, 32_000)]))
            .unwrap();
        // The second segment's times start where the cut was.
        assert!(matches!(
            c.check(&segment(1, 2, (0, 48_000), &[])),
            Err(Violation::OutsideAudio)
        ));
        c.check(&segment(1, 2, (32_000, 48_000), &[("b", 32_000, 48_000)]))
            .unwrap();
        c.check(&FromWorker::Done { job: 1 }.to_body()).unwrap();
    }

    #[test]
    fn done_before_the_last_reply_or_before_finish_is_refused() {
        let mut c = ready();
        finished(&mut c, 1, 1);
        assert!(matches!(
            c.check(&FromWorker::Done { job: 1 }.to_body()),
            Err(Violation::Early)
        ));
        let mut c = ready();
        c.sent_begin(&begin(1)).unwrap();
        c.sent_audio(1, 0, 16_000).unwrap();
        assert!(matches!(
            c.check(&FromWorker::Done { job: 1 }.to_body()),
            Err(Violation::Early)
        ));
    }

    #[test]
    fn a_job_without_audio_is_done_without_a_segment() {
        let mut c = ready();
        c.sent_begin(&begin(1)).unwrap();
        c.sent_finish(1).unwrap();
        assert!(matches!(
            c.check(&FromWorker::NoSpeech { job: 1, seq: 0 }.to_body()),
            Err(Violation::OutOfOrder)
        ));
        c.check(&FromWorker::Done { job: 1 }.to_body()).unwrap();
    }

    #[test]
    fn cancelled_needs_a_cancel_and_failed_ends_any_job() {
        let mut c = ready();
        finished(&mut c, 1, 1);
        assert!(matches!(
            c.check(&FromWorker::Cancelled { job: 1 }.to_body()),
            Err(Violation::Early)
        ));
        c.sent_cancel(1).unwrap();
        c.check(&FromWorker::Cancelled { job: 1 }.to_body())
            .unwrap();
        c.sent_begin(&begin(2)).unwrap();
        c.check(
            &FromWorker::Failed {
                job: 2,
                message: "unknown mode".into(),
            }
            .to_body(),
        )
        .unwrap();
        assert!(!c.running(2));
    }

    #[test]
    fn times_outside_the_audio_are_refused() {
        let audio = SAMPLE_RATE * 2;
        for (span, pieces) in [
            ((0, audio + 1), vec![]),
            ((10, 5), vec![]),
            ((0, audio), vec![("a", 0, audio + 1)]),
            ((0, audio), vec![("a", 20, 10)]),
        ] {
            let mut c = ready();
            finished(&mut c, 1, 2);
            assert!(
                matches!(
                    c.check(&segment(1, 0, span, &pieces)),
                    Err(Violation::OutsideAudio)
                ),
                "{span:?} {pieces:?}"
            );
        }
        let mut c = ready();
        finished(&mut c, 1, 2);
        c.check(&segment(
            1,
            0,
            (0, audio),
            &[("a", 0, audio), ("", audio, audio)],
        ))
        .unwrap();
    }

    #[test]
    fn text_is_bounded_by_the_audio_at_and_past_the_limit() {
        for seconds in [1u64, 10, 300] {
            let max = (CHARS_PER_JOB + CHARS_PER_SECOND * seconds) as usize;
            let end = seconds * SAMPLE_RATE;
            let mut c = ready();
            finished(&mut c, 1, seconds);
            c.check(&segment(1, 0, (0, end), &[(&"é".repeat(max), 0, end)]))
                .unwrap();
            let mut c = ready();
            finished(&mut c, 1, seconds);
            assert!(matches!(
                c.check(&segment(1, 0, (0, end), &[(&"a".repeat(max + 1), 0, end)])),
                Err(Violation::TooMuchText)
            ));
        }
    }

    #[test]
    fn text_is_counted_across_a_jobs_segments() {
        let mut c = ready();
        c.sent_begin(&begin(1)).unwrap();
        c.sent_audio(1, 0, SAMPLE_RATE as usize).unwrap();
        c.sent_cut(&cut(1, 0)).unwrap();
        c.sent_audio(1, 1, SAMPLE_RATE as usize).unwrap();
        c.sent_finish(1).unwrap();
        let half = ((CHARS_PER_JOB + 2 * CHARS_PER_SECOND) / 2) as usize;
        c.check(&segment(
            1,
            0,
            (0, 16_000),
            &[(&"a".repeat(half + 30), 0, 16_000)],
        ))
        .unwrap();
        assert!(matches!(
            c.check(&segment(
                1,
                1,
                (16_000, 32_000),
                &[(&"a".repeat(half), 16_000, 32_000)]
            )),
            Err(Violation::TooMuchText)
        ));
    }

    #[test]
    fn a_reply_over_budget_is_not_a_gpu_crash_but_every_other_violation_is() {
        let mut c = ready();
        finished(&mut c, 1, 1);
        let over = c
            .check(&segment(
                1,
                0,
                (0, SAMPLE_RATE),
                &[(&"a".repeat(10_000), 0, SAMPLE_RATE)],
            ))
            .unwrap_err();
        assert!(matches!(over, Violation::TooMuchText) && !over.is_gpu_crash());
        assert!(!Violation::TooManySegments.is_gpu_crash());
        let mut c = ready();
        finished(&mut c, 1, 1);
        let outside = c
            .check(&segment(
                1,
                0,
                (0, 2 * SAMPLE_RATE),
                &[("a", 0, 2 * SAMPLE_RATE)],
            ))
            .unwrap_err();
        assert!(matches!(outside, Violation::OutsideAudio) && outside.is_gpu_crash());
        for v in [
            Violation::NotReady,
            Violation::UnexpectedLoad,
            Violation::WrongLoaded,
            Violation::Unasked,
            Violation::OutOfOrder,
            Violation::Early,
            Violation::ControlCharacter,
        ] {
            assert!(v.is_gpu_crash(), "{v}");
        }
    }

    #[test]
    fn segments_are_bounded_by_the_audio_at_and_past_the_limit() {
        let seconds = 10;
        let end = seconds * SAMPLE_RATE;
        let max = (SEGMENTS_PER_JOB + SEGMENTS_PER_SECOND * seconds) as usize;
        let pieces = |n: usize| vec![("a", 0, end); n];
        let mut c = ready();
        finished(&mut c, 1, seconds);
        c.check(&segment(1, 0, (0, end), &pieces(max))).unwrap();
        let mut c = ready();
        finished(&mut c, 1, seconds);
        assert!(matches!(
            c.check(&segment(1, 0, (0, end), &pieces(max + 1))),
            Err(Violation::TooManySegments)
        ));
    }

    #[test]
    fn control_characters_in_the_text_are_refused() {
        for text in ["\u{1b}[2J", "a\nb", "\r", "\u{7f}", "\u{9b}"] {
            let mut c = ready();
            finished(&mut c, 1, 5);
            assert!(
                matches!(
                    c.check(&segment(1, 0, (0, 80_000), &[(text, 0, 80_000)])),
                    Err(Violation::ControlCharacter)
                ),
                "{text:?}"
            );
        }
    }

    #[test]
    fn a_frame_problem_is_a_violation() {
        let mut c = ready();
        let mut bytes = encode(Kind::Reply, &FromWorker::Done { job: 1 }.to_body()).unwrap();
        bytes.truncate(bytes.len() - 1);
        assert!(matches!(
            c.read(&mut &bytes[..]),
            Err(Violation::Frame(FrameError::Truncated))
        ));
        let bytes = encode(Kind::Reply, b"\xff").unwrap();
        assert!(matches!(
            c.read(&mut &bytes[..]),
            Err(Violation::Message(MessageError::NotUtf8))
        ));
        let bytes = encode(Kind::Reply, &FromWorker::Done { job: 9 }.to_body()).unwrap();
        assert!(matches!(
            c.read(&mut &bytes[..]),
            Err(Violation::UnknownJob(9))
        ));
    }

    #[test]
    fn stats_come_only_from_a_worker_started_for_them() {
        let stats = FromWorker::Stats(Stats {
            loads: 1,
            vad_loads: 0,
            inferences: 0,
            aborts: 0,
        })
        .to_body();
        let mut c = ready();
        assert!(matches!(c.check(&stats), Err(Violation::Unasked)));
        let mut c = Checker::new(VERSION, true);
        c.check(&ready_body(VERSION, IPC_VERSION)).unwrap();
        c.check(&stats).unwrap();
    }

    #[test]
    fn loaded_must_fit_its_load() {
        let loaded = |role, backend, multilingual| {
            FromWorker::Loaded(Loaded {
                role,
                file: key(1),
                backend,
                multilingual,
            })
            .to_body()
        };
        // Onto the CPU: never the GPU.
        let mut c = ready();
        c.sent_load(Role::Whisper, key(1), None).unwrap();
        assert!(matches!(
            c.check(&loaded(Role::Whisper, Backend::Vulkan, true)),
            Err(Violation::WrongLoaded)
        ));
        // Onto a GPU: the GPU, or the CPU after a failed GPU load.
        for backend in [Backend::Vulkan, Backend::Cpu] {
            let mut c = ready();
            c.sent_load(Role::Whisper, key(1), Some(0)).unwrap();
            c.check(&loaded(Role::Whisper, backend, true)).unwrap();
        }
        // The voice activity model knows no languages.
        let mut c = ready();
        c.sent_load(Role::Vad, key(1), None).unwrap();
        assert!(matches!(
            c.check(&loaded(Role::Vad, Backend::Cpu, true)),
            Err(Violation::WrongLoaded)
        ));
        let mut c = ready();
        c.sent_load(Role::Vad, key(1), None).unwrap();
        c.check(&loaded(Role::Vad, Backend::Cpu, false)).unwrap();
    }

    #[test]
    fn a_job_begins_only_after_the_last_one_got_finish_or_cancel() {
        let mut c = ready();
        c.sent_begin(&begin(1)).unwrap();
        assert!(c.sent_begin(&begin(2)).is_err());
        c.sent_cancel(1).unwrap();
        // Job 1 still waits for its reply; job 2 may be fed meanwhile.
        c.sent_begin(&begin(2)).unwrap();
        c.sent_finish(2).unwrap();
        c.sent_begin(&begin(3)).unwrap();
    }

    #[test]
    fn audio_is_capped_per_job_and_in_all_the_worker_holds() {
        use crate::audio::{FRAME_CHARGE, MAX_HELD_SAMPLES, MAX_JOB_SAMPLES};
        assert_eq!(MAX_HELD_SAMPLES, 2 * MAX_JOB_SAMPLES);
        let begun = ToWorker::Begin(begin(1)).charge();
        let full = (MAX_JOB_SAMPLES - begun - FRAME_CHARGE) as usize;
        let mut c = ready();
        c.sent_begin(&begin(1)).unwrap();
        c.sent_audio(1, 0, full).unwrap();
        // Each frame charges `FRAME_CHARGE` on top of its samples, so even an empty one counts.
        assert!(c.sent_audio(1, 1, 0).is_err(), "past the job's cap");
        c.sent_finish(1).unwrap();
        c.sent_begin(&begin(2)).unwrap();
        c.sent_audio(2, 0, full).unwrap();
        c.sent_finish(2).unwrap();
        assert!(
            c.sent_begin(&begin(3)).is_err(),
            "past what the worker holds"
        );
        // A reply frees what its segment held.
        c.check(&FromWorker::NoSpeech { job: 1, seq: 0 }.to_body())
            .unwrap();
        c.sent_begin(&begin(3)).unwrap();
        assert!(
            c.sent_audio(3, 0, full).is_err(),
            "past what the worker holds"
        );
        c.check(&FromWorker::Done { job: 1 }.to_body()).unwrap();
        c.sent_audio(3, 0, full - begun as usize - FRAME_CHARGE as usize)
            .unwrap();
        // A job's end frees the rest.
        c.check(
            &FromWorker::Failed {
                job: 2,
                message: String::new(),
            }
            .to_body(),
        )
        .unwrap();
        c.sent_audio(3, 1, begun as usize).unwrap();
    }

    #[test]
    fn nothing_but_a_reply_comes_for_a_job_after_its_cancel() {
        let mut c = ready();
        c.sent_begin(&begin(1)).unwrap();
        c.sent_audio(1, 0, 10).unwrap();
        c.sent_cancel(1).unwrap();
        c.sent_begin(&begin(2)).unwrap();
        assert!(c.sent_audio(1, 1, 10).is_err());
        assert!(c.sent_cut(&cut(1, 0)).is_err());
        assert!(c.sent_finish(1).is_err());
        c.check(&FromWorker::Cancelled { job: 1 }.to_body())
            .unwrap();
    }

    #[test]
    fn control_frames_are_charged_like_audio() {
        use crate::audio::{CONTROL_CHARGE, FRAME_CHARGE, MAX_JOB_SAMPLES};
        let prompt = || Some("x".repeat(100));
        let begin = |job| Begin {
            language: Some("en".into()),
            prompt: prompt(),
            ..begin(job)
        };
        let cut = |job, seq| Cut {
            prompt: prompt(),
            ..cut(job, seq)
        };
        // A begin is charged for its strings and for its job's finish and cancel too.
        let begun = ToWorker::Begin(begin(1)).charge();
        assert_eq!(begun, 3 * CONTROL_CHARGE + 102);
        let cuts = ToWorker::Cut(cut(1, 0)).charge();
        assert_eq!(cuts, CONTROL_CHARGE + 100);
        let mut c = ready();
        c.sent_begin(&begin(1)).unwrap();
        let full = MAX_JOB_SAMPLES - begun - cuts - FRAME_CHARGE;
        c.sent_audio(1, 0, full as usize).unwrap();
        c.sent_cut(&cut(1, 0)).unwrap();
        assert!(c.sent_audio(1, 1, 0).is_err(), "past the job's cap");
        // A job at its cap can still end.
        c.sent_finish(1).unwrap();
        c.sent_cancel(1).unwrap();
        assert!(c.sent_cancel(1).is_err(), "a second cancel");
        // The segment's reply frees its audio and its cut; job 1 holds its begin until it ends.
        c.check(&FromWorker::NoSpeech { job: 1, seq: 0 }.to_body())
            .unwrap();
        c.sent_begin(&begin(2)).unwrap();
        c.sent_audio(2, 0, (MAX_JOB_SAMPLES - begun - FRAME_CHARGE) as usize)
            .unwrap();
        c.sent_finish(2).unwrap();
        c.sent_begin(&begin(3)).unwrap();
        // What is left in all: the cap less two jobs' begins. Leave one sample less than a cut needs.
        let room = MAX_JOB_SAMPLES - 2 * begun;
        c.sent_audio(3, 0, (room - FRAME_CHARGE - cuts + 1) as usize)
            .unwrap();
        assert!(
            c.sent_cut(&cut(3, 0)).is_err(),
            "past what the worker holds"
        );
        c.check(&FromWorker::Cancelled { job: 1 }.to_body())
            .unwrap();
        c.sent_cut(&cut(3, 0)).unwrap();
    }

    #[test]
    fn at_most_a_few_loads_wait() {
        use crate::audio::MAX_LOADS_WAITING;
        let mut c = ready();
        for n in 0..MAX_LOADS_WAITING as u64 {
            c.sent_load(Role::Vad, key(n), None).unwrap();
        }
        assert!(c.sent_load(Role::Vad, key(99), None).is_err());
        let loaded = FromWorker::Loaded(Loaded {
            role: Role::Vad,
            file: key(0),
            backend: Backend::Cpu,
            multilingual: false,
        });
        c.check(&loaded.to_body()).unwrap();
        c.sent_load(Role::Vad, key(99), None).unwrap();
    }

    #[test]
    fn misuse_by_the_service_is_reported() {
        let mut c = ready();
        assert_eq!(c.sent_audio(1, 0, 1), Err(Misuse("no such job")));
        c.sent_begin(&begin(2)).unwrap();
        assert!(c.sent_begin(&begin(2)).is_err());
        assert!(c.sent_begin(&begin(1)).is_err());
        assert!(c.sent_audio(2, 1, 1).is_err());
        c.sent_audio(2, 0, 1).unwrap();
        assert!(c.sent_cut(&cut(2, 5)).is_err());
        c.sent_finish(2).unwrap();
        assert!(c.sent_finish(2).is_err());
        assert!(c.sent_audio(2, 1, 1).is_err());
    }
}
