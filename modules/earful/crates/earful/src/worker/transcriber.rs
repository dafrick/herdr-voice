//! The service's [`Transcriber`] over the worker (isolate-speech-engine tasks 4.1, 4.2; design 1, 7, 10): one thread
//! of the service owns the worker, starts it at the first request (or, under [`Policy::Engine`], the first preload)
//! and again after it died, sends it the model with its open file, and runs each request as one whole job. Policy
//! stays here: the energy gate before the worker, the voice activity model's file, the language an English-only
//! model is held to, the initial prompt from the vocabulary, and the per-segment no-speech rule on what comes back.
//! Test mode's scripted worker has no model and no policy ([`Policy::Scripted`]): its results go through as the
//! script gives them.
//!
//! What design 10 asks when the worker fails: each stage (the backoff wait before a start, `ready`, a load, a job)
//! has a deadline of its own, past which the worker is killed ("took too long to …"); a crash ends its job
//! ("stopped"), and a worker that died while idle counts as a crash and is replaced, and sent the models again,
//! before the next request or preload rather than failing it. After two crashes in a row each start waits longer
//! (1 s, 2 s, 4 s up to 30 s), and a job that finishes resets that; a dictation that would wait past its stage's
//! deadline fails at once ("keeps stopping"), and one cancelled meanwhile waits for nothing and sends nothing.
//! Crashes, protocol violations and writes that broke are charged to the model file loading or the job's Whisper
//! model; deadlines, writes past their timeout (a hang) and replies over the text or segment budget are not. Three
//! in a row refuse that file until it changes, and a job that finishes clears its model's. A misuse of the protocol
//! is the service's bug and is none of these.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::Duration;

use earful_engine_ipc::message::{Begin, Confined, FileKey, Mode, Role};

use super::clock::Clock;
use super::{
    GRACE, POLL, READY_WITHIN, SegmentResult, Spawn, Supervisor, Worker, WorkerError, key,
};
use crate::transcribe::{
    CancelToken, CheckedFile, Language, Plain, Request, TranscribeError, Transcriber, Transcript,
    Vad, initial_prompt, known_language, silence, vad,
};

/// What runs between the request and the worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Policy {
    /// Earful's: the energy gate, the voice activity model, the language rule, the prompt and the no-speech rule.
    Engine,
    /// Test mode's scripted worker: no model is loaded and the results are the script's, as the in-process scripted
    /// transcriber gave them. A preload does nothing, so the worker starts at the first request.
    #[cfg(any(test, feature = "test-mode"))]
    Scripted,
}

/// Where the worker's stderr lines, cleaned, and the owner's own warnings go: the service's log, or a test.
pub type Lines = Arc<dyn Fn(&str) + Send + Sync>;

/// One worker build the transcriber may start.
#[derive(Clone, Debug)]
pub struct Build {
    /// Its binary.
    pub binary: PathBuf,
    /// Its arguments after `--models` (the Vulkan build's `--shader-cache <folder>`, a test-mode worker's
    /// `--test-script <file>`).
    pub args: Vec<OsString>,
    /// Its environment, on top of none (the Vulkan build's, design 3).
    pub env: Vec<(OsString, OsString)>,
    /// The Vulkan build's shader cache folder (design 8), prepared before each start.
    pub cache: Option<super::vulkan::ShaderCache>,
    /// The installed build it runs, opened once and kept open: `binary` is then that open file (design 5,
    /// "Pinned builds").
    pub opened: Option<super::pin::Opened>,
}

impl Build {
    /// `binary` with `args`, no environment and no cache: a CPU build.
    pub fn new(binary: PathBuf, args: Vec<OsString>) -> Build {
        Build {
            binary,
            args,
            env: vec![],
            cache: None,
            opened: None,
        }
    }

    /// The installed build `opened`, run as the open file that was hashed, with `args`: a CPU build.
    pub fn opened(opened: &super::pin::Opened, args: Vec<OsString>) -> Build {
        Build {
            opened: Some(opened.clone()),
            ..Build::new(opened.exec_path(), args)
        }
    }

    /// Where the installed build it runs was found, if it runs one.
    pub fn installed(&self) -> Option<&std::path::Path> {
        self.opened.as_ref().map(super::pin::Opened::path)
    }
}

/// The worker builds to start, as the choice planned them ([`super::choice::plan`]).
#[derive(Clone, Debug)]
pub struct Builds {
    /// The Vulkan build, tried first: its `ready` with Landlock's file rules and a GPU is the probe passing, and it
    /// stays as the worker; otherwise the CPU build runs for the rest of the service's life (design 9).
    pub gpu: Option<Build>,
    /// The CPU build.
    pub cpu: Build,
    /// Whether a GPU was asked for, so a probe that fails is a warning rather than information.
    pub gpu_asked: bool,
    /// Whether `EARFUL_VARIANT` chose the build: a GPU crash then saves nothing (design 9).
    pub forced: bool,
}

impl Builds {
    /// `cpu` alone.
    pub fn cpu_only(cpu: Build) -> Builds {
        Builds {
            gpu: None,
            cpu,
            gpu_asked: false,
            forced: false,
        }
    }
}

/// How to start the worker.
#[derive(Clone)]
pub struct Setup {
    /// The worker builds ([`super::locate`], [`super::choice`]), or why there are none: every request then fails
    /// with it.
    pub builds: Result<Builds, String>,
    /// The models folder (`--models`); created before the first start. Every model must be beneath it (task 4.7).
    pub models: PathBuf,
    /// The Earful version the worker must report.
    pub version: String,
    pub policy: Policy,
    /// The clock the deadlines and the backoff run on.
    pub clock: Arc<dyn Clock>,
    /// Where each worker's stderr, and what the owner logs, goes.
    pub log: Lines,
    /// Whisper's threads: `None` for [`crate::transcribe::threads`]. The model tests and the measurements fix it,
    /// since Whisper's sums, and so its words, change with the count. Test and test-mode builds only.
    #[cfg(any(test, feature = "test-mode"))]
    pub threads: Option<u32>,
}

