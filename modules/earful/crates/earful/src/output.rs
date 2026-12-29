//! CLI output per ADR 0004: readable text in a terminal, TOON otherwise, JSON with `--json`. Data goes to
//! stdout; a failure also prints one line on stderr. Text and TOON end with next commands; JSON never does.

use std::io::{IsTerminal, Write};

use serde_json::{Value, json};

/// The output format.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    /// Readable text, for a terminal.
    Text,
    /// TOON, when stdout is not a terminal.
    Toon,
    /// JSON, with `--json`.
    Json,
}

impl Format {
    /// The format for this run.
    pub fn detect(json: bool) -> Format {
        if json {
            Format::Json
        } else if std::io::stdout().is_terminal() {
            Format::Text
        } else {
            Format::Toon
        }
    }
}

/// What a command prints: its data, its text form and the next commands to suggest.
#[derive(Debug, Clone)]
pub struct Output {
    /// The data; `--json` prints exactly this.
    pub data: Value,
    /// The readable form.
    pub text: String,
    /// Suggested next commands.
    pub next: Vec<String>,
}

impl Output {
    /// An output with no next commands.
    pub fn new(data: Value, text: impl Into<String>) -> Output {
        Output {
            data,
            text: text.into(),
            next: Vec::new(),
        }
    }

    /// Adds next commands.
    pub fn next(mut self, commands: &[&str]) -> Output {
        self.next = commands.iter().map(|c| c.to_string()).collect();
        self
    }

    /// Renders the output in `format`.
    pub fn render(&self, format: Format) -> String {
        match format {
            Format::Json => format!("{}\n", self.data),
            Format::Text => {
                // The text holds strings from the service (owners, targets, details, results), which may come
                // from another client, an older service or whatever listens on a stale port: nothing in it may
                // reach the terminal as an escape sequence (harden-dependency-use design 6).
                let mut out = crate::sink::text::sanitize(self.text.trim_end());
                out.push('\n');
                if !self.next.is_empty() {
                    out.push_str("\nNext:\n");
                    for command in &self.next {
                        out.push_str(&format!("  {command}\n"));
                    }
                }
                out
            }
            Format::Toon => {
                // TOON documents are objects; a reply that is not one (`earful last` with nothing kept is null)
                // goes under `result`.
                let mut data = match &self.data {
                    Value::Object(_) => self.data.clone(),
                    other => json!({ "result": other }),
                };
                if !self.next.is_empty()
                    && let Value::Object(map) = &mut data
                {
                    map.insert("next".into(), json!(self.next));
                }
                let mut out =
                    toon_format::encode_default(&data).unwrap_or_else(|_| data.to_string());
                out.push('\n');
                out
            }
        }
    }

    /// Prints the output on stdout.
    pub fn print(&self, format: Format) {
        let mut stdout = std::io::stdout().lock();
        let _ = stdout.write_all(self.render(format).as_bytes());
        let _ = stdout.flush();
    }
}

/// A failed command: what failed and what to do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    /// A stable code, such as `not_running` or `usage`.
    pub code: String,
    /// What failed.
    pub message: String,
    /// What to do.
    pub hint: String,
    /// The exit code: 1, or 2 for a usage error.
    pub exit: u8,
    /// More of the command's data, beside `error` in `--json` (`version`'s own fields when the install is broken).
    pub data: Option<Box<serde_json::Map<String, Value>>>,
}

impl Failure {
    /// An error (exit 1).
    pub fn new(code: &str, message: impl Into<String>, hint: impl Into<String>) -> Failure {
        Failure {
            code: code.into(),
            message: message.into(),
            hint: hint.into(),
            exit: 1,
            data: None,
        }
    }

    /// The same failure with `data`'s fields beside `error` (an object; anything else adds nothing).
    pub fn with_data(mut self, data: Value) -> Failure {
        if let Value::Object(map) = data {
            self.data = Some(Box::new(map));
        }
        self
    }

    /// The structured error on stdout.
    pub fn output(&self) -> Output {
        let mut data = self.data.as_deref().cloned().unwrap_or_default();
        data.insert(
            "error".into(),
            json!({"code": self.code, "message": self.message, "hint": self.hint}),
        );
        let data = Value::Object(data);
        Output::new(data, format!("Error: {}\n{}", self.message, self.hint))
    }

    /// Prints the structured error on stdout and one line on stderr.
    pub fn print(&self, format: Format) {
        self.output().print(format);
        let _ = writeln!(
            std::io::stderr(),
            "earful: {}",
            crate::sink::text::label(&self.message, usize::MAX)
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats() {
        let out = Output::new(json!({"version": "1", "protocol": "1.0.0"}), "earful 1")
            .next(&["earful status"]);
        assert_eq!(
            out.render(Format::Json),
            "{\"version\":\"1\",\"protocol\":\"1.0.0\"}\n"
        );
        assert_eq!(
            out.render(Format::Text),
            "earful 1\n\nNext:\n  earful status\n"
        );
        let toon = out.render(Format::Toon);
        assert!(toon.contains("version: \"1\""), "{toon}");
        assert!(toon.contains("next[1]: earful status"), "{toon}");
    }

    #[test]
    fn toon_wraps_a_reply_that_is_not_an_object() {
        let out = Output::new(Value::Null, "No result is kept.").next(&["earful start"]);
        assert_eq!(out.render(Format::Json), "null\n");
        let toon = out.render(Format::Toon);
        assert!(toon.contains("result: null"), "{toon}");
        assert!(toon.contains("next[1]: earful start"), "{toon}");
    }

    #[test]
    fn no_escape_sequence_reaches_the_terminal() {
        // An owner or a device name from the service with an escape sequence, a bell and a bidi override.
        let out = Output::new(
            json!({"owner": "a\u{1b}[2Jb\u{7}\u{202e}c"}),
            "by a\u{1b}[2Jb\u{7}\u{202e}c\nnext line",
        );
        assert_eq!(out.render(Format::Text), "by a[2Jbc\nnext line\n");
        for format in [Format::Toon, Format::Json] {
            let rendered = out.render(format);
            assert!(
                !rendered.contains(['\u{1b}', '\u{7}']),
                "{format:?}: {rendered:?}"
            );
        }
    }

    #[test]
    fn failure_is_structured() {
        let failure = Failure::new(
            "not_running",
            "Earful is not running",
            "Run earful service connect",
        );
        let json = failure.output().render(Format::Json);
        let value: Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value["error"]["code"], "not_running");
        assert_eq!(value["error"]["hint"], "Run earful service connect");
    }

    #[test]
    fn a_failure_can_keep_the_commands_own_fields_beside_its_error() {
        let failure = Failure::new("broken_install", "broken", "Reinstall Earful.")
            .with_data(json!({"version": "1", "error": "replaced"}));
        let value: Value = serde_json::from_str(&failure.output().render(Format::Json)).unwrap();
        assert_eq!(value["version"], "1");
        assert_eq!(value["error"]["code"], "broken_install");
    }
}
