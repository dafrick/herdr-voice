//! The worker's stderr, untrusted like its replies (isolate-speech-engine design 5): read on a thread of its own,
//! each line cut to [`MAX_LINE`] bytes, at most [`LINES_PER_SECOND`] lines a second (the rest dropped and counted),
//! control characters removed, and handed on with an `earful-transcribe: ` prefix.

use std::io::{BufRead, BufReader, Read};
use std::time::{Duration, Instant};

/// The longest line kept, in bytes of the worker's output; the rest of the line is dropped.
pub const MAX_LINE: usize = 512;
/// The most lines kept in one second; the rest are dropped, and a line says how many.
pub const LINES_PER_SECOND: usize = 20;

/// Where the cleaned lines go: the service's log, or a test.
pub type Sink = Box<dyn FnMut(&str) + Send>;

/// One line as it may be logged: the first [`MAX_LINE`] bytes, as text, without control characters (C0, DEL and
/// C1, as UTF-8 or as raw bytes) or the marks that reorder text, with the prefix.
pub fn clean(line: &[u8]) -> String {
    let line = &line[..line.len().min(MAX_LINE)];
    let text: String = String::from_utf8_lossy(line)
        .chars()
        .filter(|&c| !c.is_control() && !reorders(c) && c != '\u{fffd}')
        .collect();
    format!("earful-transcribe: {}", text.trim_end())
}

/// The marks that reorder or hide text in a terminal, which `char::is_control` does not cover.
fn reorders(c: char) -> bool {
    matches!(c, '\u{2028}' | '\u{2029}' | '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// The rate limit: at most [`LINES_PER_SECOND`] lines in each second from the first of them.
#[derive(Debug)]
pub struct Limit {
    window: Option<Instant>,
    kept: usize,
    dropped: u64,
}

impl Limit {
    pub fn new() -> Limit {
        Limit {
            window: None,
            kept: 0,
            dropped: 0,
        }
    }

    /// Whether a line read at `now` is kept; when a new second starts after drops, also how many were dropped.
    pub fn admit(&mut self, now: Instant) -> (bool, Option<u64>) {
        let mut report = None;
        if self
            .window
            .is_none_or(|start| now.duration_since(start) >= Duration::from_secs(1))
        {
            self.window = Some(now);
            self.kept = 0;
            if self.dropped > 0 {
                report = Some(std::mem::take(&mut self.dropped));
            }
        }
        if self.kept < LINES_PER_SECOND {
            self.kept += 1;
            (true, report)
        } else {
            self.dropped += 1;
            (false, report)
        }
    }

    /// The lines dropped since the last report.
    pub fn dropped(&self) -> u64 {
        self.dropped
    }
}

impl Default for Limit {
    fn default() -> Self {
        Limit::new()
    }
}

fn dropped_line(n: u64) -> String {
    format!("earful-transcribe: ({n} more lines dropped)")
}

/// Reads `stderr` to its end, handing each kept line to `sink`. A line longer than [`MAX_LINE`] is cut there; its
/// rest is read and dropped, so a line without an end costs no memory.
pub fn forward(stderr: impl Read, mut sink: Sink) {
    let mut reader = BufReader::new(stderr);
    let mut limit = Limit::new();
    let mut line = Vec::with_capacity(MAX_LINE);
    loop {
        line.clear();
        match read_line(&mut reader, &mut line) {
            Ok(false) | Err(_) => break,
            Ok(true) => {}
        }
        let (kept, report) = limit.admit(Instant::now());
        if let Some(n) = report {
            sink(&dropped_line(n));
        }
        if kept {
            sink(&clean(&line));
        }
    }
    if limit.dropped() > 0 {
        sink(&dropped_line(limit.dropped()));
    }
}

/// Reads one line into `line`, at most [`MAX_LINE`] bytes of it; false at the end with nothing read.
fn read_line(reader: &mut impl BufRead, line: &mut Vec<u8>) -> std::io::Result<bool> {
    let mut any = false;
    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            return Ok(any);
        }
        any = true;
        let (part, end) = match buf.iter().position(|&b| b == b'\n') {
            Some(i) => (&buf[..i], Some(i + 1)),
            None => (buf, None),
        };
        let room = MAX_LINE.saturating_sub(line.len());
        line.extend_from_slice(&part[..part.len().min(room)]);
        let used = end.unwrap_or(buf.len());
        reader.consume(used);
        if end.is_some() {
            return Ok(true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_loses_its_control_characters_and_is_cut() {
        let line = b"\x1b[31mred\x1b[0m \x07\x08\x00\x7f\x9b31m \xc2\x9b2J \xe2\x80\xaereversed";
        let cleaned = clean(line);
        assert_eq!(cleaned, "earful-transcribe: [31mred[0m 31m 2J reversed");
        assert!(!cleaned.chars().any(|c| c.is_control()));
        let long = vec![b'x'; 2000];
        assert_eq!(clean(&long).len(), "earful-transcribe: ".len() + MAX_LINE);
    }

    #[test]
    fn at_most_twenty_lines_a_second_and_the_rest_counted() {
        // timing: a starting point only; the limit is given each line's time, so nothing waits.
        let start = Instant::now();
        let mut limit = Limit::new();
        let kept = (0..100).filter(|_| limit.admit(start).0).count();
        assert_eq!(kept, LINES_PER_SECOND);
        assert_eq!(limit.dropped(), 80);
        // The next second reports the drops and keeps lines again.
        // timing: a time handed to the limit, not a wait.
        let next = start + Duration::from_secs(1);
        assert_eq!(limit.admit(next), (true, Some(80)));
        assert_eq!(limit.dropped(), 0);
    }

    #[test]
    fn a_flood_is_cut_to_lines_and_a_count() {
        let mut flood = Vec::new();
        for _ in 0..1000 {
            flood.extend_from_slice(&[b'x'; 1023]);
            flood.push(b'\n');
        }
        flood.extend_from_slice(&[b'y'; 100_000]);
        let lines = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen = std::sync::Arc::clone(&lines);
        forward(
            &flood[..],
            Box::new(move |line| seen.lock().unwrap().push(line.into())),
        );
        let lines = lines.lock().unwrap();
        assert!(
            lines
                .iter()
                .all(|l| l.len() <= "earful-transcribe: ".len() + MAX_LINE)
        );
        let kept = lines.iter().filter(|l| !l.contains("dropped")).count();
        let dropped: u64 = lines
            .iter()
            .filter_map(|l| {
                l.strip_prefix("earful-transcribe: (")?
                    .split(' ')
                    .next()?
                    .parse::<u64>()
                    .ok()
            })
            .sum();
        assert_eq!(kept as u64 + dropped, 1001, "{} kept", kept);
        assert!(dropped > 0);
    }
}
