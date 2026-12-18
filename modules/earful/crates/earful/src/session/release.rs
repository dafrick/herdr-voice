//! A microphone released in the background: a cancel ends its session at once, without waiting for the device
//! to close. The next dictation or device test waits for that release, at most [`RELEASE_WAIT`], so the
//! microphone is never open twice (ADR 0015: one microphone, one recording). There is at most one: nothing opens
//! the microphone while it is pending, so a release that never ends holds one thread, not one per cancel.

use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

/// How long a start or a device test waits for a pending release before it gives up.
pub const RELEASE_WAIT: Duration = Duration::from_secs(5);

/// A pending release of the microphone `device`.
#[derive(Debug)]
pub(super) struct Release {
    device: String,
    done: Mutex<bool>,
    ended: Condvar,
}

impl Release {
    pub(super) fn new(device: impl Into<String>) -> Arc<Release> {
        Arc::new(Release {
            device: device.into(),
            done: Mutex::new(false),
            ended: Condvar::new(),
        })
    }

    /// The device being released.
    pub(super) fn device(&self) -> &str {
        &self.device
    }

    /// Marks the device released and wakes every waiter.
    pub(super) fn done(&self) {
        *self.done.lock().unwrap_or_else(|e| e.into_inner()) = true;
        self.ended.notify_all();
    }

    /// Whether the device is released.
    pub(super) fn is_done(&self) -> bool {
        *self.done.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Waits until the device is released, at most `limit`; returns whether it was. Blocks.
    pub(super) fn wait(&self, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        let mut done = self.done.lock().unwrap_or_else(|e| e.into_inner());
        while !*done {
            let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            done = self
                .ended
                .wait_timeout(done, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        true
    }
}

/// Marks `release` done when dropped, so a panic while releasing never leaves it pending.
pub(super) struct DoneOnDrop(pub Arc<Release>);

impl Drop for DoneOnDrop {
    fn drop(&mut self) {
        self.0.done();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waiters_wake_when_the_release_ends_and_give_up_at_the_limit() {
        let release = Release::new("mic");
        assert!(!release.wait(Duration::from_millis(50)));
        let r = Arc::clone(&release);
        let t = std::thread::spawn(move || r.wait(Duration::from_secs(5)));
        std::thread::sleep(Duration::from_millis(50));
        drop(DoneOnDrop(Arc::clone(&release)));
        assert!(t.join().unwrap());
        assert!(release.wait(Duration::ZERO));
        assert_eq!(release.device(), "mic");
    }
}
