//! The herdr-terminal sink against a fake herdr-core: a scripted terminal behind a fake [`Transport`].

use std::collections::VecDeque;
use std::io;
use std::sync::{Arc, Mutex};

use serde_json::Value;

use super::conn::RecvError;
use super::wire::Incoming;
use super::*;
use crate::sink::FakeClipboard;

/// What the fake core does and what it saw.
#[derive(Default)]
struct Fake {
    /// No `hc` to start.
    no_hc: bool,
    /// No core runs.
    no_core: bool,
    /// Output the program prints just after the paint was credited, before the text goes out.
    late_output: Option<&'static [u8]>,
    /// The confirming `terminal.get` gets no answer.
    unconfirmed: bool,
    /// The terminal: `None` when it does not exist.
    terminal: Option<FakeTerminal>,
    /// An error kind `terminal.attach` answers with.
    attach_error: Option<&'static str>,
    /// The stream closes (the program exited) instead of painting.
    exits_on_attach: bool,
    /// The stream sends nothing at all.
    silent: bool,
    /// Writing typed text fails.
    data_fails: bool,
    /// The program exits right after the text arrives.
    exits_after_data: bool,
    /// Every call, as (method, params).
    calls: Vec<(String, Value)>,
    /// Every frame sent.
    sent: Vec<Outgoing>,
    /// Frames waiting to be received.
    inbox: VecDeque<Incoming>,
}

struct FakeTerminal {
    live: bool,
    cols: u64,
    rows: u64,
    /// The first paint, in frames.
    paint: Vec<Vec<u8>>,
}

impl FakeTerminal {
    fn with_paint(paint: &[&[u8]]) -> FakeTerminal {
        FakeTerminal {
            live: true,
            cols: 97,
            rows: 31,
            paint: paint.iter().map(|p| p.to_vec()).collect(),
        }
    }
}

const CHANNEL: u32 = 5;

impl Fake {
    fn bracketed() -> Fake {
        Fake {
            terminal: Some(FakeTerminal::with_paint(&[
                b"\x1b[?2004l\x1b[H\x1b[2J\x1b[?2004h> ",
            ])),
            ..Fake::default()
        }
    }

    fn plain() -> Fake {
        Fake {
            terminal: Some(FakeTerminal::with_paint(&[b"\x1b[?2004l\x1b[H\x1b[2J$ "])),
            ..Fake::default()
        }
    }

    fn reply(&mut self, id: &Value, result: Result<Value, &str>) {
        let message = match result {
            Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
            Err(kind) => json!({"jsonrpc": "2.0", "id": id,
                "error": {"code": -32000, "message": kind, "data": {"kind": kind}}}),
        };
        self.inbox.push_back(Incoming {
            channel: 0,
            kind: wire::DATA,
            payload: message.to_string().into_bytes(),
        });
    }