/// How often the worker was started and how many models it was sent, the last one's pid, and whether the last
/// Whisper model went onto the GPU; in test and test-mode builds, for the tests, the models sent by role, the jobs
/// sent, and the last job's segments with the no-speech rule's decision on each.
#[derive(Default)]
struct Counts {
    starts: AtomicU64,
    loads: AtomicU64,
    #[cfg(any(test, feature = "test-mode"))]
    whisper_loads: AtomicU64,
    #[cfg(any(test, feature = "test-mode"))]
    vad_loads: AtomicU64,
    #[cfg(any(test, feature = "test-mode"))]
    jobs: AtomicU64,
    #[cfg(any(test, feature = "test-mode"))]
    decisions: std::sync::Mutex<Vec<silence::Decision>>,
    pid: AtomicU32,
    on_gpu: std::sync::atomic::AtomicBool,
    /// Whether the GPU fallback happened and no outcome has carried its note yet.
    fallback_note: std::sync::atomic::AtomicBool,
    /// What to call at the GPU fallback ([`Transcriber::on_gpu_fallback`]).
    fallback_hook: std::sync::Mutex<Option<crate::transcribe::FallbackHook>>,
}

enum Job {
    Preload(CheckedFile),
    Run(Request, Sender<Result<Transcript, TranscribeError>>),
    /// The service stops: `shutdown`, the kill after the grace, and then the thread ends.
    Stop(Sender<()>),
}

/// The deadline of a load: a floor, and a time per MiB of the file, so a large model on a slow disk still loads.
pub fn load_within(bytes: u64) -> Duration {
    Duration::from_secs(30)
        + Duration::from_millis(250) * u32::try_from(bytes >> 20).unwrap_or(u32::MAX)
}

/// The deadline of a job, from before its audio is sent: the audio's length times a slow real-time factor that
/// grows with the Whisper model (sized for the baseline build on two threads), at least 30 s.
pub fn job_within(samples: usize, model: &Path) -> Duration {
    let audio = Duration::from_millis(samples as u64 / 16);
    (audio * factor(model)).max(Duration::from_secs(30))
}

/// The real-time factor of a job on `model`, by its family: the catalogue names its files `ggml-<id>.bin`, and a
/// quantized file keeps its family's name (`ggml-large-v3-q5_0.bin`), whose layers and so whose speed it shares,
/// where its size would put it a tier lower. The catalogue carries no parameter count, so the name is what there
/// is; a file of another name gets the largest factor. So a catalogue of GGUF files, whose names differ, would give
/// every model 15 until this reads their names.
fn factor(model: &Path) -> u32 {
    let name = model.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let id = name.strip_prefix("ggml-").unwrap_or("");
    match id.split(['.', '-']).next().unwrap_or("") {
        "tiny" | "base" => 3,
        "small" => 6,
        "medium" => 10,
        _ => 15,
    }
}

/// The test-mode worker's deadlines for `ready` and a job: its script's gates hold either for up to two minutes
/// (`start_until`, a transcript's `until`), so they are past that.
#[cfg(any(test, feature = "test-mode"))]
pub const SCRIPTED_WITHIN: Duration = Duration::from_secs(180);

/// How long a start waits after `crashes` crashes in a row: nothing after one, then 1 s, 2 s, 4 s, up to 30 s.
pub fn backoff(crashes: u32) -> Duration {
    match crashes {
        0 | 1 => Duration::ZERO,
        n => Duration::from_secs(1u64 << (n - 2).min(5)).min(Duration::from_secs(30)),
    }
}

/// Charges to one file, in a row, after which it is refused.
const CHARGES: u32 = 3;

/// The [`Transcriber`] whose engine is the worker. Dropping it sends the worker `shutdown` and waits the grace.
pub struct WorkerTranscriber {
    jobs: Sender<Job>,
    counts: Arc<Counts>,
}

impl WorkerTranscriber {
    /// A transcriber that starts its worker as `setup` says, when first needed: at the first preload under
    /// [`Policy::Engine`], at the first request under the scripted policy, which ignores a preload.
    pub fn new(setup: Setup) -> std::io::Result<WorkerTranscriber> {
        let supervisor = Supervisor::new()?;
        let counts = Arc::new(Counts::default());
        let (jobs, queue) = mpsc::channel();
        let mut owner = Owner {
            setup,
            supervisor,
            counts: Arc::clone(&counts),
            worker: None,
            loaded: Vec::new(),
            crashes: 0,
            retry_at: None,
            charges: Charges::default(),
            gpu: Gpu::Untried,
            gpu_crashed_here: false,
            on_gpu: None,
            fresh_cache: false,
            warned_reads: false,
            gpu_name: None,
            logged_gpu: false,
            distrust_cache: false,
        };
        std::thread::Builder::new()
            .name("earful-worker-owner".into())
            .spawn(move || owner.serve(&queue))?;
        Ok(WorkerTranscriber { jobs, counts })
    }

    /// How many workers were started.
    pub fn starts(&self) -> u64 {
        self.counts.starts.load(Ordering::SeqCst)
    }

    /// How many models were sent to a worker: a model its worker already holds is not sent again.
    pub fn loads(&self) -> u64 {
        self.counts.loads.load(Ordering::SeqCst)
    }

    #[cfg(any(test, feature = "test-mode"))]
    /// How many Whisper models were sent to a worker.
    pub fn whisper_loads(&self) -> u64 {
        self.counts.whisper_loads.load(Ordering::SeqCst)
    }

    #[cfg(any(test, feature = "test-mode"))]
    /// How many voice activity models were sent to a worker.
    pub fn vad_loads(&self) -> u64 {
        self.counts.vad_loads.load(Ordering::SeqCst)
    }

    #[cfg(any(test, feature = "test-mode"))]
    /// How many jobs were sent to a worker: requests past the energy gate whose models loaded.
    pub fn jobs(&self) -> u64 {
        self.counts.jobs.load(Ordering::SeqCst)
    }

    #[cfg(any(test, feature = "test-mode"))]
    /// The segments of the last request that reached a worker and came back as speech, each with whether the
    /// no-speech rule kept it; empty when none came back.
    pub fn last_segments(&self) -> Vec<silence::Decision> {
        self.counts
            .decisions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// The pid of the worker started last, if any was.
    pub fn last_pid(&self) -> Option<u32> {
        Some(self.counts.pid.load(Ordering::SeqCst)).filter(|&pid| pid != 0)
    }

    /// What the Whisper model runs on: `vulkan` once the last one sent went onto the GPU, else `cpu` (design 8).
    pub fn on(&self) -> earful_proto::types::Backend {
        if self.counts.on_gpu.load(Ordering::SeqCst) {
            earful_proto::types::Backend::Vulkan
        } else {
            earful_proto::types::Backend::Cpu
        }
    }
}

impl Transcriber for WorkerTranscriber {
    fn preload(&self, model: &CheckedFile) {
        let _ = self.jobs.send(Job::Preload(model.clone()));
    }

