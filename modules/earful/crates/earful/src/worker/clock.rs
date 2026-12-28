//! The clock the worker's deadlines and backoff run on (isolate-speech-engine design 10): the real one, or in tests
//! a fake one that only moves when the test moves it, so a test drives a deadline past without waiting for it, and
//! learns from [`FakeClock::wait_deadlines`] that the deadline it means to pass was set.

#[cfg(any(test, feature = "test-mode"))]
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

/// Time since some start; only differences mean anything.
pub trait Clock: Send + Sync {
    fn now(&self) -> Duration;

    /// The time `within` from now, as a deadline that something waits for.
    fn deadline(&self, within: Duration) -> Duration {
        self.now() + within
    }
}

/// The machine's monotonic clock.
#[derive(Debug)]
pub struct RealClock(Instant);

impl RealClock {
    pub fn new() -> RealClock {
        RealClock(Instant::now())
    }
}

impl Default for RealClock {
    fn default() -> Self {
        RealClock::new()
    }
}

impl Clock for RealClock {
    fn now(&self) -> Duration {
        self.0.elapsed()
    }
}

/// A clock that stands still until [`FakeClock::advance`], and counts the deadlines set on it. Test and test-mode
/// builds only.
#[cfg(any(test, feature = "test-mode"))]
#[derive(Debug, Default)]
pub struct FakeClock {
    /// The time, and how many deadlines were set.
    state: Mutex<(Duration, u64)>,
    changed: Condvar,
}

#[cfg(any(test, feature = "test-mode"))]
impl FakeClock {
    pub fn new() -> FakeClock {
        FakeClock::default()
    }

    fn state(&self) -> std::sync::MutexGuard<'_, (Duration, u64)> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Moves the clock on by `by`.
    pub fn advance(&self, by: Duration) {
        self.state().0 += by;
    }

    /// How many deadlines were set so far.
    pub fn deadlines(&self) -> u64 {
        self.state().1
    }

    /// Waits until `count` deadlines in all were set.
    pub fn wait_deadlines(&self, count: u64) {
        let mut state = self.state();
        while state.1 < count {
            state = self.changed.wait(state).unwrap_or_else(|e| e.into_inner());
        }
    }
}

#[cfg(any(test, feature = "test-mode"))]
impl Clock for FakeClock {
    fn now(&self) -> Duration {
        self.state().0
    }

    fn deadline(&self, within: Duration) -> Duration {
        let mut state = self.state();
        state.1 += 1;
        self.changed.notify_all();
        state.0 + within
    }
}
