//! Delivery sinks (ADR 0011, ADR 0012, design 7): where a dictation's final text goes. The client names the sink
//! (and, for `herdr-terminal`, the target) when it starts a dictation; the session checks the target then with
//! [`Sink::check`] and hands the final text to [`Sink::deliver`] at the end, which always returns a
//! [`Delivery`]: delivery fails into an outcome (a clipboard fallback or `kept`), never into an error.
//!
//! Every sink keeps ADR 0012's rules: text goes only to the target fixed at start, Enter is never pressed (this
//! change has no "send"; `add-send-immediately` adds it to [`DeliverOptions`]), and text that cannot reach its
//! target goes to the clipboard ([`fallback`]) or is kept, with a reason.
//!
//! Sinks block: they talk to other processes with timeouts of a few seconds. Async callers run them on a
//! blocking thread (`tokio::task::spawn_blocking`).

pub mod clipboard;
#[cfg(feature = "sink-herdr")]
pub mod herdr;
pub mod text;

use std::sync::Arc;

use earful_proto::errors::ErrorCode;
use earful_proto::types::{Delivery, OutcomeCode, Reason, Sink as SinkKind, Target};

pub use clipboard::{Clipboard, ClipboardError, ClipboardSink, SystemClipboard};

/// Why a dictation cannot start with this sink and target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckError {
    /// The sink needs a target and none was given (invalid params).
    MissingTarget,
    /// The target is not a terminal id and machine name (`Target::is_valid`; invalid params).
    InvalidTarget,
    /// The target does not exist, or cannot be reached (`target_not_found`).
    TargetNotFound,
    /// This build or machine cannot deliver to the sink (`sink_unavailable`): built without it, or its tools are
    /// missing.
    SinkUnavailable,
}

impl CheckError {
    /// The protocol error for this failure; `None` for a missing or invalid target, which is invalid params.
    pub fn code(&self) -> Option<ErrorCode> {
        match self {
            CheckError::MissingTarget | CheckError::InvalidTarget => None,
            CheckError::TargetNotFound => Some(ErrorCode::TargetNotFound),
            CheckError::SinkUnavailable => Some(ErrorCode::SinkUnavailable),
        }
    }
}

/// What a delivery needs besides the text.
#[derive(Debug, Clone, Copy, Default)]
pub struct DeliverOptions<'a> {
    /// The target fixed when the dictation started (sink `herdr-terminal`).
    pub target: Option<&'a Target>,
}

/// A place text can be delivered to.
pub trait Sink: Send + Sync {
    /// Which sink this is.
    fn kind(&self) -> SinkKind;

    /// At start: whether the target exists (and is given, when the sink needs one). Sinks without a target
    /// ignore it.
    fn check(&self, target: Option<&Target>) -> Result<(), CheckError>;

    /// At the end: deliver `text`, falling back as ADR 0012 says when it cannot. Never presses Enter.
    fn deliver(&self, text: &str, opts: &DeliverOptions<'_>) -> Delivery;
}

/// A delivery with `code` and nothing else.
pub fn delivery(code: OutcomeCode) -> Delivery {
    Delivery {
        code,
        reason: None,
        notes: Vec::new(),
        detail: None,
    }
}

/// Text that could not reach its target (`reason`): put it on the clipboard (`fallback_copied`), or keep it
/// (`kept`) when the clipboard fails too. Nothing is typed anywhere and Enter is not pressed (ADR 0012).
pub fn fallback(clipboard: &dyn Clipboard, text: &str, reason: Reason) -> Delivery {
    let (code, detail) = match clipboard.set_text(&text::sanitize(text)) {
        Ok(()) => (OutcomeCode::FallbackCopied, None),
        Err(e) => (OutcomeCode::Kept, Some(e.to_string())),
    };
    Delivery {
        code,
        reason: Some(reason),
        notes: Vec::new(),
        detail,
    }
}

/// The `return` sink: the client gets the text through `event.result` and `result.last` and inserts it itself.
#[derive(Debug, Default, Clone, Copy)]
pub struct ReturnSink;

impl Sink for ReturnSink {
    fn kind(&self) -> SinkKind {
        SinkKind::Return
    }

    fn check(&self, _target: Option<&Target>) -> Result<(), CheckError> {
        Ok(())
    }

    fn deliver(&self, _text: &str, _opts: &DeliverOptions<'_>) -> Delivery {
        delivery(OutcomeCode::Returned)
    }
}

/// The sinks of this build, sharing one clipboard (the `clipboard` sink and every fallback).
pub struct Sinks {
    list: Vec<Box<dyn Sink>>,
}

impl Sinks {
    /// This build's sinks: `return`, `clipboard`, and `herdr-terminal` with the `sink-herdr` feature (through
    /// `hc` on PATH).
    pub fn new(clipboard: Arc<dyn Clipboard>) -> Sinks {
        let herdr: Option<Box<dyn Sink>> = herdr_sink(Arc::clone(&clipboard));
        let list: Vec<Box<dyn Sink>> = vec![
            Box::new(ReturnSink),
            Box::new(ClipboardSink::new(clipboard)),
        ];
        Sinks {
            list: list.into_iter().chain(herdr).collect(),
        }
    }