    fn record(&self) -> Result<Value, &'static str> {
        match &self.terminal {
            None => Err("not_found"),
            Some(t) => Ok(
                json!({"address": "t7", "state": if t.live { "live" } else { "finished" },
                "cols": t.cols, "rows": t.rows}),
            ),
        }
    }

    fn handle(&mut self, frame: &Outgoing) -> io::Result<()> {
        self.sent.push(frame.clone());
        match frame {
            Outgoing::Data {
                channel: 0,
                payload,
            } => {
                let request: Value =
                    serde_json::from_slice(payload).expect("JSON-RPC on channel 0");
                let method = request["method"].as_str().unwrap().to_owned();
                self.calls.push((method.clone(), request["params"].clone()));
                let id = request["id"].clone();
                let typed = !self.typed().is_empty();
                match method.as_str() {
                    "terminal.get" if typed && self.unconfirmed => {}
                    "terminal.get" => {
                        let record = self.record();
                        self.reply(&id, record);
                    }
                    "terminal.attach" => {
                        if let Some(kind) = self.attach_error {
                            self.reply(&id, Err(kind));
                            return Ok(());
                        }
                        let record = self.record();
                        let Ok(record) = record else {
                            self.reply(&id, Err("not_found"));
                            return Ok(());
                        };
                        self.reply(
                            &id,
                            Ok(json!({"channel": CHANNEL, "terminal": record,
                            "resize_notifications": false, "automatic_input": true})),
                        );
                        if self.exits_on_attach {
                            let reason =
                                br#"{"reason":"exited","exit_code":0,"signal":null}"#.to_vec();
                            self.inbox.push_back(Incoming {
                                channel: CHANNEL,
                                kind: wire::CLOSE,
                                payload: reason,
                            });
                        } else if !self.silent {
                            let paint = self
                                .terminal
                                .as_ref()
                                .map(|t| t.paint.clone())
                                .unwrap_or_default();
                            for p in paint {
                                self.inbox.push_back(Incoming {
                                    channel: CHANNEL,
                                    kind: wire::DATA,
                                    payload: p,
                                });
                            }
                        }
                    }
                    other => panic!("the sink must not call {other}"),
                }
            }
            Outgoing::Data { .. } => {
                if self.data_fails {
                    return Err(io::Error::from(io::ErrorKind::BrokenPipe));
                }
                if self.exits_after_data
                    && let Some(t) = self.terminal.as_mut()
                {
                    t.live = false;
                }
            }
            Outgoing::Close { channel } => {
                self.inbox.push_back(Incoming {
                    channel: *channel,
                    kind: wire::CLOSE,
                    payload: vec![],
                });
            }
            Outgoing::Credit { channel, .. } => {
                if let Some(late) = self.late_output.take() {
                    self.inbox.push_back(Incoming {
                        channel: *channel,
                        kind: wire::DATA,
                        payload: late.to_vec(),
                    });
                }
            }
        }
        Ok(())
    }

    /// The bytes typed into the terminal.
    fn typed(&self) -> Vec<u8> {
        self.sent
            .iter()
            .filter_map(|f| match f {
                Outgoing::Data { channel, payload } if *channel != 0 => Some(payload.clone()),
                _ => None,
            })
            .flatten()
            .collect()
    }

    fn methods(&self) -> Vec<&str> {
        self.calls.iter().map(|(m, _)| m.as_str()).collect()
    }
}

#[derive(Clone)]
struct FakeConnector(Arc<Mutex<Fake>>);

struct FakeTransport(Arc<Mutex<Fake>>);

impl Transport for FakeTransport {
    fn send(&mut self, frame: &Outgoing) -> io::Result<()> {
        // Every frame must encode, as the real transport would.
        frame.encode()?;
        self.0.lock().unwrap().handle(frame)
    }

    fn recv(&mut self, _deadline: Instant) -> Result<Incoming, RecvError> {
        self.0
            .lock()
            .unwrap()
            .inbox
            .pop_front()
            .ok_or(RecvError::Timeout)
    }
}

impl Connector for FakeConnector {
    fn connect(&self) -> Result<Box<dyn Transport>, ConnectError> {
        if self.0.lock().unwrap().no_core {
            return Err(ConnectError::NoCore("no core".into()));
        }
        if self.0.lock().unwrap().no_hc {
            return Err(ConnectError::NoHc(io::Error::from(io::ErrorKind::NotFound)));
        }
        Ok(Box::new(FakeTransport(self.0.clone())))
    }
}

struct Setup {
    fake: Arc<Mutex<Fake>>,
    clipboard: Arc<FakeClipboard>,
    sink: HerdrSink<FakeConnector>,
}

fn setup(fake: Fake) -> Setup {
    setup_with(fake, FakeClipboard::default())
}

fn setup_with(fake: Fake, clipboard: FakeClipboard) -> Setup {
    let fake = Arc::new(Mutex::new(fake));
    let clipboard = Arc::new(clipboard);
    let timeouts = Timeouts {
        call: Duration::ZERO,
        paint: Duration::ZERO,
        settle: Duration::ZERO,
    };
    let sink =
        HerdrSink::new(FakeConnector(fake.clone()), clipboard.clone()).with_timeouts(timeouts);
    Setup {
        fake,
        clipboard,
        sink,
    }
}