    /// A cancel ends the request at once (design 11): the owner thread goes on waiting the grace for the worker's
    /// answer, and kills it past that, while the caller has its answer already.
    fn transcribe(&self, request: Request) -> Result<Transcript, TranscribeError> {
        let cancel = request.cancel.clone();
        let (tx, rx) = mpsc::channel();
        if self.jobs.send(Job::Run(request, tx)).is_err() {
            return Err(stopped());
        }
        loop {
            match rx.recv_timeout(POLL) {
                Ok(result) => return result,
                Err(RecvTimeoutError::Timeout) if cancel.is_cancelled() => {
                    return Err(TranscribeError::Cancelled);
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Err(stopped()),
            }
        }
    }

    fn backend(&self) -> Option<earful_proto::types::Backend> {
        Some(self.on())
    }

    fn on_gpu_fallback(&self, hook: crate::transcribe::FallbackHook) {
        *self
            .counts
            .fallback_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(hook);
    }

    fn take_gpu_fallback(&self) -> bool {
        self.counts.fallback_note.swap(false, Ordering::SeqCst)
    }
}

impl Drop for WorkerTranscriber {
    /// At idle exit and stop (design 10): `shutdown`, and the kill after the grace. The wait gives up after the
    /// grace, as when a job still holds the thread up; the worker then dies with the service, by its parent-death
    /// signal.
    fn drop(&mut self) {
        let (done, stopped) = mpsc::channel();
        if self.jobs.send(Job::Stop(done)).is_ok() {
            // On the machine's clock, whatever the deadlines run on: a test's fake clock that never moves on cannot
            // hold its end up.
            let _ = stopped.recv_timeout(GRACE);
        }
    }
}

fn stopped() -> TranscribeError {
    TranscribeError::Engine(Plain::Stopped, "the speech engine's thread stopped".into())
}

/// What a worker holds: a model is sent again only to a worker without it (design 7's cache, kept on both sides).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Held {
    role: Role,
    file: FileKey,
    device: Option<u32>,
    threads: u32,
}

/// The thread that owns the worker.
struct Owner {
    setup: Setup,
    supervisor: Supervisor,
    counts: Arc<Counts>,
    worker: Option<Worker>,
    /// What the worker holds, and whether each is multilingual.
    loaded: Vec<(Held, bool)>,
    /// Crashes (and deadlines) since the last job that finished.
    crashes: u32,
    /// No start before this time on the clock (the backoff).
    retry_at: Option<Duration>,
    /// Crashes charged to each file identity, in a row.
    charges: Charges,
    /// Whether the GPU worker is still to be tried, in use, or off for the rest of the service's life.
    gpu: Gpu,
    /// Whether the request being transcribed failed because its GPU worker crashed: it is retried on the CPU.
    gpu_crashed_here: bool,
    /// The GPU device the running worker loads Whisper onto: `Some` only for a Vulkan worker that passed the probe.
    on_gpu: Option<u32>,
    /// Whether the running GPU worker started with a cleared shader cache and has had no Whisper model yet.
    fresh_cache: bool,
    /// Whether the warning that file reads are not confined was logged (once per service).
    warned_reads: bool,
    /// The GPU the probe found, for the log.
    gpu_name: Option<String>,
    /// Whether "whisper runs on the GPU" was logged (once per service, at the first load that landed there).
    logged_gpu: bool,
    /// Whether the shader cache must be cleared before the next GPU worker, whatever its marker says.
    distrust_cache: bool,
}

/// The GPU worker's state (design 9).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Gpu {
    Untried,
    InUse,
    Off,
}

/// Crashes charged to each file identity, in a row; few files, so a list.
#[derive(Debug, Default)]
struct Charges(Vec<(FileKey, u32)>);

impl Charges {
    fn add(&mut self, file: FileKey) {
        match self.0.iter_mut().find(|(f, _)| *f == file) {
            Some((_, n)) => *n += 1,
            None => self.0.push((file, 1)),
        }
    }

    fn of(&self, file: FileKey) -> u32 {
        self.0
            .iter()
            .find(|(f, _)| *f == file)
            .map_or(0, |&(_, n)| n)
    }

    fn clear(&mut self, file: FileKey) {
        self.0.retain(|(f, _)| *f != file);
    }
}

impl Owner {
    fn serve(&mut self, queue: &Receiver<Job>) {
        while let Ok(job) = queue.recv() {
            match job {
                Job::Preload(model) => {
                    if self.setup.policy == Policy::Engine {
                        self.reap_if_exited();
                        let _ = self.whisper(&model, None, None);
                    }
                }
                Job::Run(request, reply) => {
                    self.gpu_crashed_here = false;
                    let mut result = self.transcribe(&request);
                    // This dictation's GPU worker crashed: transcribed again once, on the CPU, since the recording
                    // is still here; not when it was cancelled meanwhile (design 10). A GPU worker that died while
                    // idle moves Earful to the CPU too, but a failure after that is the dictation's own.
                    if std::mem::take(&mut self.gpu_crashed_here)
                        && result.is_err()
                        && !request.cancel.is_cancelled()
                    {
                        self.log("earful: info: the dictation is transcribed again, on the CPU");
                        result = self.transcribe(&request);
                    }
                    let _ = reply.send(result);
                }
                Job::Stop(done) => {
                    if let Some(worker) = self.worker.take() {
                        let _ = worker.shutdown();
                    }
                    let _ = done.send(());
                    return;
                }
            }
        }
    }

    fn now(&self) -> Duration {
        self.setup.clock.now()
    }

    fn log(&self, line: &str) {
        (self.setup.log)(line);
    }

    /// Before a request or a preload trusts what the worker holds: a worker that exited while idle is a crash
    /// (design 10), and is forgotten with what it held, so the next start sends the models again.
    fn reap_if_exited(&mut self) {
        let Some(status) = self.worker.as_mut().and_then(Worker::exit_status) else {
            return;
        };
        self.log(&format!(
            "earful: warning: the speech engine stopped while idle ({status}); a new one starts when needed"
        ));
        self.gpu_crashed();
        let _ = self.gpu_fell_back();
        self.worker = None;
        self.loaded.clear();
        self.crashed(None, true);
    }

