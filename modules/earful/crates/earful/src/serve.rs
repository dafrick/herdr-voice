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
    /// Test mode (ADR 0018): the audio and results of this test script.
    #[cfg(feature = "test-mode")]
    Script(std::path::PathBuf),
}

/// Runs the service in this process until it stops.
pub fn run(paths: &Paths, engine: &Engine) -> Result<Outcome, ServeError> {
    let deps = deps(paths, engine).map_err(ServeError::Io)?;
    runtime::ensure_dir(&paths.runtime_dir).map_err(ServeError::Dir)?;
    let Some(lock) = acquire(paths).map_err(ServeError::Io)? else {
        return Ok(Outcome::AlreadyRunning);
    };
    let result = serve_locked(paths, deps);
    lock.release();
    result.map(Outcome::Stopped).map_err(ServeError::Io)
}

/// Leaves the caller's session, so the service has no controlling terminal (design 1). Clients that start the
/// service pass `--detach`. Fails when this process leads a process group, as a shell's foreground job does.
pub fn detach() -> io::Result<()> {
    rustix::process::setsid()
        .map(|_| ())
        .map_err(io::Error::from)
}

/// The session engine's parts for `engine`; a test script that cannot be read stops `serve` before it locks.
fn deps(paths: &Paths, engine: &Engine) -> io::Result<Deps> {
    let runtime_dir = Some(paths.runtime_dir.clone());
    match engine {
        Engine::System => Ok(Deps::system(runtime_dir)),
        #[cfg(feature = "test-mode")]
        Engine::Script(file) => {
            let invalid = |why: String| io::Error::new(io::ErrorKind::InvalidData, why);
            let script = crate::transcribe::Script::load(file).map_err(invalid)?;
            eprintln!("earful: test mode, script {}", file.display());
            crate::session::testmode::scripted(&script, runtime_dir).map_err(invalid)
        }
    }
}

fn serve_locked(paths: &Paths, deps: Deps) -> io::Result<Exit> {
    let config = config::load(&paths.config_file).map_err(|err| match err {
        config::ConfigError::Io(err) => err,
        config::ConfigError::Invalid(invalid) => io::Error::new(
            io::ErrorKind::InvalidData,
            format!("config.toml: {invalid}"),
        ),
    })?;
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    rt.block_on(async {
        let server = Server::bind(Options {
            engine: deps,
            ..Options::for_paths(config, paths)
        })
        .await?;
        // Before the connection file is written: a client may stop the service as soon as it sees it.
        let mut term = signal(SignalKind::terminate())?;
        let mut int = signal(SignalKind::interrupt())?;
        let mut hup = signal(SignalKind::hangup())?;
        let build = crate::variant::this_build();
        let backend = match server.backend() {
            earful_proto::types::Backend::Vulkan => "Vulkan",
            _ => "the CPU",
        };
        eprintln!(
            "earful: info: whisper runs on {backend} ({} build, CPU code for {})",
            build.name(),
            crate::variant::cpu_level()
        );
        let info = server.connection_info();
        // A connection file left by a crashed service is replaced here; we hold the lock, so it is not live.
        runtime::write_connection(&paths.runtime_dir, &info)?;
        eprintln!("earful: listening on {} (pid {})", info.url, info.pid);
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
    })
}
