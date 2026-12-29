//! The worker's stderr, untrusted like its replies (isolate-speech-engine design 5): read on a thread of its own,
//! each line cut to [`MAX_LINE`] bytes, at most [`LINES_PER_SECOND`] lines a second (the rest dropped and counted),
//! control characters and the characters that reorder or hide text removed, and handed on with an
//! `earful-transcribe: ` prefix. A second thread writes how many lines were dropped once a flood ends, not only when
//! the next line comes.

use std::io::{BufRead, BufReader, Read};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The longest line kept, in bytes of the worker's output; the rest of the line is dropped.
pub const MAX_LINE: usize = 512;
/// The most lines kept in one second; the rest are dropped, and a line says how many.
pub const LINES_PER_SECOND: usize = 20;

/// Where the cleaned lines go: the service's log, or a test.
pub type Sink = Box<dyn FnMut(&str) + Send>;

/// One line as it may be logged: the first [`MAX_LINE`] bytes, as text, without control characters (C0, DEL and
/// C1, as UTF-8 or as raw bytes) or the characters that reorder or hide text, with the prefix.
pub fn clean(line: &[u8]) -> String {
    let line = &line[..line.len().min(MAX_LINE)];
    let text: String = String::from_utf8_lossy(line)
        .chars()
        .filter(|&c| !c.is_control() && !hides(c) && c != '\u{fffd}')
        .collect();
    format!("earful-transcribe: {}", text.trim_end())
}

