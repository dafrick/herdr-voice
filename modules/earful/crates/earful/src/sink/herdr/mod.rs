//! The `herdr-terminal` sink (design 7, text-delivery spec), behind the `sink-herdr` feature. The only part of
//! Earful that talks to herdr-core.
//!
//! Delivery: start `hc connect`, `hello {framed: true}`, `terminal.get` for the terminal's size,
//! `terminal.attach` at exactly that size with no history, read the first paint for the last `CSI ?2004h/l`,
//! send the sanitised text as one line in one DATA frame (a bracketed paste when the program turned it on, else
//! typed), confirm with a `terminal.get` round trip, and CLOSE. It never sends FOCUS or RESIZE and never types a
//! carriage return; it never uses `terminal.send` or `terminal.keys`, which press Enter (ADR 0011, ADR 0012).
//! Text over 64 KiB, a terminal that is gone and an insert that fails go to the clipboard instead.

pub mod conn;
pub mod paste;
pub mod wire;

use std::sync::Arc;
use std::time::{Duration, Instant};

use earful_proto::types::{
    Delivery, Note, NoteCode, OutcomeCode, Reason, Sink as SinkKind, Target,
};
use serde_json::json;

pub use conn::{CallError, ConnectError, Connector, HcConnector, Transport};

use super::{CheckError, Clipboard, DeliverOptions, Sink, delivery, fallback, text};
use conn::{Conn, RecvError};
use paste::PasteMode;
use wire::Outgoing;

/// Timeouts for one delivery.
#[derive(Debug, Clone, Copy)]
pub struct Timeouts {
    /// For each call (`terminal.get`, `terminal.attach`); remote terminals answer through another core.
    pub call: Duration,
    /// For the first paint after attaching.
    pub paint: Duration,
    /// After the first paint, for more of it (a large paint can come in several frames).
    pub settle: Duration,
}

impl Default for Timeouts {
    fn default() -> Self {
        Timeouts {
            call: Duration::from_secs(5),
            paint: Duration::from_secs(3),
            settle: Duration::from_millis(50),
        }
    }
}

/// The `herdr-terminal` sink.
pub struct HerdrSink<C = HcConnector> {
    connector: C,
    clipboard: Arc<dyn Clipboard>,
    timeouts: Timeouts,
}

impl<C: Connector> HerdrSink<C> {
    /// A sink reaching herdr-core through `connector`, falling back to `clipboard`.
    pub fn new(connector: C, clipboard: Arc<dyn Clipboard>) -> HerdrSink<C> {
        HerdrSink {
            connector,
            clipboard,
            timeouts: Timeouts::default(),
        }
    }

    /// The same sink with other timeouts.
    pub fn with_timeouts(mut self, timeouts: Timeouts) -> HerdrSink<C> {
        self.timeouts = timeouts;
        self
    }

    fn open(&self) -> Result<Conn, ConnectError> {
        self.connector.connect().map(Conn::new)
    }

    /// Insert `text` (sanitised, within the limit) into the terminal at `address`.
    fn insert(&self, address: &str, text: &str) -> Result<Vec<Note>, InsertError> {
        let mut conn = self.open().map_err(|_| InsertError::Gone)?;
        let t = self.timeouts;
        let terminal = conn
            .call("terminal.get", json!({"terminal": address}), t.call)
            .map_err(gone_or_failed)?;
        if terminal["state"] != "live" {
            return Err(InsertError::Gone);
        }
        let (Some(cols), Some(rows)) = (terminal["cols"].as_u64(), terminal["rows"].as_u64())
        else {
            return Err(InsertError::Failed);
        };
        // The last viewer that attached sets the size, so attach at the size it has: nothing is resized.
        let params = json!({"terminal": address, "cols": cols, "rows": rows, "history": 0});
        let attached = conn
            .call("terminal.attach", params, t.call)
            .map_err(gone_or_failed)?;
        let channel = attached["channel"]
            .as_u64()
            .and_then(|c| u32::try_from(c).ok())
            .ok_or(InsertError::Failed)?;
        let result = self.paste(&mut conn, channel, address, text);
        // Detach whatever happened; the core answers with an empty CLOSE.
        if conn.send(&Outgoing::Close { channel }).is_ok() {
            let deadline = Instant::now() + t.settle.max(Duration::from_millis(500));
            while let Ok(frame) = conn.next_stream_frame(deadline) {
                if frame.channel == channel && frame.kind == wire::CLOSE {
                    break;
                }
            }
        }
        result
    }