fn t7() -> Target {
    Target {
        terminal: "t7".into(),
        machine: None,
    }
}

impl Setup {
    fn deliver(&self, text: &str) -> Delivery {
        self.sink.deliver(
            text,
            &DeliverOptions {
                target: Some(&t7()),
            },
        )
    }

    fn typed(&self) -> String {
        String::from_utf8(self.fake.lock().unwrap().typed()).unwrap()
    }

    fn methods(&self) -> Vec<String> {
        self.fake
            .lock()
            .unwrap()
            .methods()
            .into_iter()
            .map(str::to_owned)
            .collect()
    }
}

fn inserted(notes: Vec<Note>) -> Delivery {
    Delivery {
        code: OutcomeCode::Inserted,
        reason: None,
        notes,
    }
}

fn fallback_copied(reason: Reason) -> Delivery {
    Delivery {
        code: OutcomeCode::FallbackCopied,
        reason: Some(reason),
        notes: vec![],
    }
}

fn joined() -> Note {
    Note {
        code: NoteCode::JoinedLines,
        reason: None,
    }
}

#[test]
fn multi_line_text_is_one_bracketed_paste() {
    let s = setup(Fake::bracketed());
    assert_eq!(s.deliver("first line\nsecond line"), inserted(vec![]));
    assert_eq!(s.typed(), "\x1b[200~first line\nsecond line\x1b[201~");
    assert!(s.clipboard.copied().is_empty());
}

#[test]
fn without_bracketed_paste_lines_are_joined() {
    let s = setup(Fake::plain());
    assert_eq!(
        s.deliver("first line\nsecond\tline\r\nthird"),
        inserted(vec![joined()])
    );
    assert_eq!(s.typed(), "first line second line third");
}

#[test]
fn a_single_line_without_bracketed_paste_has_no_note() {
    let s = setup(Fake::plain());
    assert_eq!(s.deliver("just one line"), inserted(vec![]));
    assert_eq!(s.typed(), "just one line");
}

#[test]
fn a_paint_without_any_mode_is_plain() {
    let s = setup(Fake {
        terminal: Some(FakeTerminal::with_paint(&[b"$ "])),
        ..Fake::default()
    });
    assert_eq!(s.deliver("a\nb"), inserted(vec![joined()]));
    assert_eq!(s.typed(), "a b");
}

#[test]
fn the_mode_is_read_across_paint_frames() {
    let paint: &[&[u8]] = &[b"\x1b[?2004l\x1b[2J", b"\x1b[?20", b"04h> "];
    let s = setup(Fake {
        terminal: Some(FakeTerminal::with_paint(paint)),
        ..Fake::default()
    });
    s.deliver("x\ny");
    assert_eq!(s.typed(), "\x1b[200~x\ny\x1b[201~");
}

#[test]
fn control_characters_never_reach_the_terminal() {
    let s = setup(Fake::bracketed());
    s.deliver("a\x1b[201~\x1b]52;c;evil\x07b\x03\r\x7f");
    let typed = s.typed();
    assert_eq!(typed, "\x1b[200~a[201~]52;c;evilb\n\x1b[201~");
    assert_eq!(typed.matches('\x1b').count(), 2, "only the paste markers");
}

#[test]
fn nothing_presses_enter_resizes_or_focuses() {
    for fake in [Fake::bracketed(), Fake::plain()] {
        let s = setup(fake);
        s.deliver("one\ntwo\r\nthree\r");
        assert!(
            !s.typed().contains('\r'),
            "no carriage return: {:?}",
            s.typed()
        );
        let fake = s.fake.lock().unwrap();
        for frame in &fake.sent {
            assert!(
                matches!(frame.kind(), wire::DATA | wire::CREDIT | wire::CLOSE),
                "{frame:?}"
            );
        }
        // Only reads and the attach: never terminal.send or terminal.keys.
        assert_eq!(
            fake.methods(),
            ["terminal.get", "terminal.attach", "terminal.get"]
        );
    }
}