    /// The running worker, or a new one after the backoff, which a request waits out until `until` (the deadline
    /// of the stage it is at) unless its `cancel` is set, and a preload (`None`) does not wait for.
    fn worker(
        &mut self,
        until: Option<Duration>,
        cancel: Option<&CancelToken>,
        whisper: Option<&CheckedFile>,
    ) -> Result<&mut Worker, TranscribeError> {
        if self.worker.is_none() {
            if let Some(at) = self.retry_at
                && self.now() < at
            {
                if until.is_none_or(|until| at > until) {
                    return Err(TranscribeError::Engine(
                        Plain::KeepsStopping,
                        "the speech engine keeps stopping".into(),
                    ));
                }
                self.log(&format!(
                    "earful: warning: the speech engine stopped {} times in a row; it starts again in {} s",
                    self.crashes,
                    backoff(self.crashes).as_secs()
                ));
                while self.now() < at {
                    if cancel.is_some_and(CancelToken::is_cancelled) {
                        return Err(TranscribeError::Cancelled);
                    }
                    std::thread::sleep(POLL);
                }
            }
            if cancel.is_some_and(CancelToken::is_cancelled) {
                return Err(TranscribeError::Cancelled);
            }
            let builds = self
                .setup
                .builds
                .clone()
                .map_err(TranscribeError::Install)?;
            // Set again by a GPU worker that passes the probe.
            self.on_gpu = None;
            self.fresh_cache = false;
            let started = match self.start_gpu(&builds, whisper) {
                Some(worker) => Ok(worker),
                None => self.start(&builds.cpu),
            };
            match started {
                Ok(worker) => {
                    if !worker.ready().sandbox.confined.contains(&Confined::Reads)
                        && !self.warned_reads
                    {
                        self.warned_reads = true;
                        self.log(
                            "earful: warning: the speech engine's file reads are not confined on this system \
                             (no Landlock): catalogue models still run, with no network and no file they can \
                             write; models from outside the catalogue are refused",
                        );
                    }
                    self.loaded.clear();
                    self.worker = Some(worker);
                }
                Err(e) => {
                    self.failed(&e, None);
                    return Err(start_error(&builds.cpu, e, &self.setup.version));
                }
            }
        }
        self.worker
            .as_mut()
            .ok_or_else(|| start_failed("no worker"))
    }

    /// Starts `build`, counted.
    fn start(&mut self, build: &Build) -> Result<Worker, WorkerError> {
        let lines = Arc::clone(&self.setup.log);
        let spawn = Spawn {
            binary: build.binary.clone(),
            models: self.setup.models.clone(),
            args: build.args.clone(),
            env: build.env.clone(),
            version: self.setup.version.clone(),
            stats: false,
            grace: GRACE,
            stderr: Box::new(move |line: &str| lines(line)),
            clock: Arc::clone(&self.setup.clock),
            ready_within: self.ready_within(),
        };
        let worker = Worker::start(&self.supervisor, spawn)?;
        self.counts.starts.fetch_add(1, Ordering::SeqCst);
        self.counts.pid.store(worker.pid(), Ordering::SeqCst);
        Ok(worker)
    }

    /// The GPU worker, when the plan has one and it is not off: its `ready` is the probe (design 9). With
    /// Landlock's file rules and a GPU listed it stays as the worker; otherwise it is stopped, the reason logged,
    /// and the CPU worker runs for the rest of the service's life. One that fails before `ready` clears the shader
    /// cache (design 8). Its cache is cleared first unless it holds `whisper`'s programs.
    fn start_gpu(&mut self, builds: &Builds, whisper: Option<&CheckedFile>) -> Option<Worker> {
        let gpu = builds.gpu.as_ref().filter(|_| self.gpu != Gpu::Off)?;
        let level = if builds.gpu_asked { "warning" } else { "info" };
        let off = |owner: &mut Owner, why: &str| {
            owner.gpu = Gpu::Off;
            owner.on_gpu = None;
            owner.log(&format!(
                "earful: {level}: the GPU speech engine {why}; running on the CPU"
            ));
            None
        };
        // The cache also clears itself when its marker names no catalogue model, whatever this start is for (a
        // voice activity load first): a model from outside the catalogue, or a stop half way through a clear.
        let clear = self.distrust_cache || whisper.is_some_and(|m| !self.cache_holds(gpu, m));
        let fresh = match gpu.cache.as_ref().map(|cache| cache.prepared(clear)) {
            None => false,
            Some(Ok(fresh)) => fresh,
            Some(Err(e)) => return off(self, &format!("has no shader cache folder ({e})")),
        };
        self.distrust_cache = false;
        match self.start(gpu) {
            Ok(worker) => {
                let ready = worker.ready();
                let listed: Vec<(&str, &str)> = ready
                    .devices
                    .iter()
                    .map(|d| (d.kind.as_str(), d.description.as_str()))
                    .collect();
                let index = crate::variant::gpu_index(&listed);
                if !ready.sandbox.confined.contains(&Confined::Reads) {
                    let _ = worker.shutdown();
                    return off(
                        self,
                        "runs only with Landlock's file rules, which this system did not apply",
                    );
                }
                let Some((index, name)) =
                    index.and_then(|i| Some((u32::try_from(i).ok()?, listed[i].1.to_owned())))
                else {
                    let _ = worker.shutdown();
                    return off(self, "lists no GPU");
                };
                self.gpu = Gpu::InUse;
                self.gpu_name = Some(name);
                self.on_gpu = Some(index);
                // Only a folder this start emptied may take the first Whisper model's programs as its own.
                self.fresh_cache = fresh;
                Some(worker)
            }
            Err(e) => {
                if let Some(cache) = &gpu.cache {
                    let _ = cache.clear();
                }
                off(self, &format!("failed before it was ready ({e})"))
            }
        }
    }

    /// Whether `gpu`'s shader cache holds programs of `model` alone: a catalogue model's, the one it was last used
    /// for. A model from outside the catalogue never shares one (design 8).
    fn cache_holds(&self, gpu: &Build, model: &CheckedFile) -> bool {
        let Some(cache) = &gpu.cache else {
            return true;
        };
        model.is_catalogue()
            && cache
                .model()
                .is_some_and(|m| Some(m.as_str()) == file_name(model))
    }