/// The characters that reorder or hide text in a terminal, which `char::is_control` does not cover: line and
/// paragraph separators, the bidi marks, the zero-width ones, the soft hyphen, the byte order mark and the tags.
fn hides(c: char) -> bool {
    matches!(
        c,
        '\u{00ad}'
            | '\u{061c}'
            | '\u{200b}'..='\u{200f}'
            | '\u{2028}'..='\u{202e}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{2069}'
            | '\u{feff}'
            | '\u{e0000}'..='\u{e007f}'
    )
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

    /// At `now`, with no line read: once the second of the drops is over, how many were dropped, reported once.
    pub fn flush(&mut self, now: Instant) -> Option<u64> {
        let over = self
            .window
            .is_some_and(|start| now.duration_since(start) >= Duration::from_secs(1));
        if over && self.dropped > 0 {
            self.window = None;
            self.kept = 0;
            Some(std::mem::take(&mut self.dropped))
        } else {
            None
        }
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

/// The limit and the sink, shared by the reading thread and the one that writes the count after a flood.
struct State {
    limit: Limit,
    sink: Sink,
}

fn lock(state: &Mutex<State>) -> std::sync::MutexGuard<'_, State> {
    state.lock().unwrap_or_else(|e| e.into_inner())
}

/// Forwards `stderr` to `sink` on threads of its own until it ends; the reading thread, which ends with it. If the
/// threads cannot start, `sink` says so, and the pipe is closed.
pub fn spawn(
    stderr: impl Read + Send + 'static,
    sink: Sink,
) -> Option<std::thread::JoinHandle<()>> {
    let state = Arc::new(Mutex::new(State {
        limit: Limit::new(),
        sink,
    }));
    // The reader says when it starts dropping lines; the counter sleeps until then, and ends with the reader.
    let (dropping, drops) = mpsc::channel::<()>();
    let counting = Arc::clone(&state);
    let counter = std::thread::Builder::new()
        .name("earful-worker-stderr-count".into())
        .spawn(move || {
            while drops.recv().is_ok() {
                // Once the second of the drops is over, its count, unless the next line already wrote it.
                loop {
                    match drops.recv_timeout(Duration::from_secs(1)) {
                        Ok(()) => {}
                        Err(RecvTimeoutError::Disconnected) => return,
                        Err(RecvTimeoutError::Timeout) => {
                            let mut state = lock(&counting);
                            if let Some(n) = state.limit.flush(Instant::now()) {
                                (state.sink)(&dropped_line(n));
                            }
                            if state.limit.dropped() == 0 {
                                break;
                            }
                        }
                    }
                }
            }
        });
    if let Err(e) = counter {
        let mut state = lock(&state);
        (state.sink)(&format!(
            "earful-transcribe: (lines dropped are counted only at the next line: no thread: {e})"
        ));
    }
    let reading = Arc::clone(&state);
    let reader = std::thread::Builder::new()
        .name("earful-worker-stderr".into())
        .spawn(move || forward(stderr, &reading, Some(&dropping)));
    match reader {
        Ok(reader) => Some(reader),
        Err(e) => {
            let mut state = lock(&state);
            (state.sink)(&format!(
                "earful-transcribe: (its stderr is not logged: no thread: {e})"
            ));
            None
        }
    }
}

/// Reads `stderr` to its end, handing each kept line to the sink. A line longer than [`MAX_LINE`] is cut there; its
/// rest is read and dropped, so a line without an end costs no memory.
/// `dropping` hears of each first line dropped since the last count.
fn forward(stderr: impl Read, state: &Mutex<State>, dropping: Option<&mpsc::Sender<()>>) {
    let mut reader = BufReader::new(stderr);
    let mut line = Vec::with_capacity(MAX_LINE);
    loop {
        line.clear();
        match read_line(&mut reader, &mut line) {
            Ok(false) | Err(_) => break,
            Ok(true) => {}
        }
        let mut state = lock(state);
        let (kept, report) = state.limit.admit(Instant::now());
        if let Some(n) = report {
            (state.sink)(&dropped_line(n));
        }
        if kept {
            (state.sink)(&clean(&line));
        } else if state.limit.dropped() == 1
            && let Some(dropping) = dropping
        {
            let _ = dropping.send(());
        }
    }
    let mut state = lock(state);
    let n = state.limit.dropped();
    if n > 0 {
        (state.sink)(&dropped_line(n));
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

    // timing: the hang ceiling itself, not a limit on what a test waits for.
    const HANG: Duration = Duration::from_secs(60);

    #[test]
    fn a_line_loses_its_control_characters_and_is_cut() {
        let line = b"\x1b[31mred\x1b[0m \x07\x08\x00\x7f\x9b31m \xc2\x9b2J \xe2\x80\xaereversed";
        let cleaned = clean(line);
        assert_eq!(cleaned, "earful-transcribe: [31mred[0m 31m 2J reversed");
        let hidden = "a\u{200b}b\u{200c}c\u{200d}d\u{feff}e\u{00ad}f\u{2060}g\u{e0041}\u{e007f}h";
        assert_eq!(clean(hidden.as_bytes()), "earful-transcribe: abcdefgh");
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
    fn the_count_is_due_once_the_second_of_the_drops_is_over() {
        // timing: a starting point only; the limit is given each time, so nothing waits.
        let start = Instant::now();
        let mut limit = Limit::new();
        for _ in 0..30 {
            limit.admit(start);
        }
        assert_eq!(limit.flush(start), None);
        // timing: a time handed to the limit, not a wait.
        let later = start + Duration::from_secs(1);
        assert_eq!(limit.flush(later), Some(10));
        assert_eq!(limit.flush(later), None, "reported once");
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
        let state = Mutex::new(State {
            limit: Limit::new(),
            sink: Box::new(move |line| seen.lock().unwrap().push(line.into())),
        });
        forward(&flood[..], &state, None);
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

    #[test]
    fn the_count_comes_when_a_flood_ends_while_the_pipe_stays_open() {
        let (reader, mut writer) = std::io::pipe().unwrap();
        let (tx, rx) = mpsc::channel::<String>();
        spawn(
            reader,
            Box::new(move |line| {
                let _ = tx.send(line.into());
            }),
        );
        for _ in 0..100 {
            std::io::Write::write_all(&mut writer, b"flood\n").unwrap();
        }
        // The pipe stays open and nothing more comes: the count must still arrive.
        let count = loop {
            let line = rx
                .recv_timeout(HANG)
                .expect("no count while the pipe is open");
            if line.contains("dropped") {
                break line;
            }
        };
        assert!(count.ends_with("more lines dropped)"), "{count}");
        drop(writer);
    }
}
