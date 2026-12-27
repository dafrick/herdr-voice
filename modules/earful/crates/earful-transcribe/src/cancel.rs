//! The cancel token of a job (design 11): the reader thread sets it when `cancel` arrives, and the engine checks it
//! at its next step. Waiting on it wakes at once when it is set, so a delay or a gate never holds a cancel up.

use std::sync::{Condvar, Mutex, PoisonError};
use std::time::Duration;

/// Set once, never cleared.
#[derive(Debug, Default)]
pub struct Cancel {
    cancelled: Mutex<bool>,
    changed: Condvar,
    /// The engine's token, which transcribe.cpp polls between encoder and decoder steps.
    engine: transcribe_cpp::CancelToken,
}

impl Cancel {
    pub fn new() -> Self {
        Self::default()
    }

    /// Cancels the job, waking every wait and stopping the engine at its next step.
    pub fn cancel(&self) {
        self.engine.cancel();
        *self
            .cancelled
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = true;
        self.changed.notify_all();
    }

    /// The engine's token, to set on the session that runs the job.
    pub fn engine(&self) -> &transcribe_cpp::CancelToken {
        &self.engine
    }

    pub fn is_cancelled(&self) -> bool {
        *self
            .cancelled
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Waits until the job is cancelled or `timeout` has passed; whether it was cancelled.
    pub fn wait_timeout(&self, timeout: Duration) -> bool {
        let guard = self
            .cancelled
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let (guard, _) = self
            .changed
            .wait_timeout_while(guard, timeout, |cancelled| !*cancelled)
            .unwrap_or_else(PoisonError::into_inner);
        *guard
    }

    /// Waits until the job is cancelled.
    pub fn wait(&self) {
        let guard = self
            .cancelled
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let _guard = self
            .changed
            .wait_while(guard, |cancelled| !*cancelled)
            .unwrap_or_else(PoisonError::into_inner);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn a_cancel_wakes_a_wait() {
        let cancel = Arc::new(Cancel::new());
        assert!(!cancel.is_cancelled());
        let waiter = std::thread::spawn({
            let cancel = Arc::clone(&cancel);
            move || cancel.wait()
        });
        cancel.cancel();
        waiter.join().unwrap();
        assert!(cancel.is_cancelled());
        // timing: no limit; a set token returns without waiting at all.
        assert!(cancel.wait_timeout(Duration::MAX));
    }

    #[test]
    fn an_uncancelled_wait_ends_with_its_timeout() {
        // timing: no limit; a zero timeout returns without waiting.
        assert!(!Cancel::new().wait_timeout(Duration::ZERO));
    }
}