    /// Before `model` is sent to a running GPU worker: unless its shader cache holds `model`'s programs alone (or
    /// it started with a cleared one and has had no Whisper model yet), the worker is stopped, so the next start
    /// clears the cache first (design 8: only workers that ran the same catalogue model share a cache).
    fn cache_for(&mut self, model: &CheckedFile) {
        if self.on_gpu.is_none() || self.worker.is_none() || self.fresh_cache {
            return;
        }
        let holds = self
            .setup
            .builds
            .as_ref()
            .ok()
            .and_then(|b| b.gpu.as_ref())
            .is_none_or(|gpu| self.cache_holds(gpu, model));
        if !holds && let Some(worker) = self.worker.take() {
            let _ = worker.shutdown();
            self.loaded.clear();
            self.on_gpu = None;
        }
    }

    /// The running GPU worker's shader cache.
    fn gpu_cache(&self) -> Option<super::vulkan::ShaderCache> {
        self.on_gpu?;
        self.setup.builds.as_ref().ok()?.gpu.as_ref()?.cache.clone()
    }

    /// After a crash of a GPU worker that passed the probe (design 9): the CPU worker for the rest of the service's
    /// life, `backend = "cpu"` saved through the hook unless `EARFUL_VARIANT` chose the build, and the note for the
    /// next outcome; whether it happened. Nothing for a CPU worker.
    fn gpu_fell_back(&mut self) -> bool {
        if self.on_gpu.is_none() {
            return false;
        }
        self.gpu = Gpu::Off;
        self.on_gpu = None;
        self.counts.on_gpu.store(false, Ordering::SeqCst);
        self.counts.fallback_note.store(true, Ordering::SeqCst);
        let forced = self.setup.builds.as_ref().is_ok_and(|b| b.forced);
        self.log(if forced {
            "earful: warning: the GPU speech engine crashed; Earful runs on the CPU until it restarts \
             (EARFUL_VARIANT chose the build, so the backend setting is left as it is)"
        } else {
            "earful: warning: the GPU speech engine crashed; Earful runs on the CPU from now on, and saved \
             backend = \"cpu\" (switch back in Voice: settings → Run on, or with `earful config set backend=auto`)"
        });
        if !forced {
            let hook = self
                .counts
                .fallback_hook
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            if let Some(hook) = hook {
                hook();
            }
        }
        true
    }

    /// A GPU worker that crashed: its shader cache is cleared, so the next one finds nothing it left (design 8).
    fn gpu_crashed(&mut self) {
        if let Some(cache) = self.gpu_cache() {
            let _ = cache.clear();
        }
    }

    fn ready_within(&self) -> Duration {
        match self.setup.policy {
            Policy::Engine => READY_WITHIN,
            #[cfg(any(test, feature = "test-mode"))]
            Policy::Scripted => SCRIPTED_WITHIN,
        }
    }

    /// A crash, or a deadline that passed (`charged` false): it counts for the backoff, and a crash charged to
    /// `file` counts towards that file's refusal.
    fn crashed(&mut self, file: Option<FileKey>, charged: bool) {
        self.crashes += 1;
        let wait = backoff(self.crashes);
        self.retry_at = (!wait.is_zero()).then(|| self.setup.clock.deadline(wait));
        if charged && let Some(file) = file {
            self.charges.add(file);
        }
    }