#[test]
fn attaches_at_the_current_size_without_history() {
    let s = setup(Fake::bracketed());
    s.deliver("x");
    let fake = s.fake.lock().unwrap();
    let (_, params) = &fake.calls[1];
    assert_eq!(
        params,
        &json!({"terminal": "t7", "cols": 97, "rows": 31, "history": 0})
    );
}

#[test]
fn credits_the_paint_and_detaches() {
    let s = setup(Fake::bracketed());
    s.deliver("x");
    let fake = s.fake.lock().unwrap();
    let paint_len = fake.terminal.as_ref().unwrap().paint[0].len() as u32;
    assert!(fake.sent.contains(&Outgoing::Credit {
        channel: CHANNEL,
        bytes: paint_len
    }));
    assert_eq!(
        fake.sent.last(),
        Some(&Outgoing::Close { channel: CHANNEL })
    );
}

#[test]
fn remote_terminals_are_addressed_through_their_machine() {
    let s = setup(Fake::bracketed());
    let target = Target {
        terminal: "t7".into(),
        machine: Some("box".into()),
    };
    assert_eq!(
        s.sink.deliver(
            "hi",
            &DeliverOptions {
                target: Some(&target)
            }
        ),
        inserted(vec![])
    );
    let fake = s.fake.lock().unwrap();
    assert!(
        fake.calls.iter().all(|(_, p)| p["terminal"] == "box/t7"),
        "{:?}",
        fake.calls
    );
}

#[test]
fn address_forms() {
    let t = |terminal: &str, machine: Option<&str>| Target {
        terminal: terminal.into(),
        machine: machine.map(Into::into),
    };
    assert_eq!(address(&t("t7", None)), Some("t7".into()));
    assert_eq!(address(&t("t1b", Some("box"))), Some("box/t1b".into()));
    for bad in [
        t("box/t7", None),
        t("reviewer", None),
        t(" ", None),
        t("t7", Some("")),
        t("t7", Some("a/b")),
    ] {
        assert_eq!(address(&bad), None, "{bad:?}");
    }
}

#[test]
fn names_and_smuggled_machines_are_refused() {
    for bad in ["reviewer", "box/t7", "t7/../t8", "t7 "] {
        let s = setup(Fake::bracketed());
        let target = Target {
            terminal: bad.into(),
            machine: None,
        };
        assert_eq!(
            s.sink.check(Some(&target)),
            Err(CheckError::InvalidTarget),
            "{bad}"
        );
        let d = s.sink.deliver(
            "x",
            &DeliverOptions {
                target: Some(&target),
            },
        );
        assert_eq!(d, fallback_copied(Reason::TargetGone), "{bad}");
        assert!(
            s.methods().is_empty(),
            "herdr-core was not asked about {bad}"
        );
    }
}

#[test]
fn without_a_running_core_nothing_is_started_and_the_text_is_copied() {
    let s = setup(Fake {
        no_core: true,
        ..Fake::bracketed()
    });
    assert_eq!(s.sink.check(Some(&t7())), Err(CheckError::TargetNotFound));
    assert_eq!(s.deliver("x"), fallback_copied(Reason::TargetGone));
}

#[test]
fn the_mode_is_read_again_right_before_the_write() {
    let s = setup(Fake {
        late_output: Some(b"\x1b[?2004l"),
        ..Fake::bracketed()
    });
    assert_eq!(s.deliver("a\nb"), inserted(vec![joined()]));
    assert_eq!(
        s.typed(),
        "a b",
        "typed as one line: the program turned bracketed paste off"
    );
}

#[test]
fn an_unconfirmed_paste_is_inserted_with_a_note() {
    let s = setup(Fake {
        unconfirmed: true,
        ..Fake::bracketed()
    });
    assert_eq!(s.deliver("x"), inserted(vec![note(NoteCode::Unconfirmed)]));
    assert!(
        s.clipboard.copied().is_empty(),
        "not copied: the text is in the terminal"
    );
}

