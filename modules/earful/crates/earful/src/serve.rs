//! `earful serve`: the service process (ADR 0007). Takes the lock in the runtime folder, listens, writes
//! `connection.json`, serves until stopped or idle, then removes the connection file and the lock.

use std::io;
use std::time::{Duration, Instant};

use tokio::signal::unix::{SignalKind, signal};

use crate::config;
use crate::paths::Paths;
use crate::runtime::{self, DirError, InstanceLock, LockError};
use crate::server::{Exit, Options, Server};
use crate::session::Deps;

/// How `serve` ended.
#[derive(Debug)]
pub enum Outcome {
    /// It ran and stopped.
    Stopped(Exit),
    /// Another service holds the lock; this one did nothing.
    AlreadyRunning,
}

/// Why `serve` could not run.
#[derive(Debug)]
pub enum ServeError {
    /// The runtime folder cannot be used.
    Dir(DirError),
    /// Anything else (the lock, the config, the listener).
    Io(io::Error),
}

impl std::fmt::Display for ServeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ServeError::Dir(err) => write!(f, "{err}"),
            ServeError::Io(err) => write!(f, "{err}"),
        }
    }
}

/// How long a new service waits for a lock that a stopping service still holds. A stopping service removes
/// `connection.json` first and releases the lock within about a second; a starting one holds the lock without a
/// connection file only for milliseconds.
const LOCK_WAIT: Duration = Duration::from_secs(2);