    /// After a failed request: what it counts as (design 10), and a worker that was killed is dropped, so the next
    /// request starts another.
    fn failed(&mut self, error: &WorkerError, file: Option<FileKey>) {
        match error {
            // A reply over the text or segment budget is not the file's fault (a repetition loop on a good model).
            WorkerError::Violation(v) => self.crashed(file, v.is_gpu_crash()),
            // A write past its timeout is a hang, not a crash: the worker stopped reading (design 5).
            WorkerError::Write(e) => self.crashed(
                file,
                !matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ),
            ),
            WorkerError::TimedOut(_) => self.crashed(None, false),
            // An end before `ready` counts as the end of the channel did.
            WorkerError::Stopped { .. } => self.crashed(file, true),
            // The service's own bug, a file changed under the load, a start that could not happen, or the engine's
            // own answer: none is a crash.
            WorkerError::Misuse(_)
            | WorkerError::Changed
            | WorkerError::Start(_)
            | WorkerError::LoadFailed(_)
            | WorkerError::Failed(_)
            | WorkerError::Cancelled => {}
        }
        let crash = match error {
            WorkerError::Violation(v) => v.is_gpu_crash(),
            WorkerError::Stopped { .. } => true,
            WorkerError::Write(e) => !matches!(
                e.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            ),
            _ => false,
        };
        // A GPU worker killed at a deadline is not a crash for the move to the CPU (design 9), but one that hangs on
        // purpose must not keep its programs either (design 8).
        let killed = self.worker.as_ref().is_some_and(Worker::killed);
        if crash || killed {
            self.gpu_crashed();
        }
        // Only a crash moves Earful to the CPU: a deadline, or a reply over the budget, does not (design 9).
        if crash && self.gpu_fell_back() {
            self.gpu_crashed_here = true;
        }
        if killed {
            self.worker = None;
            self.loaded.clear();
        }
    }

    /// Sends `model` for `role` unless the worker holds it; whether it is multilingual (always false for the voice
    /// activity model), and the file's identity.
    fn load(
        &mut self,
        role: Role,
        model: &CheckedFile,
        threads: u32,
        until: Option<Duration>,
        cancel: Option<&CancelToken>,
    ) -> Result<(bool, FileKey), TranscribeError> {
        let load_error = |message: String| TranscribeError::Load {
            model: model.path.clone(),
            message,
        };
        // Under Landlock the engine can read only beneath the models folder, which the kernel checks against the
        // file's real place, so a link elsewhere would fail there; it is refused here on every kernel (task 4.7).
        if !beneath(&model.path, &self.setup.models) {
            return Err(load_error(format!(
                "the file is not in the models folder ({}), so the speech engine may not read it",
                self.setup.models.display()
            )));
        }
        // The open file that was checked: the engine reads it, not whatever is at the path by then (design 7).
        let opened = model.open()?;
        let file = key(opened.id());
        if role == Role::Whisper {
            self.cache_for(model);
        }
        let device = match role {
            Role::Whisper if !model.cpu_only() => self.on_gpu,
            _ => None,
        };
        let held = Held {
            role,
            file,
            device,
            threads,
        };
        if self.charges.of(file) >= CHARGES {
            return Err(load_error(
                "the speech engine stopped three times in a row with this model; choose another model in Voice: settings"
                    .into(),
            ));
        }
        if let Some(&(_, multilingual)) = self.loaded.iter().find(|(h, _)| *h == held) {
            return Ok((multilingual, file));
        }
        let whisper = (role == Role::Whisper).then_some(model);
        self.worker(until, cancel, whisper)?;
        let reads = self
            .worker
            .as_ref()
            .is_some_and(|w| w.ready().sandbox.confined.contains(&Confined::Reads));
        // A model from outside the catalogue needs Landlock's file rules (design 4, Q1).
        if !model.is_catalogue() && !reads {
            return Err(load_error(
                "this model is not from Earful's catalogue, and on this system the speech engine cannot be kept \
                 from reading other files (no Landlock); only catalogue models load here"
                    .into(),
            ));
        }
        // A worker that just started may be another build than the one `held` was worked out for.
        let device = match role {
            Role::Whisper if !model.cpu_only() => self.on_gpu,
            _ => None,
        };
        let held = Held { device, ..held };
        let worker = self
            .worker
            .as_mut()
            .ok_or_else(|| start_failed("no worker"))?;
        let loaded = worker.load(role, &opened, device, threads, load_within(file.size));
        if let Err(e) = &loaded {
            self.failed(e, Some(file));
        }
        match loaded {
            Ok(loaded) => {
                self.counts.loads.fetch_add(1, Ordering::SeqCst);
                #[cfg(any(test, feature = "test-mode"))]
                match role {
                    Role::Whisper => &self.counts.whisper_loads,
                    Role::Vad => &self.counts.vad_loads,
                }
                .fetch_add(1, Ordering::SeqCst);
                if role == Role::Whisper {
                    let vulkan = loaded.backend == earful_engine_ipc::message::Backend::Vulkan;
                    self.counts.on_gpu.store(vulkan, Ordering::SeqCst);
                    // Logged once a model runs there, so the log and `hello` agree.
                    if vulkan && !self.logged_gpu {
                        self.logged_gpu = true;
                        let name = self.gpu_name.clone().unwrap_or_default();
                        self.log(&format!("earful: info: whisper runs on the GPU ({name})"));
                    }
                    if let Some(cache) = self.gpu_cache() {
                        let name = file_name(model).filter(|_| model.is_catalogue());
                        if let Err(e) = cache.set_model(name) {
                            // A cache that cannot say whose programs it holds is not trusted: cleared now, and
                            // again before the next GPU worker.
                            self.log(&format!(
                                "earful: warning: the GPU shader cache cannot record its model ({e}); it is \
                                 cleared"
                            ));
                            let _ = cache.clear();
                            self.distrust_cache = true;
                        }
                        self.fresh_cache = false;
                    }
                }
                // One model per role: the worker drops the old one first.
                self.loaded.retain(|(h, _)| h.role != role);
                self.loaded.push((held, loaded.multilingual));
                // The voice activity model's crashes come at its load, so a load that works clears them.
                if role == Role::Vad {
                    self.charges.clear(file);
                }
                Ok((loaded.multilingual, file))
            }
            Err(WorkerError::LoadFailed(message)) => {
                worker_said(
                    &format!("it could not load {}", model.path.display()),
                    &message,
                );
                Err(load_error(
                    "the speech engine could not load this model; choose another model in Voice: settings".into(),
                ))
            }
            Err(WorkerError::Changed) => Err(load_error(
                "the model file changed while it was loaded; try again".into(),
            )),
            Err(e) => Err(TranscribeError::Engine(e.plain(), e.to_string())),
        }
    }

    /// The Whisper model, sent unless held; whether it is multilingual, and its file.
    fn whisper(
        &mut self,
        model: &CheckedFile,
        until: Option<Duration>,
        cancel: Option<&CancelToken>,
    ) -> Result<(bool, FileKey), TranscribeError> {
        let threads = u32::try_from(crate::transcribe::threads()).unwrap_or(1);
        #[cfg(any(test, feature = "test-mode"))]
        let threads = self.setup.threads.unwrap_or(threads);
        self.load(Role::Whisper, model, threads, until, cancel)
    }

    fn transcribe(&mut self, request: &Request) -> Result<Transcript, TranscribeError> {
        if request.cancel.is_cancelled() {
            return Err(TranscribeError::Cancelled);
        }
        self.reap_if_exited();
        match self.setup.policy {
            Policy::Engine => self.engine(request),
            #[cfg(any(test, feature = "test-mode"))]
            Policy::Scripted => self.scripted(request),
        }
    }

    /// One whole job, within `within` from now; `whisper` is the file a crash is charged to.
    fn job(
        &mut self,
        begin: Begin,
        audio: &[f32],
        request: &Request,
        within: Duration,
        whisper: Option<FileKey>,
    ) -> Result<Vec<SegmentResult>, TranscribeError> {
        // Back to the 16-bit samples the recording was made of (`Recording::to_f32`'s inverse).
        let samples: Vec<i16> = audio
            .iter()
            .map(|&s| crate::audio::convert::to_i16(s))
            .collect();
        let until = self.now() + within;
        #[cfg(any(test, feature = "test-mode"))]
        let counts = Arc::clone(&self.counts);
        let worker = self.worker(Some(until), Some(&request.cancel), None)?;
        // A cancel that came while the worker started or loaded: nothing is sent.
        if request.cancel.is_cancelled() {
            return Err(TranscribeError::Cancelled);
        }
        #[cfg(any(test, feature = "test-mode"))]
        counts.jobs.fetch_add(1, Ordering::SeqCst);
        let ran = worker.run(begin, &samples, &request.cancel, within);
        match &ran {
            Ok(_) => {
                // A job that finishes resets the backoff and its model's charges.
                self.crashes = 0;
                self.retry_at = None;
                if let Some(file) = whisper {
                    self.charges.clear(file);
                }
            }
            Err(e) => self.failed(e, whisper),
        }
        ran.map_err(|e| match e {
            WorkerError::Cancelled => TranscribeError::Cancelled,
            WorkerError::Failed(message) => {
                worker_said("the job failed", &message);
                TranscribeError::Engine(
                    Plain::CouldNotTranscribe,
                    "the speech engine said the job failed".into(),
                )
            }
            e => TranscribeError::Engine(e.plain(), e.to_string()),
        })
    }

    fn engine(&mut self, request: &Request) -> Result<Transcript, TranscribeError> {
        #[cfg(any(test, feature = "test-mode"))]
        self.decided(Vec::new());
        if !silence::has_sound(&request.audio) {
            return Ok(Transcript::NoSpeech);
        }
        let vad = match &request.vad {
            Vad::Off => false,
            Vad::File(file) => {
                self.voice_activity(file, &request.cancel)?;
                true
            }
            #[cfg(any(test, feature = "test-mode"))]
            Vad::Own => {
                self.voice_activity(
                    &CheckedFile::unchecked(vad::model_path(&request.model.path)),
                    &request.cancel,
                )?;
                true
            }
        };
        // The backoff before the start waits at most the stage's deadline: here, the shortest a job may have.
        let until = self.now() + job_within(0, &request.model.path);
        let (multilingual, whisper) =
            self.whisper(&request.model, Some(until), Some(&request.cancel))?;
        // An English-only model always transcribes English (speech-transcription spec, "Language").
        let language = match (&request.language, multilingual) {
            (_, false) => Some("en".to_owned()),
            (Language::Auto, true) => None,
            (Language::Code(code), true) if known_language(code) => Some(code.clone()),
            (Language::Code(code), true) => {
                return Err(TranscribeError::Inference(format!(
                    "unknown language {code:?}"
                )));
            }
        };
        let begin = Begin {
            job: 0,
            mode: Mode::Whole,
            language,
            prompt: initial_prompt(&request.vocabulary),
            vad,
        };
        let within = job_within(request.audio.len(), &request.model.path);
        let results = self.job(begin, &request.audio, request, within, Some(whisper))?;
        // The per-segment rule measures each segment against the sound threshold of the whole recording.
        let threshold = silence::sound_threshold(&request.audio);
        let Some(SegmentResult::Speech(segment)) = results.into_iter().next() else {
            return Ok(Transcript::NoSpeech);
        };
        let len = request.audio.len();
        let (start, end) = (
            (segment.span.start as usize).min(len),
            (segment.span.end as usize).min(len),
        );
        let heard = &request.audio[start..end.max(start)];
        let segments: Vec<silence::Segment> = segment
            .pieces
            .into_iter()
            .map(|p| silence::Segment {
                text: p.text,
                start: (p.start as usize).saturating_sub(start),
                end: (p.end as usize).saturating_sub(start),
            })
            .collect();
        #[cfg(any(test, feature = "test-mode"))]
        self.decided(
            segments
                .iter()
                .map(|s| silence::Decision {
                    segment: s.clone(),
                    kept: silence::keeps(s, heard, threshold),
                })
                .collect(),
        );
        Ok(silence::decide(&segments, heard, threshold))
    }

    #[cfg(any(test, feature = "test-mode"))]
    /// Keeps the last request's segments and decisions for [`WorkerTranscriber::last_segments`].
    fn decided(&self, decisions: Vec<silence::Decision>) {
        *self
            .counts
            .decisions
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = decisions;
    }

    /// The voice activity model, sent unless held; a missing file is a load error, as before the worker.
    fn voice_activity(
        &mut self,
        file: &CheckedFile,
        cancel: &CancelToken,
    ) -> Result<(), TranscribeError> {
        if vad::check_file(&file.path) == vad::VadFile::Missing {
            return Err(TranscribeError::Load {
                model: file.path.clone(),
                message: "the voice activity model is not installed; install a model to add it"
                    .into(),
            });
        }
        let until = self.now() + load_within(0);
        self.load(Role::Vad, file, 1, Some(until), Some(cancel))
            .map(drop)
    }

    #[cfg(any(test, feature = "test-mode"))]
    fn scripted(&mut self, request: &Request) -> Result<Transcript, TranscribeError> {
        let begin = Begin {
            job: 0,
            mode: Mode::Whole,
            language: None,
            prompt: None,
            vad: false,
        };
        // A job without audio gets no reply but `done`; the scripted transcriber answered every request.
        let audio: &[f32] = if request.audio.is_empty() {
            &[0.0]
        } else {
            &request.audio
        };
        match self
            .job(begin, audio, request, SCRIPTED_WITHIN, None)?
            .into_iter()
            .next()
        {
            // The scripted worker sends a line a piece, since a reply holds no control characters.
            Some(SegmentResult::Speech(segment)) => Ok(Transcript::Text(
                segment
                    .pieces
                    .into_iter()
                    .map(|p| p.text)
                    .collect::<Vec<_>>()
                    .join("\n"),
            )),
            _ => Ok(Transcript::NoSpeech),
        }
    }
}