#[test]
fn too_large_text_is_never_inserted() {
    let s = setup(Fake::bracketed());
    let big = "a".repeat(text::MAX_INSERT_BYTES + 1);
    assert_eq!(s.deliver(&big), fallback_copied(Reason::TooLarge));
    assert!(s.methods().is_empty(), "herdr-core was not even asked");
    assert_eq!(s.clipboard.copied(), vec![big]);
}

#[test]
fn the_limit_counts_sanitised_text() {
    let s = setup(Fake::bracketed());
    let text = format!("{}\x1b\x1b", "a".repeat(text::MAX_INSERT_BYTES));
    assert_eq!(s.deliver(&text), inserted(vec![]));
}

#[test]
fn a_terminal_that_is_gone_falls_back_to_the_clipboard() {
    let s = setup(Fake::default());
    assert_eq!(s.deliver("two\nlines"), fallback_copied(Reason::TargetGone));
    assert_eq!(
        s.clipboard.copied(),
        vec!["two\nlines"],
        "with its line breaks"
    );
    assert!(s.typed().is_empty());
}

#[test]
fn a_finished_terminal_is_gone() {
    let mut t = FakeTerminal::with_paint(&[b"$ "]);
    t.live = false;
    let s = setup(Fake {
        terminal: Some(t),
        ..Fake::default()
    });
    assert_eq!(s.deliver("x"), fallback_copied(Reason::TargetGone));
    assert_eq!(s.methods(), ["terminal.get"]);
}

#[test]
fn a_program_that_exits_on_attach_is_gone() {
    let s = setup(Fake {
        exits_on_attach: true,
        ..Fake::bracketed()
    });
    assert_eq!(s.deliver("x"), fallback_copied(Reason::TargetGone));
    assert!(s.typed().is_empty());
}

#[test]
fn without_hc_the_target_is_unreachable() {
    let s = setup(Fake {
        no_hc: true,
        ..Fake::bracketed()
    });
    assert_eq!(s.deliver("x"), fallback_copied(Reason::TargetGone));
}

#[test]
fn a_refused_attach_is_an_insert_failure() {
    let s = setup(Fake {
        attach_error: Some("unavailable"),
        ..Fake::bracketed()
    });
    assert_eq!(s.deliver("x"), fallback_copied(Reason::InsertFailed));
    let s = setup(Fake {
        attach_error: Some("not_found"),
        ..Fake::bracketed()
    });
    assert_eq!(
        s.deliver("x"),
        fallback_copied(Reason::TargetGone),
        "gone between get and attach"
    );
}

#[test]
fn no_first_paint_is_an_insert_failure() {
    let s = setup(Fake {
        silent: true,
        ..Fake::bracketed()
    });
    assert_eq!(s.deliver("x"), fallback_copied(Reason::InsertFailed));
    assert!(
        s.typed().is_empty(),
        "nothing typed without knowing the mode"
    );
}

#[test]
fn a_failed_write_is_an_insert_failure() {
    let s = setup(Fake {
        data_fails: true,
        ..Fake::bracketed()
    });
    assert_eq!(s.deliver("x"), fallback_copied(Reason::InsertFailed));
}

#[test]
fn a_program_gone_before_the_confirmation_is_unconfirmed() {
    let s = setup(Fake {
        exits_after_data: true,
        ..Fake::bracketed()
    });
    assert_eq!(s.deliver("x"), inserted(vec![note(NoteCode::Unconfirmed)]));
}

#[test]
fn without_a_clipboard_the_text_is_kept_with_the_reason() {
    for (fake, reason) in [
        (Fake::default(), Reason::TargetGone),
        (
            Fake {
                attach_error: Some("unavailable"),
                ..Fake::bracketed()
            },
            Reason::InsertFailed,
        ),
    ] {
        let s = setup_with(fake, FakeClipboard::broken());
        assert_eq!(
            s.deliver("x"),
            Delivery {
                code: OutcomeCode::Kept,
                reason: Some(reason),
                notes: vec![]
            }
        );
        assert!(s.typed().is_empty());
    }
    let s = setup_with(Fake::bracketed(), FakeClipboard::broken());
    let big = "a".repeat(text::MAX_INSERT_BYTES + 1);
    assert_eq!(s.deliver(&big).reason, Some(Reason::TooLarge));
}