    fn paste(
        &self,
        conn: &mut Conn,
        channel: u32,
        address: &str,
        text: &str,
    ) -> Result<Vec<Note>, InsertError> {
        let t = self.timeouts;
        let mut mode = PasteMode::new();
        let mut consumed: u32 = 0;
        let mut deadline = Instant::now() + t.paint;
        let mut painted = false;
        loop {
            match conn.next_stream_frame(deadline) {
                Ok(frame) if frame.channel != channel => {}
                Ok(frame) if frame.kind == wire::CLOSE => return Err(InsertError::Gone),
                Ok(frame) if frame.kind == wire::DATA => {
                    mode.feed(&frame.payload);
                    consumed = consumed
                        .saturating_add(u32::try_from(frame.payload.len()).unwrap_or(u32::MAX));
                    if !painted {
                        painted = true;
                        deadline = Instant::now() + t.settle;
                    }
                }
                Ok(_) => {}
                Err(RecvError::Timeout) if painted => break,
                Err(RecvError::Timeout) => return Err(InsertError::Failed),
                Err(RecvError::Closed) => return Err(InsertError::Gone),
            }
        }
        if consumed > 0 {
            conn.send(&Outgoing::Credit {
                channel,
                bytes: consumed,
            })
            .map_err(|_| InsertError::Failed)?;
        }
        // Right before the write, take what else the program printed: it may have just turned bracketed paste
        // off (a command that reads a line). What it prints after this cannot be seen in time (design 7); since
        // the text is one line, a wrong guess cannot send a line break.
        loop {
            match conn.next_stream_frame(Instant::now()) {
                Ok(frame) if frame.channel != channel => {}
                Ok(frame) if frame.kind == wire::CLOSE => return Err(InsertError::Gone),
                Ok(frame) if frame.kind == wire::DATA => mode.feed(&frame.payload),
                Ok(_) => {}
                Err(RecvError::Timeout) => break,
                Err(RecvError::Closed) => return Err(InsertError::Gone),
            }
        }
        // Always one line, paste or not: a program can take a pasted line break as Enter too (always-join-lines
        // design 1). The paste mode only picks the wrapper.
        let (line, joined) = text::join_lines(text);
        let mut notes = if joined {
            vec![note(NoteCode::JoinedLines)]
        } else {
            Vec::new()
        };
        debug_assert!(!line.contains(['\r', '\n']), "a line break would submit");
        let payload = if mode.on() {
            text::bracket(&line)
        } else {
            line
        };
        conn.send(&Outgoing::Data {
            channel,
            payload: payload.into_bytes(),
        })
        .map_err(|_| InsertError::Failed)?;
        // Confirm: the core answered a call sent after the text, and the terminal still runs. The text is in
        // the terminal by now, so a failure here is a note, not a fallback: copying would not take it back.
        let confirmed = conn
            .call("terminal.get", json!({"terminal": address}), t.call)
            .is_ok_and(|after| after["state"] == "live");
        if !confirmed {
            notes.push(note(NoteCode::Unconfirmed));
        }
        Ok(notes)
    }
}

fn note(code: NoteCode) -> Note {
    Note { code, reason: None }
}

/// Why an insert did not happen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InsertError {
    /// The terminal is gone or cannot be reached (`target_gone`).
    Gone,
    /// herdr-core refused or broke off the paste (`insert_failed`).
    Failed,
}

impl InsertError {
    fn reason(self) -> Reason {
        match self {
            InsertError::Gone => Reason::TargetGone,
            InsertError::Failed => Reason::InsertFailed,
        }
    }
}

/// herdr-core's error kinds that mean the terminal is not there.
fn missing(kind: &str) -> bool {
    matches!(kind, "not_found" | "machine_unknown" | "finished")
}

fn gone_or_failed(e: CallError) -> InsertError {
    match e {
        CallError::Rpc(e) if missing(&e.kind) => InsertError::Gone,
        CallError::Rpc(_) => InsertError::Failed,
        CallError::Timeout | CallError::Closed => InsertError::Gone,
    }
}

/// herdr-core's address for a valid target (a terminal id, and a machine name when given, never a terminal
/// name, which herdr reuses): `t7`, or `box/t7` on another machine.
pub fn address(target: &Target) -> Option<String> {
    if !target.is_valid() {
        return None;
    }
    match &target.machine {
        Some(machine) => Some(format!("{machine}/{}", target.terminal)),
        None => Some(target.terminal.clone()),
    }
}

impl<C: Connector> Sink for HerdrSink<C> {
    fn kind(&self) -> SinkKind {
        SinkKind::HerdrTerminal
    }

    fn check(&self, target: Option<&Target>) -> Result<(), CheckError> {
        let address =
            address(target.ok_or(CheckError::MissingTarget)?).ok_or(CheckError::InvalidTarget)?;
        let mut conn = self.open().map_err(|e| match e {
            ConnectError::NoHc(_) => CheckError::SinkUnavailable,
            ConnectError::NoCore(_) => CheckError::TargetNotFound,
        })?;
        match conn.call(
            "terminal.get",
            json!({"terminal": address}),
            self.timeouts.call,
        ) {
            Ok(terminal) if terminal["state"] == "live" => Ok(()),
            Ok(_) | Err(_) => Err(CheckError::TargetNotFound),
        }
    }

    fn deliver(&self, text: &str, opts: &DeliverOptions<'_>) -> Delivery {
        let clean = text::sanitize(text);
        if text::too_large(&clean) {
            return fallback(self.clipboard.as_ref(), text, Reason::TooLarge);
        }
        let Some(address) = opts.target.and_then(address) else {
            return fallback(self.clipboard.as_ref(), text, Reason::TargetGone);
        };
        if text::join_lines(&clean).0.is_empty() {
            return delivery(OutcomeCode::Inserted);
        }
        match self.insert(&address, &clean) {
            Ok(notes) => Delivery {
                code: OutcomeCode::Inserted,
                reason: None,
                notes,
                detail: None,
            },
            Err(e) => fallback(self.clipboard.as_ref(), text, e.reason()),
        }
    }
}

#[cfg(test)]
mod tests;