/// Whether `path` resolves beneath `folder`, links followed.
fn beneath(path: &Path, folder: &Path) -> bool {
    match (std::fs::canonicalize(path), std::fs::canonicalize(folder)) {
        (Ok(path), Ok(folder)) => path.starts_with(folder),
        // A model that does not exist is the open's to report.
        (Err(_), _) => true,
        (Ok(_), Err(_)) => false,
    }
}

/// A model's file name, which names a catalogue model.
fn file_name(model: &CheckedFile) -> Option<&str> {
    model.path.file_name().and_then(|n| n.to_str())
}

/// Why the CPU worker `build` did not start: a broken install when it cannot be run at all or is of another version
/// (design 10a), else the engine's failure.
fn start_error(build: &Build, e: WorkerError, version: &str) -> TranscribeError {
    let file = build
        .installed()
        .unwrap_or(&build.binary)
        .display()
        .to_string();
    match e {
        // A system that will not execute it (a `noexec` mount, no execute permission) cannot run it; any other
        // failure to start it is a broken install, as `version --json` says (#236 review).
        WorkerError::Start(io) => match crate::worker::report::start_problem(&file, &io) {
            crate::worker::report::Problem::Unavailable(why) => TranscribeError::Unavailable(why),
            _ => TranscribeError::Install(format!("the speech engine {file} cannot start ({io})")),
        },
        WorkerError::Violation(earful_engine_ipc::Violation::Version {
            version: theirs,
            ipc,
        }) => TranscribeError::Install(format!(
            "the speech engine {file} is version {theirs} (protocol {ipc}), not {version}"
        )),
        // It ended before `ready`: by `version --json`'s rule, its own refusal line or SIGILL means it cannot run
        // here; anything else is a broken install.
        WorkerError::Stopped {
            status: Some(status),
            last_line,
        } => match crate::worker::report::stopped(status, &last_line) {
            (true, why) => TranscribeError::Unavailable(format!("{file}: {why}")),
            (false, why) => {
                TranscribeError::Install(format!("{file} stopped before it was ready: {why}"))
            }
        },
        // It closed its channel but was still running after the grace, and was killed: nothing it said explains
        // it, so it is a broken install too.
        WorkerError::Stopped { status: None, .. } => TranscribeError::Install(format!(
            "{file} closed its channel before it was ready and did not exit"
        )),
        e => TranscribeError::Engine(e.plain(), e.to_string()),
    }
}

