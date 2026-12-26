//! The protocol between the Earful service and its speech engine worker, `earful-transcribe`
//! (isolate-speech-engine design 5, 6; ADR 0024): framed messages on a Unix socket pair, the model's open file
//! passed with `load`, and the service's check of every reply, since the worker is the process a hostile model may
//! control.
//!
//! - [`frame`]: the frame format and its limits per kind;
//! - [`message`]: the control messages ([`ToWorker`]) and replies ([`FromWorker`]);
//! - [`audio`]: audio frames;
//! - [`check`]: what the service sent and the check of the replies against it ([`Checker`]);
//! - [`fd`]: the worker's receiving end with the descriptor rules, and the service's [`fd::send_load`].
#![forbid(unsafe_code)]

use std::fmt;

pub mod audio;
pub mod check;
#[cfg(all(unix, feature = "fd"))]
pub mod fd;
pub mod frame;
pub mod message;

pub use audio::Audio;
pub use check::{Checker, Violation};
pub use frame::{Frame, FrameError, Kind};
pub use message::{FromWorker, ToWorker};

/// Why a frame's body is not a valid message.
#[derive(Debug, PartialEq, Eq)]
pub enum MessageError {
    /// A JSON body that is not UTF-8.
    NotUtf8,
    /// Not a known message, a field missing or unknown, or a value out of range.
    Malformed(String),
    /// A field past its limit.
    TooLong(&'static str),
    /// A control character, a line or paragraph separator or a bidirectional mark in a string the service logs or
    /// shows.
    ControlCharacter(&'static str),
}

impl fmt::Display for MessageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            MessageError::NotUtf8 => write!(f, "a message that is not UTF-8"),
            MessageError::Malformed(e) => write!(f, "a malformed message: {e}"),
            MessageError::TooLong(what) => write!(f, "a message whose {what} is too long"),
            MessageError::ControlCharacter(what) => {
                write!(
                    f,
                    "a message whose {what} holds a control or formatting character"
                )
            }
        }
    }
}

impl std::error::Error for MessageError {}
