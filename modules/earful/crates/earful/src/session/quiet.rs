//! Panics in code that holds dictated text (a sink delivering, the clipboard) are reported without their message:
//! a sink that panics on `unwrap` or `expect` of a formatted value would otherwise print the text to the log, and
//! nothing may log transcript text (ADR 0013). [`guarded`] runs such code, catches its panic, and has the panic
//! hook print only which part panicked. Panics anywhere else are reported as before.

use std::cell::RefCell;
use std::panic::{self, AssertUnwindSafe};
use std::sync::Once;

thread_local! {
    /// While set, this thread runs text-holding code: its panics are reported under this name only.
    static QUIET: RefCell<Option<String>> = const { RefCell::new(None) };
}

static HOOK: Once = Once::new();

/// Installs the panic hook once: quiet for [`guarded`] code, the previous hook for everything else.
fn install() {
    HOOK.call_once(|| {
        let previous = panic::take_hook();
        panic::set_hook(Box::new(move |info| {
            match QUIET.with(|q| q.borrow().clone()) {
                Some(name) => report(format!(
                    "earful: {name} panicked; its message is not logged, as it may hold dictated text"
                )),
                None => previous(info),
            }
        }));
    });
}

/// Runs `f`, which handles dictated text, on this thread; `None` if it panicked. The panic is reported as "`name`
/// panicked", never with its message.
pub fn guarded<T>(name: &str, f: impl FnOnce() -> T) -> Option<T> {
    install();
    QUIET.with(|q| *q.borrow_mut() = Some(name.to_string()));
    let result = panic::catch_unwind(AssertUnwindSafe(f));
    QUIET.with(|q| *q.borrow_mut() = None);
    result.ok()
}

fn report(line: String) {
    crate::log::line(&line);
    #[cfg(test)]
    REPORTED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(line);
}

/// What the hook reported, for tests.
#[cfg(test)]
pub(crate) static REPORTED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_guarded_panic_is_reported_without_its_message() {
        let dictated = "synthetic words 7f3a";
        let out = guarded("sink test", || -> u32 { panic!("cannot paste {dictated}") });
        assert_eq!(out, None);
        assert_eq!(guarded("sink test", || 7), Some(7));
        let reported = REPORTED.lock().unwrap().clone();
        assert!(
            reported.iter().any(|l| l.contains("sink test panicked")),
            "{reported:?}"
        );
        assert!(
            reported.iter().all(|l| !l.contains(dictated)),
            "{reported:?}"
        );
        // The guard is cleared afterwards.
        assert_eq!(QUIET.with(|q| q.borrow().clone()), None);
    }
}