/// Takes the lock. While another service holds it and has written `connection.json`, that service is running
/// and this one gives up at once. While it holds it without the file, it is starting or stopping, so this waits
/// up to [`LOCK_WAIT`] for it to finish.
fn acquire(paths: &Paths) -> Result<Option<InstanceLock>, io::Error> {
    let deadline = Instant::now() + LOCK_WAIT;
    loop {
        match InstanceLock::acquire(&paths.runtime_dir) {
            Ok(lock) => return Ok(Some(lock)),
            Err(LockError::Io(err)) => return Err(err),
            Err(LockError::Held) => {
                if runtime::read_connection(&paths.runtime_dir).is_some()
                    || Instant::now() >= deadline
                {
                    return Ok(None);
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }
}

/// What the service records from and transcribes with.
#[derive(Debug, Clone, Default)]
pub enum Engine {
    /// The microphone and Whisper.
    #[default]
    System,
    /// Test mode (ADR 0021): the audio and results of this test script.
    #[cfg(feature = "test-mode")]
    Script(std::path::PathBuf),
}

/// Runs the service in this process until it stops.
pub fn run(paths: &Paths, engine: &Engine) -> Result<Outcome, ServeError> {
    protect_self().map_err(ServeError::Io)?;
    let parts = deps(paths, engine).map_err(ServeError::Io)?;
    runtime::ensure_dir(&paths.runtime_dir).map_err(ServeError::Dir)?;
    let Some(lock) = acquire(paths).map_err(ServeError::Io)? else {
        return Ok(Outcome::AlreadyRunning);
    };
    let result = serve_locked(paths, parts);
    lock.release();
    result.map(Outcome::Stopped).map_err(ServeError::Io)
}

/// Makes the service not dumpable before it holds anything (isolate-speech-engine design 2b): its `/proc/<pid>/mem`,
/// `environ`, `maps` and `fd` are then closed to every other process of the same user, the worker included, and its
/// memory (audio, text, the token) stays out of core dumps. Debug and test-mode builds stay dumpable: the tests'
/// watchdogs and leftover checks find a service by its environment. Release builds are optimised and have no test
/// mode (`release-features-check`); the release smoke test checks the release service.
fn protect_self() -> io::Result<()> {
    #[cfg(not(any(debug_assertions, feature = "test-mode")))]
    rustix::process::set_dumpable_behavior(rustix::process::DumpableBehavior::NotDumpable)?;
    Ok(())
}

/// Leaves the caller's session, so the service has no controlling terminal (design 1). Clients that start the
/// service pass `--detach`. Fails when this process leads a process group, as a shell's foreground job does.
pub fn detach() -> io::Result<()> {
    rustix::process::setsid()
        .map(|_| ())
        .map_err(io::Error::from)
}

/// What the service runs with besides its paths and config: the session engine's parts and, from a test script,
/// a model catalogue and its loopback downloads.
struct Parts {
    deps: Deps,
    catalogue: Option<crate::models::catalogue::Catalogue>,
    /// The version to report, when a test script sets it (test mode only).
    version: Option<String>,
    /// The backends `hello` lists, when a test script sets `gpu_support` (test mode only).
    backends: Option<Vec<earful_proto::types::Backend>>,
    /// Test mode's log of the protocol traffic, next to the script.
    traffic: Option<std::sync::Arc<dyn crate::server::Traffic>>,
}

/// The parts for `engine`; a test script that cannot be read stops `serve` before it locks.
fn deps(paths: &Paths, engine: &Engine) -> io::Result<Parts> {
    let runtime_dir = Some(paths.runtime_dir.clone());
    match engine {
        Engine::System => Ok(Parts {
            deps: Deps {
                transcriber: release_worker(paths)?,
                ..Deps::system(runtime_dir)
            },
            catalogue: None,
            version: None,
            backends: None,
            traffic: None,
        }),
        #[cfg(feature = "test-mode")]
        Engine::Script(file) => {
            let invalid = |why: String| io::Error::new(io::ErrorKind::InvalidData, why);
            let script = crate::transcribe::Script::load(file).map_err(invalid)?;
            crate::log_line!("earful: test mode, script {}", file.display());
            std::thread::sleep(Duration::from_millis(script.start_delay_ms));
            let log = file.with_file_name(crate::session::testmode::PROTOCOL_LOG);
            let traffic = crate::session::testmode::ProtocolLog::open(&log)
                .map_err(|e| io::Error::new(e.kind(), format!("{}: {e}", log.display())))?;
            Ok(Parts {
                traffic: Some(std::sync::Arc::new(traffic)),
                version: Some(script.reported_version()),
                backends: script
                    .gpu_support
                    .then(|| crate::variant::backends_of(true)),
                catalogue: crate::transcribe::script::catalogue(&script).map_err(invalid)?,
                deps: crate::session::testmode::scripted_worker(
                    &script,
                    runtime_dir,
                    crate::session::testmode::worker(
                        file,
                        paths.models_dir.clone(),
                        script.gpu_worker.is_some(),
                        // The config's own errors are `serve`'s to report, after this.
                        config::load(&paths.config_file)
                            .map_or_else(|_| Default::default(), |c| c.backend),
                    )
                    .map_err(invalid)?,
                )
                .map_err(invalid)?,
            })
        }
    }
}

/// The speech engine worker of this install (isolate-speech-engine design 5, 9): its builds pinned now, before the
/// service serves, and chosen by `EARFUL_VARIANT` and `backend` (the config's own errors are `serve`'s to report,
/// after this). A broken install is logged here and ends each dictation with `error_internal`.
fn release_worker(paths: &Paths) -> io::Result<std::sync::Arc<dyn crate::transcribe::Transcriber>> {
    let backend =
        config::load(&paths.config_file).map_or_else(|_| Default::default(), |c| c.backend);
    let forced = std::env::var(crate::variant::OVERRIDE_ENV)
        .ok()
        .and_then(|v| crate::variant::Variant::parse(&v));
    let exe = std::env::current_exe()?;
    let setup = crate::worker::choice::setup(
        &exe,
        paths.models_dir.clone(),
        forced,
        backend,
        crate::worker::vulkan::cache_home().as_deref(),
        |name| std::env::var_os(name),
        std::sync::Arc::new(|line: &str| crate::log::engine(line)),
    );
    Ok(std::sync::Arc::new(crate::worker::WorkerTranscriber::new(
        setup,
    )?))
}

fn serve_locked(paths: &Paths, parts: Parts) -> io::Result<Exit> {
    // Only the service that holds the lock: one that lost the race must not stop the running one's `wl-copy`.
    crate::sink::clipboard::stop_left_behind(&paths.runtime_dir);
    let config = config::load(&paths.config_file).map_err(|err| match err {
        config::ConfigError::Io(err) => err,
        config::ConfigError::Invalid(invalid) => io::Error::new(
            io::ErrorKind::InvalidData,
            format!("config.toml: {invalid}"),
        ),
    })?;
    // `backend = "gpu"` in an install without the Vulkan worker build (add-backend-setting design 2).
    if let Some(warning) = crate::variant::use_setting(config.backend) {
        crate::log_line!("earful: warning: {warning}");
    }
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    let exit = rt.block_on(async {
        let mut options = Options {
            engine: parts.deps,
            traffic: parts.traffic,
            ..Options::for_paths(config, paths)
        };
        if let Some(version) = parts.version {
            options.service_version = version;
        }
        if let Some(backends) = parts.backends {
            options.backends = backends;
        }
        if let Some(catalogue) = parts.catalogue {
            options.catalogue = catalogue;
            // A script's catalogue is served by a local fixture server (test-mode builds only).
            #[cfg(feature = "test-mode")]
            {
                options.fetch.allow_loopback_http = true;
            }
        }
        let server = Server::bind(options).await?;
        // Before the connection file is written: a client may stop the service as soon as it sees it.
        let mut term = signal(SignalKind::terminate())?;
        let mut int = signal(SignalKind::interrupt())?;
        let mut hup = signal(SignalKind::hangup())?;
        // What whisper runs on: `choice::setup` logged the worker build at start, the transcriber logs a load that
        // lands on the GPU (isolate-speech-engine design 9).
        let info = server.connection_info();
        // A connection file left by a crashed service is replaced here; we hold the lock, so it is not live.
        runtime::write_connection(&paths.runtime_dir, &info)?;
        crate::log_line!("earful: listening on {} (pid {})", info.url, info.pid);
        let shutdown = async move {
            tokio::select! {
                _ = term.recv() => {}
                _ = int.recv() => {}
                _ = hup.recv() => {}
            }
        };
        let dir = paths.runtime_dir.clone();
        let token = info.token.clone();
        let exit = server
            .run(shutdown, move || runtime::remove_connection(&dir, &token))
            .await;
        Ok(exit)
    });
    shut_down(rt, SHUTDOWN_WAIT);
    exit
}

/// How long the exit waits for blocking tasks still running, such as a microphone release (a cancel does not
/// wait for one) or a transcription stopping. A sound server that never closes the stream cannot keep the process.
const SHUTDOWN_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

/// Shuts `rt` down, waiting at most `wait` for its blocking tasks; the process exits anyway after that.
fn shut_down(rt: tokio::runtime::Runtime, wait: std::time::Duration) {
    rt.shutdown_timeout(wait);
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    #[test]
    fn shutting_down_does_not_wait_for_a_release_that_never_ends() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            // A release stuck in the sound server, which only the process exit ends.
            drop(tokio::task::spawn_blocking(|| {
                std::thread::sleep(Duration::from_secs(3600))
            }));
        });
        crate::hang::within("the shutdown", move || {
            // timing: the shutdown's own grace, which this test is about
            super::shut_down(rt, Duration::from_millis(200))
        });
    }
}
