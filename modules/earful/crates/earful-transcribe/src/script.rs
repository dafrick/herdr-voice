//! The test-mode engine (design 12): each closed segment returns the test script's next result, after its delay and
//! its gate, as the service's scripted transcriber does; after the last result, the last repeats. A text covers the
//! whole segment. The script's worker faults ([`Faults`]) go wrong on cue at the start, at a load or at a run (task
//! 3.3), so the service's tests can see each way a worker fails.

use std::fs::File;
use std::io::Write;
use std::os::fd::OwnedFd;
use std::path::Path;
use std::time::Duration;

use earful_engine_ipc::frame::{Kind, MAX_REPLY, write_frame};
use earful_engine_ipc::message::{Backend, Begin, Load, Loaded, Piece, Role, Span};
use earful_script::{Fault, ScriptWorker, ScriptedResult, WorkerFault, WorkerStep, wait_for_gate};

/// The script's worker faults, with the channel the broken replies go to.
#[derive(Debug, Default)]
pub struct Faults {
    faults: Vec<WorkerFault>,
    channel: Option<File>,
}

impl Faults {
    /// `worker`'s faults, writing broken replies to `channel` (the worker's end of it).
    pub fn new(worker: &ScriptWorker, channel: File) -> Faults {
        Faults {
            faults: worker.faults.clone(),
            channel: Some(channel),
        }
    }

    /// Does each fault for `step` whose `unless` file does not exist, in order; returns when they let it go on.
    pub fn at(&mut self, step: WorkerStep) {
        let due: Vec<Fault> = self
            .faults
            .iter()
            .filter(|f| f.at == step && !f.unless.as_deref().is_some_and(Path::exists))
            .map(|f| f.fault)
            .collect();
        for fault in due {
            eprintln!(
                "earful-transcribe: test fault: {} at {}",
                fault_name(fault),
                step_name(step)
            );
            self.act(fault);
        }
    }

    fn act(&mut self, fault: Fault) {
        match fault {
            Fault::Abort => std::process::abort(),
            Fault::Exit => std::process::exit(0),
            Fault::Hang => loop {
                std::thread::park();
            },
            Fault::MalformedReply => {
                if let Some(channel) = &mut self.channel {
                    let _ = write_frame(channel, Kind::Reply, b"not a message");
                }
            }
            Fault::SecretTypeReply => {
                if let Some(channel) = &mut self.channel {
                    let _ = write_frame(
                        channel,
                        Kind::Reply,
                        br#"{"type":"the text was marmalade on toast"}"#,
                    );
                }
            }
            Fault::SecretFieldReply => {
                if let Some(channel) = &mut self.channel {
                    let _ = write_frame(
                        channel,
                        Kind::Reply,
                        br#"{"type":"done","job":0,"marmalade":1}"#,
                    );
                }
            }
            Fault::OversizedReply => {
                // The header alone: a body one byte longer than a reply may be, plus the kind byte.
                let len = u32::try_from(MAX_REPLY + 2).unwrap_or(u32::MAX);
                let mut header = len.to_le_bytes().to_vec();
                header.push(Kind::Reply.byte());
                if let Some(channel) = &mut self.channel {
                    let _ = channel.write_all(&header);
                }
            }
            Fault::StderrFlood => {
                let line = [b'x'; 1023]
                    .iter()
                    .chain(b"\n")
                    .copied()
                    .collect::<Vec<_>>();
                let mut stderr = std::io::stderr().lock();
                for _ in 0..4100 {
                    if stderr.write_all(&line).is_err() {
                        break;
                    }
                }
            }
            Fault::StderrSecret => {
                let _ = std::io::stderr()
                    .write_all(b"earful-transcribe: the text was: marmalade on toast\n");
            }
            Fault::StderrEscapes => {
                let _ = std::io::stderr().write_all(
                    b"\x1b[2J\x1b[31mred\x1b[0m \x1b]0;a title\x07 \x08\r\x7f\xc2\x9b31m \x9b31m \x00\n",
                );
            }
        }
    }
}

fn fault_name(fault: Fault) -> &'static str {
    match fault {
        Fault::Abort => "abort",
        Fault::Hang => "hang",
        Fault::Exit => "exit",
        Fault::MalformedReply => "malformed_reply",
        Fault::OversizedReply => "oversized_reply",
        Fault::StderrFlood => "stderr_flood",
        Fault::StderrEscapes => "stderr_escapes",
        Fault::StderrSecret => "stderr_secret",
        Fault::SecretTypeReply => "secret_type_reply",
        Fault::SecretFieldReply => "secret_field_reply",
    }
}

fn step_name(step: WorkerStep) -> &'static str {
    match step {
        WorkerStep::Start => "start",
        WorkerStep::Load => "load",
        WorkerStep::Run => "run",
        WorkerStep::Shutdown => "shutdown",
    }
}

/// The slow start on cue: waits for `worker.start_until`, if any, saying so on stderr first.
pub fn start_gate(worker: &ScriptWorker) {
    if let Some(gate) = &worker.start_until {
        eprintln!(
            "earful-transcribe: test start: waiting for {}",
            gate.display()
        );
        wait_for_gate(gate, || false);
    }
}

use crate::{Cancel, Engine, Outcome, RunError};

/// The script's results in place of the engine. Needs no model: a load only answers, for the file the service sent.
#[derive(Debug)]
pub struct Scripted {
    results: Vec<ScriptedResult>,
    next: usize,
    faults: Faults,
}

