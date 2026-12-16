//! `earful serve`: the service process (ADR 0007). Takes the lock in the runtime folder, listens, writes
//! `connection.json`, serves until stopped or idle, then removes the connection file and the lock.

use std::io;

use tokio::signal::unix::{SignalKind, signal};

use crate::config;
use crate::paths::Paths;
use crate::runtime::{self, InstanceLock, LockError};
use crate::server::{Exit, Options, Server};

/// How `serve` ended.
#[derive(Debug)]
pub enum Outcome {
    /// It ran and stopped.
    Stopped(Exit),
    /// Another service holds the lock; this one did nothing.
    AlreadyRunning,
}

/// Runs the service in this process until it stops.
pub fn run(paths: &Paths) -> io::Result<Outcome> {
    runtime::ensure_dir(&paths.runtime_dir)?;
    let lock = match InstanceLock::acquire(&paths.runtime_dir) {
        Ok(lock) => lock,
        Err(LockError::Held) => return Ok(Outcome::AlreadyRunning),
        Err(LockError::Io(err)) => return Err(err),
    };
    let result = serve_locked(paths);
    lock.release();
    result.map(Outcome::Stopped)
}

fn serve_locked(paths: &Paths) -> io::Result<Exit> {
    let config = config::load(&paths.config_file)?;
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    rt.block_on(async {
        let server = Server::bind(Options::new(config)).await?;
        let info = server.connection_info();
        // A connection file left by a crashed service is replaced here; we hold the lock, so it is not live.
        runtime::write_connection(&paths.runtime_dir, &info)?;
        eprintln!("earful: listening on {} (pid {})", info.url, info.pid);
        let mut term = signal(SignalKind::terminate())?;
        let mut int = signal(SignalKind::interrupt())?;
        let mut hup = signal(SignalKind::hangup())?;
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