/// What the worker said about `what`, on stderr only, as its stderr is (`log::engine`): a worker holds the
/// transcript, and the words of one that misbehaves must not reach the log file (add-service-log design 2).
fn worker_said(what: &str, message: &str) {
    eprintln!("earful-transcribe: {what}: {message}");
}

fn start_failed(why: &str) -> TranscribeError {
    TranscribeError::Engine(
        Plain::CouldNotStart,
        format!("the speech engine could not start: {why}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::clock::FakeClock;
    use earful_engine_ipc::Violation;

    fn owner(clock: Arc<FakeClock>) -> Owner {
        Owner {
            setup: Setup {
                builds: Err("no worker in these tests".into()),
                models: PathBuf::from("/nonexistent"),
                version: String::new(),
                policy: Policy::Engine,
                clock,
                log: Arc::new(|_: &str| {}),
                threads: None,
            },
            supervisor: Supervisor::new().unwrap(),
            counts: Arc::new(Counts::default()),
            worker: None,
            loaded: Vec::new(),
            crashes: 0,
            retry_at: None,
            charges: Charges::default(),
            gpu: Gpu::Untried,
            gpu_crashed_here: false,
            on_gpu: None,
            fresh_cache: false,
            warned_reads: false,
            gpu_name: None,
            logged_gpu: false,
            distrust_cache: false,
        }
    }

    fn file(ino: u64) -> FileKey {
        FileKey {
            dev: 1,
            ino,
            size: 10,
            ctime: 0,
            ctime_nsec: 0,
            mtime: 0,
            mtime_nsec: 0,
        }
    }

    /// Before `ready`, a worker of another version (an older protocol's `ready` included, which the checker reads
    /// for its version first) and one that closed its channel and was killed after the grace are broken installs,
    /// as `version --json` says, not a model's failure (#237 review).
    #[test]
    fn a_worker_of_another_version_or_one_that_never_got_ready_is_a_broken_install() {
        let build = Build::new(PathBuf::from("/x/earful-transcribe"), vec![]);
        let older = WorkerError::Violation(Violation::Version {
            version: "0.1.2".into(),
            ipc: 1,
        });
        assert!(
            matches!(start_error(&build, older, "0.1.2"), TranscribeError::Install(ref why) if why.contains("protocol 1")),
        );
        let killed = WorkerError::Stopped {
            status: None,
            last_line: String::new(),
        };
        let e = start_error(&build, killed, "0.1.2");
        assert!(
            matches!(e, TranscribeError::Install(ref why) if why.contains("/x/earful-transcribe")),
            "{e:?}"
        );
    }

    #[test]
    fn a_jobs_factor_follows_the_model_family_not_the_file_size() {
        let of = |name: &str| factor(Path::new("/models").join(name).as_path());
        assert_eq!((of("ggml-tiny.en.bin"), of("ggml-base.bin")), (3, 3));
        assert_eq!(of("ggml-small.en.bin"), 6);
        assert_eq!(of("ggml-medium.bin"), 10);
        // A quantized large model is as slow per layer as its family, whatever its size.
        assert_eq!(of("ggml-large-v3-turbo.bin"), 15);
        assert_eq!(of("ggml-large-v3-q5_0.bin"), 15);
        // A file of any other name gets the safe, largest factor.
        assert_eq!((of("model.bin"), of("ggml-.bin"), of("")), (15, 15, 15));
        assert_eq!(
            job_within(16_000 * 60, Path::new("ggml-base.bin")),
            backoff(7) * 6,
            "a minute of audio on base: three minutes"
        );
    }

    #[test]
    fn starts_back_off_after_two_crashes_in_a_row_up_to_half_a_minute() {
        let waits: Vec<u64> = (0..10).map(|n| backoff(n).as_secs()).collect();
        assert_eq!(waits, [0, 0, 1, 2, 4, 8, 16, 30, 30, 30]);
    }

    #[test]
    fn crashes_and_violations_are_charged_but_deadlines_budgets_and_misuse_are_not() {
        let mut o = owner(Arc::new(FakeClock::new()));
        let f = file(1);
        o.failed(&WorkerError::Misuse("a bug of the service's"), Some(f));
        o.failed(&WorkerError::Changed, Some(f));
        o.failed(&WorkerError::LoadFailed("not a model".into()), Some(f));
        assert_eq!((o.crashes, o.charges.of(f)), (0, 0), "none is a crash");
        o.failed(&WorkerError::TimedOut(crate::worker::Stage::Job), Some(f));
        o.failed(&WorkerError::Violation(Violation::TooMuchText), Some(f));
        o.failed(&WorkerError::Violation(Violation::TooManySegments), Some(f));
        // A write past its timeout: the worker stopped reading, a hang.
        for kind in [std::io::ErrorKind::WouldBlock, std::io::ErrorKind::TimedOut] {
            o.failed(&WorkerError::Write(kind.into()), Some(f));
        }
        assert_eq!(
            (o.crashes, o.charges.of(f)),
            (5, 0),
            "they count for the backoff only"
        );
        o.failed(&WorkerError::Violation(Violation::NotReady), Some(f));
        o.failed(
            &WorkerError::Write(std::io::ErrorKind::BrokenPipe.into()),
            Some(f),
        );
        assert_eq!((o.crashes, o.charges.of(f)), (7, 2));
        assert_eq!(o.charges.of(file(2)), 0, "only that file");
    }

    #[test]
    fn a_dictation_does_not_wait_for_the_backoff_past_its_deadline_and_a_preload_never_waits() {
        // On the fake clock a wait that should not happen would never end: the hang ceiling fails it instead.
        crate::hang::within("the backoff", || {
            let clock = Arc::new(FakeClock::new());
            let mut o = owner(Arc::clone(&clock));
            for _ in 0..7 {
                o.crashed(None, false);
            }
            let wait = backoff(7);
            let keeps = Err(TranscribeError::Engine(
                Plain::KeepsStopping,
                "the speech engine keeps stopping".into(),
            ));
            let until = clock.now() + wait / 2;
            assert_eq!(o.worker(Some(until), None, None).map(drop), keeps);
            assert_eq!(o.worker(None, None, None).map(drop), keeps);
            // Past the backoff the start is tried (and fails here, for want of a worker binary: a broken install).
            clock.advance(wait);
            assert_eq!(
                o.worker(None, None, None).map(drop),
                Err(TranscribeError::Install("no worker in these tests".into()))
            );
        });
    }
}