impl Scripted {
    pub fn new(results: Vec<ScriptedResult>, faults: Faults) -> Self {
        Scripted {
            results,
            next: 0,
            faults,
        }
    }
}

impl Engine for Scripted {
    fn load(&mut self, load: &Load, _file: OwnedFd) -> Result<Loaded, String> {
        self.faults.at(WorkerStep::Load);
        Ok(Loaded {
            role: load.role,
            file: load.file,
            // A load onto a device its script listed (the checker refuses any other) plays a GPU load.
            backend: if load.device.is_some() {
                Backend::Vulkan
            } else {
                Backend::Cpu
            },
            // The script says nothing of languages; a scripted Whisper model knows them all.
            multilingual: load.role == Role::Whisper,
        })
    }

    fn shutdown(&mut self) {
        self.faults.at(WorkerStep::Shutdown);
    }

    fn run(&mut self, _job: &Begin, audio: &[i16], cancel: &Cancel) -> Result<Outcome, RunError> {
        self.faults.at(WorkerStep::Run);
        let result = self.results.get(self.next).or(self.results.last()).cloned();
        self.next += 1;
        let Some(result) = result else {
            return Ok(Outcome::NoSpeech);
        };
        let (delay, gate, outcome) = match result {
            ScriptedResult::Text {
                text,
                delay_ms,
                until,
            } => {
                let end = audio.len() as u64;
                let speech = Outcome::Speech {
                    span: Span { start: 0, end },
                    // One piece a line: the service refuses control characters in a reply, and joins a
                    // scripted job's pieces with line breaks again.
                    pieces: text
                        .split('\n')
                        .map(|line| Piece {
                            text: line.into(),
                            start: 0,
                            end,
                        })
                        .collect(),
                };
                (delay_ms, until, Ok(speech))
            }
            ScriptedResult::NoSpeech { delay_ms } => (delay_ms, None, Ok(Outcome::NoSpeech)),
            ScriptedResult::Error { detail, delay_ms } => {
                (delay_ms, None, Err(RunError::Failed(detail)))
            }
        };
        // A cancel ends the delay and the gate at once, as it ends real inference at its next step.
        if cancel.wait_timeout(Duration::from_millis(delay)) {
            return Err(RunError::Cancelled);
        }
        if let Some(gate) = gate
            && !wait_for_gate(&gate, || cancel.is_cancelled())
        {
            return Err(RunError::Cancelled);
        }
        if cancel.is_cancelled() {
            return Err(RunError::Cancelled);
        }
        outcome
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use earful_engine_ipc::message::Mode;

    fn begin() -> Begin {
        Begin {
            job: 1,
            mode: Mode::Whole,
            language: None,
            prompt: None,
            vad: true,
        }
    }

    fn text(text: &str) -> ScriptedResult {
        ScriptedResult::Text {
            text: text.into(),
            delay_ms: 0,
            until: None,
        }
    }

    #[test]
    fn a_text_with_line_breaks_comes_as_one_piece_a_line() {
        // The service refuses control characters in a reply; a script's line break is how a journey shows that
        // Earful joins lines, so each line is a piece of its own, and the service joins them with line breaks again.
        let mut s = Scripted::new(vec![text("one\ntwo\n")], Faults::default());
        let Ok(Outcome::Speech { pieces, .. }) = s.run(&begin(), &[0; 8], &Cancel::new()) else {
            panic!("no speech")
        };
        let lines: Vec<&str> = pieces.iter().map(|p| p.text.as_str()).collect();
        assert_eq!(lines, ["one", "two", ""]);
        assert!(pieces.iter().all(|p| (p.start, p.end) == (0, 8)));
    }

    #[test]
    fn results_in_order_then_the_last_repeats() {
        let mut s = Scripted::new(
            vec![
                text("one"),
                ScriptedResult::Error {
                    detail: "boom".into(),
                    delay_ms: 0,
                },
            ],
            Faults::default(),
        );
        let c = Cancel::new();
        assert_eq!(
            s.run(&begin(), &[0; 8], &c),
            Ok(Outcome::Speech {
                span: Span { start: 0, end: 8 },
                pieces: vec![Piece {
                    text: "one".into(),
                    start: 0,
                    end: 8
                }]
            })
        );
        for _ in 0..2 {
            assert_eq!(
                s.run(&begin(), &[0; 8], &c),
                Err(RunError::Failed("boom".into()))
            );
        }
        assert_eq!(
            Scripted::new(vec![], Faults::default()).run(&begin(), &[], &c),
            Ok(Outcome::NoSpeech)
        );
    }

    #[test]
    fn a_cancelled_job_gets_no_result() {
        let c = Cancel::new();
        c.cancel();
        let held = ScriptedResult::Text {
            text: "held".into(),
            delay_ms: u64::MAX,
            until: Some("/nonexistent/gate".into()),
        };
        assert_eq!(
            Scripted::new(vec![held], Faults::default()).run(&begin(), &[0], &c),
            Err(RunError::Cancelled)
        );
    }

    #[test]
    fn an_open_gate_lets_the_result_through() {
        let gate = std::env::current_exe().unwrap();
        let mut s = Scripted::new(
            vec![ScriptedResult::Text {
                text: "let through".into(),
                delay_ms: 0,
                until: Some(gate),
            }],
            Faults::default(),
        );
        assert!(matches!(
            s.run(&begin(), &[0], &Cancel::new()),
            Ok(Outcome::Speech { .. })
        ));
    }
}