    /// These sinks, for tests and other builds.
    pub fn from_list(list: Vec<Box<dyn Sink>>) -> Sinks {
        Sinks { list }
    }

    /// The sinks `hello` reports.
    pub fn available(&self) -> Vec<SinkKind> {
        self.list.iter().map(|s| s.kind()).collect()
    }

    /// The sink of this kind, or `sink_unavailable`.
    pub fn get(&self, kind: SinkKind) -> Result<&dyn Sink, CheckError> {
        self.list
            .iter()
            .find(|s| s.kind() == kind)
            .map(|s| s.as_ref())
            .ok_or(CheckError::SinkUnavailable)
    }
}

/// The `herdr-terminal` sink, reaching herdr-core through `hc` on PATH.
#[cfg(feature = "sink-herdr")]
fn herdr_sink(clipboard: Arc<dyn Clipboard>) -> Option<Box<dyn Sink>> {
    Some(Box::new(herdr::HerdrSink::new(
        herdr::HcConnector::default(),
        clipboard,
    )))
}

/// Built without the `sink-herdr` feature: no `herdr-terminal` sink.
#[cfg(not(feature = "sink-herdr"))]
fn herdr_sink(_clipboard: Arc<dyn Clipboard>) -> Option<Box<dyn Sink>> {
    None
}

#[cfg(test)]
pub(crate) mod fake {
    use super::*;
    use std::sync::Mutex;

    /// A clipboard that records what was copied, or fails.
    #[derive(Default)]
    pub(crate) struct FakeClipboard {
        pub copied: Mutex<Vec<String>>,
        pub broken: bool,
    }

    impl FakeClipboard {
        pub(crate) fn broken() -> FakeClipboard {
            FakeClipboard {
                broken: true,
                ..Default::default()
            }
        }

        pub(crate) fn copied(&self) -> Vec<String> {
            self.copied.lock().unwrap().clone()
        }
    }

    impl Clipboard for FakeClipboard {
        fn set_text(&self, text: &str) -> Result<(), ClipboardError> {
            if self.broken {
                return Err(ClipboardError::Unavailable(
                    "no clipboard in this test".into(),
                ));
            }
            self.copied.lock().unwrap().push(text.to_owned());
            Ok(())
        }
    }
}

#[cfg(test)]
pub(crate) use fake::FakeClipboard;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn return_sink_delivers_nothing_itself() {
        let sink = ReturnSink;
        assert_eq!(sink.check(None), Ok(()));
        assert_eq!(
            sink.deliver("hello", &DeliverOptions::default()),
            delivery(OutcomeCode::Returned)
        );
    }

    #[test]
    fn fallback_copies_with_the_reason() {
        let clipboard = FakeClipboard::default();
        for reason in [Reason::TargetGone, Reason::InsertFailed, Reason::TooLarge] {
            let d = fallback(&clipboard, "two\nlines", reason);
            assert_eq!(
                d,
                Delivery {
                    code: OutcomeCode::FallbackCopied,
                    reason: Some(reason),
                    notes: vec![],
                    detail: None,
                }
            );
        }
        assert_eq!(
            clipboard.copied(),
            vec!["two\nlines"; 3],
            "line breaks stay on the clipboard"
        );
    }

    #[test]
    fn fallback_keeps_the_text_when_the_clipboard_fails_too() {
        let d = fallback(&FakeClipboard::broken(), "text", Reason::TargetGone);
        assert_eq!(
            d,
            Delivery {
                code: OutcomeCode::Kept,
                reason: Some(Reason::TargetGone),
                notes: vec![],
                detail: Some("the clipboard is not available: no clipboard in this test".into()),
            }
        );
    }

    #[test]
    fn fallback_copies_sanitised_text() {
        let clipboard = FakeClipboard::default();
        fallback(&clipboard, "a\x1b[201~b\r\nc", Reason::TooLarge);
        assert_eq!(clipboard.copied(), vec!["a[201~b\nc"]);
    }

    #[test]
    fn sinks_report_what_the_build_has() {
        let sinks = Sinks::new(Arc::new(FakeClipboard::default()));
        let mut want = vec![SinkKind::Return, SinkKind::Clipboard];
        if cfg!(feature = "sink-herdr") {
            want.push(SinkKind::HerdrTerminal);
        }
        assert_eq!(sinks.available(), want);
        assert_eq!(
            sinks.get(SinkKind::Unknown).err(),
            Some(CheckError::SinkUnavailable)
        );
    }

    #[test]
    fn a_build_without_the_herdr_sink_refuses_it() {
        let sinks = Sinks::from_list(vec![Box::new(ReturnSink)]);
        assert_eq!(sinks.available(), vec![SinkKind::Return]);
        let err = sinks.get(SinkKind::HerdrTerminal).err().unwrap();
        assert_eq!(err.code(), Some(ErrorCode::SinkUnavailable));
    }

    #[test]
    fn check_errors_map_to_protocol_codes() {
        assert_eq!(
            CheckError::TargetNotFound.code(),
            Some(ErrorCode::TargetNotFound)
        );
        assert_eq!(CheckError::MissingTarget.code(), None);
    }
}
