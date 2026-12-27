//! The test-mode engine (design 12): each closed segment returns the test script's next result, after its delay and
//! its gate, as the service's scripted transcriber does; after the last result, the last repeats. A text covers the
//! whole segment.

use std::os::fd::OwnedFd;
use std::time::Duration;

use earful_engine_ipc::message::{Backend, Begin, Load, Loaded, Piece, Role, Span};
use earful_script::{ScriptedResult, wait_for_gate};

use crate::{Cancel, Engine, Outcome, RunError};

/// The script's results in place of the engine. Needs no model: a load only answers, for the file the service sent.
#[derive(Debug)]
pub struct Scripted {
    results: Vec<ScriptedResult>,
    next: usize,
}

impl Scripted {
    pub fn new(results: Vec<ScriptedResult>) -> Self {
        Scripted { results, next: 0 }
    }
}

impl Engine for Scripted {
    fn load(&mut self, load: &Load, _file: OwnedFd) -> Result<Loaded, String> {
        Ok(Loaded {
            role: load.role,
            file: load.file,
            backend: Backend::Cpu,
            // The script says nothing of languages; a scripted Whisper model knows them all.
            multilingual: load.role == Role::Whisper,
        })
    }

    fn run(&mut self, _job: &Begin, audio: &[i16], cancel: &Cancel) -> Result<Outcome, RunError> {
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
                    pieces: vec![Piece {
                        text,
                        start: 0,
                        end,
                    }],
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
    fn results_in_order_then_the_last_repeats() {
        let mut s = Scripted::new(vec![
            text("one"),
            ScriptedResult::Error {
                detail: "boom".into(),
                delay_ms: 0,
            },
        ]);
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
            Scripted::new(vec![]).run(&begin(), &[], &c),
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
            Scripted::new(vec![held]).run(&begin(), &[0], &c),
            Err(RunError::Cancelled)
        );
    }

    #[test]
    fn an_open_gate_lets_the_result_through() {
        let gate = std::env::current_exe().unwrap();
        let mut s = Scripted::new(vec![ScriptedResult::Text {
            text: "let through".into(),
            delay_ms: 0,
            until: Some(gate),
        }]);
        assert!(matches!(
            s.run(&begin(), &[0], &Cancel::new()),
            Ok(Outcome::Speech { .. })
        ));
    }
}
