//! Whether the program in a terminal has bracketed paste on. herdr-core reports no such field, but an attach's
//! first paint restores the terminal's modes, so the last `CSI ? … 2004 h` or `l` in what the stream has sent so
//! far says (design 7). The first paint starts by resetting modes (`?2004l`) and then sets those on, so only the
//! last one counts.

/// Follows the stream's escape sequences, across frame boundaries, for DEC private mode 2004.
#[derive(Debug, Default, Clone)]
pub struct PasteMode {
    state: State,
    /// The last value seen; `None` before any.
    on: Option<bool>,
}

#[derive(Debug, Default, Clone)]
enum State {
    #[default]
    Ground,
    Escape,
    /// Inside `CSI`: whether it is private (`?`), the numbers so far, and whether it can still be a mode set.
    Csi {
        private: bool,
        params: Vec<u32>,
        current: Option<u32>,
        plain: bool,
        first: bool,
    },
}

impl PasteMode {
    /// A tracker that has seen nothing.
    pub fn new() -> PasteMode {
        PasteMode::default()
    }

    /// Whether bracketed paste is on: the last `?2004h` or `?2004l` seen, off when there was none.
    pub fn on(&self) -> bool {
        self.on.unwrap_or(false)
    }

    /// Whether any `?2004h` or `?2004l` was seen.
    pub fn seen(&self) -> bool {
        self.on.is_some()
    }

    /// Feed bytes from the stream.
    pub fn feed(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.byte(b);
        }
    }

    fn byte(&mut self, b: u8) {
        // CAN and SUB abort a sequence; ESC starts a new one anywhere.
        if b == 0x18 || b == 0x1a {
            self.state = State::Ground;
            return;
        }
        if b == 0x1b {
            self.state = State::Escape;
            return;
        }
        self.state = match std::mem::take(&mut self.state) {
            State::Ground => State::Ground,
            State::Escape if b == b'[' => State::Csi {
                private: false,
                params: Vec::new(),
                current: None,
                plain: true,
                first: true,
            },
            State::Escape => State::Ground,
            State::Csi {
                private,
                mut params,
                mut current,
                mut plain,
                first,
            } => match b {
                b'?' if first => State::Csi {
                    private: true,
                    params,
                    current,
                    plain,
                    first: false,
                },
                b'0'..=b'9' => {
                    let digit = u32::from(b - b'0');
                    current = Some(
                        current
                            .unwrap_or(0)
                            .saturating_mul(10)
                            .saturating_add(digit),
                    );
                    State::Csi {
                        private,
                        params,
                        current,
                        plain,
                        first: false,
                    }
                }
                b';' => {
                    params.extend(current.take());
                    State::Csi {
                        private,
                        params,
                        current,
                        plain,
                        first: false,
                    }
                }
                // Other parameter bytes (`:`, `<`, `=`, `>`) and intermediates: not a plain mode set.
                0x20..=0x3f => {
                    plain = false;
                    State::Csi {
                        private,
                        params,
                        current,
                        plain,
                        first: false,
                    }
                }
                0x40..=0x7e => {
                    params.extend(current.take());
                    if private && plain && (b == b'h' || b == b'l') && params.contains(&2004) {
                        self.on = Some(b == b'h');
                    }
                    State::Ground
                }
                // Control characters inside a sequence are executed and the sequence goes on.
                0x00..=0x1f => State::Csi {
                    private,
                    params,
                    current,
                    plain,
                    first,
                },
                _ => State::Ground,
            },
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mode(stream: &[u8]) -> Option<bool> {
        let mut m = PasteMode::new();
        m.feed(stream);
        m.seen().then(|| m.on())
    }

    #[test]
    fn nothing_seen_is_off() {
        let m = PasteMode::new();
        assert!(!m.on() && !m.seen());
        assert_eq!(mode(b"plain text, $ prompt"), None);
    }

    #[test]
    fn the_last_setting_wins() {
        assert_eq!(mode(b"\x1b[?2004h"), Some(true));
        assert_eq!(mode(b"\x1b[?2004l"), Some(false));
        assert_eq!(
            mode(b"\x1b[?2004l\x1b[H\x1b[2J\x1b[?2004h prompt$ "),
            Some(true)
        );
        assert_eq!(mode(b"\x1b[?2004h...\x1b[?2004l"), Some(false));
    }

    #[test]
    fn herdr_first_paint() {
        // The start of a real first paint from herdr-core 0.1.23 with bash, which turns bracketed paste on.
        let paint = b"\x18\x1b[!p\x1b[?2026l\x1b[?9l\x1b[?1000l\x1b[?2004l\x1b[?1l\x1b[=0;1u\x1b[?1049l\x1b[H\x1b[2J\
                      \x1b[?2004h\x1b[3g\x1b[9G\x1bH\x1b[H\r\n\x1b[0m\x1b[1m$\x1b[0m \x1b]2;title\x1b\\\x1b[?9001l";
        assert_eq!(mode(paint), Some(true));
    }

    #[test]
    fn combined_modes() {
        assert_eq!(mode(b"\x1b[?1049;2004h"), Some(true));
        assert_eq!(mode(b"\x1b[?2004;1l"), Some(false));
    }

    #[test]
    fn split_across_frames() {
        let mut m = PasteMode::new();
        for piece in [&b"\x1b"[..], b"[?20", b"04", b"h"] {
            m.feed(piece);
        }
        assert!(m.on());
    }

    #[test]
    fn look_alikes_do_not_count() {
        assert_eq!(mode(b"\x1b[2004h"), None, "not private (ANSI mode 2004)");
        assert_eq!(mode(b"\x1b[?12004h"), None);
        assert_eq!(mode(b"\x1b[?2004$p"), None, "a mode request, not a set");
        assert_eq!(mode(b"\x1b[?2004\x18h"), None, "cancelled");
        assert_eq!(mode(b"\x1b[>2004h"), None);
        assert_eq!(mode(b"?2004h"), None, "no escape");
        assert_eq!(
            mode(b"\x1b]0;\x1b[?2004h"),
            Some(true),
            "ESC inside an OSC starts a new sequence"
        );
    }
}