#[test]
fn empty_text_types_nothing() {
    let s = setup(Fake::bracketed());
    assert_eq!(s.deliver("\x1b\x07"), inserted(vec![]));
    assert!(s.methods().is_empty());
}

#[test]
fn check_finds_live_terminals_only() {
    let s = setup(Fake::bracketed());
    assert_eq!(s.sink.check(Some(&t7())), Ok(()));
    assert_eq!(s.methods(), ["terminal.get"], "check never attaches");

    let s = setup(Fake::default());
    assert_eq!(s.sink.check(Some(&t7())), Err(CheckError::TargetNotFound));

    let mut finished = FakeTerminal::with_paint(&[]);
    finished.live = false;
    let s = setup(Fake {
        terminal: Some(finished),
        ..Fake::default()
    });
    assert_eq!(s.sink.check(Some(&t7())), Err(CheckError::TargetNotFound));
}

#[test]
fn check_needs_a_target_and_hc() {
    let s = setup(Fake::bracketed());
    assert_eq!(s.sink.check(None), Err(CheckError::MissingTarget));
    let blank = Target {
        terminal: String::new(),
        machine: None,
    };
    assert_eq!(s.sink.check(Some(&blank)), Err(CheckError::InvalidTarget));
    let s = setup(Fake {
        no_hc: true,
        ..Fake::bracketed()
    });
    assert_eq!(s.sink.check(Some(&t7())), Err(CheckError::SinkUnavailable));
}

fn t9() -> Target {
    Target {
        terminal: "t9".into(),
        machine: None,
    }
}

#[test]
fn back_to_back_dictations_into_one_terminal_get_a_space_between() {
    let s = setup(Fake::bracketed());
    assert_eq!(s.deliver("Add a test."), inserted(vec![]));
    assert_eq!(s.deliver("Then run it"), inserted(vec![]));
    assert_eq!(
        s.typed(),
        "\x1b[200~Add a test.\x1b[201~\x1b[200~ Then run it\x1b[201~"
    );
}

#[test]
fn no_space_after_whitespace_before_punctuation_or_in_another_terminal() {
    let s = setup(Fake::bracketed());
    s.deliver("one ");
    s.deliver("two");
    s.deliver(", three");
    s.sink.deliver(
        "four",
        &DeliverOptions {
            target: Some(&t9()),
        },
    );
    assert_eq!(
        s.typed(),
        "\x1b[200~one \x1b[201~\x1b[200~two\x1b[201~\x1b[200~, three\x1b[201~\x1b[200~four\x1b[201~"
    );
}

#[test]
fn text_that_did_not_reach_the_terminal_does_not_count() {
    let s = setup(Fake::bracketed());
    s.deliver("first");
    s.fake.lock().unwrap().data_fails = true;
    assert_eq!(s.deliver("lost"), fallback_copied(Reason::InsertFailed));
    s.fake.lock().unwrap().data_fails = false;
    s.deliver("second");
    assert!(
        s.typed().ends_with("\x1b[200~ second\x1b[201~"),
        "{:?}",
        s.typed()
    );
}

#[test]
fn the_space_rule_looks_at_word_characters_only() {
    let last = |ends_in_space| Last {
        address: "t7".into(),
        ends_in_space,
    };
    assert!(needs_space(Some(&last(false)), "t7", "Hello"));
    assert!(needs_space(Some(&last(false)), "t7", "42 files"));
    assert!(needs_space(Some(&last(false)), "t7", "Ärger"));
    assert!(!needs_space(Some(&last(true)), "t7", "Hello"));
    assert!(!needs_space(Some(&last(false)), "t7", "(aside)"));
    assert!(!needs_space(Some(&last(false)), "t7", " already"));
    assert!(!needs_space(Some(&last(false)), "t7", ""));
    assert!(!needs_space(Some(&last(false)), "vps/t7", "Hello"));
    assert!(!needs_space(None, "t7", "Hello"));
}
