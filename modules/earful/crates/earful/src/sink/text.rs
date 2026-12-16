//! Preparing text for insertion (text-delivery spec): control characters removed, the 64 KiB limit, and line
//! breaks joined for targets without bracketed paste.

/// The largest text a sink inserts, in bytes of UTF-8; larger text falls back to the clipboard (`too_large`).
pub const MAX_INSERT_BYTES: usize = 64 * 1024;

/// Bracketed paste's start and end markers (`CSI 200 ~`, `CSI 201 ~`).
pub const PASTE_START: &str = "\x1b[200~";
/// See [`PASTE_START`].
pub const PASTE_END: &str = "\x1b[201~";

/// `text` without control characters other than newline and tab, so it can carry no escape sequence and cannot
/// end a bracketed paste early. A carriage return (alone or before a newline) becomes a newline; every other
/// control character (C0, DEL and C1) is dropped.
pub fn sanitize(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' => {
                if chars.peek() != Some(&'\n') {
                    out.push('\n');
                }
            }
            '\n' | '\t' => out.push(c),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

/// Whether sanitised `text` is over the insert limit.
pub fn too_large(text: &str) -> bool {
    text.len() > MAX_INSERT_BYTES
}

/// Sanitised `text` as one typed line, for a target without bracketed paste, where a typed line break would act
/// as Enter: each line break becomes a space, and so does each tab (a typed tab would complete in a shell).
/// Returns the line and whether any line break was joined (note `joined_lines`).
pub fn join_lines(text: &str) -> (String, bool) {
    let joined = text.contains('\n');
    (text.replace(['\n', '\t'], " "), joined)
}

/// Sanitised `text` as one bracketed paste.
pub fn bracket(text: &str) -> String {
    format!("{PASTE_START}{text}{PASTE_END}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_keeps_newline_and_tab() {
        assert_eq!(sanitize("a\tb\nc"), "a\tb\nc");
    }

    #[test]
    fn sanitize_removes_escape_and_other_controls() {
        // ESC (a replacement rule's escape sequence), BEL, NUL, BS, DEL, the C1 CSI and NEL.
        assert_eq!(
            sanitize("x\x1b[31my\x07\0\x08\x7f\u{9b}2004l\u{85}z"),
            "x[31my2004lz"
        );
    }

    #[test]
    fn sanitize_cannot_end_a_paste_early() {
        let s = sanitize("before\x1b[201~after");
        assert!(!s.contains('\x1b'));
        assert_eq!(bracket(&s), "\x1b[200~before[201~after\x1b[201~");
    }

    #[test]
    fn sanitize_turns_carriage_returns_into_newlines() {
        assert_eq!(sanitize("a\r\nb\rc\r"), "a\nb\nc\n");
        assert!(!sanitize("\r\r\n\r").contains('\r'));
    }

    #[test]
    fn sanitize_keeps_unicode() {
        assert_eq!(sanitize("Grüße, 東京 ✓"), "Grüße, 東京 ✓");
    }

    #[test]
    fn size_limit_is_64_kib_of_utf8() {
        assert!(!too_large(&"a".repeat(MAX_INSERT_BYTES)));
        assert!(too_large(&"a".repeat(MAX_INSERT_BYTES + 1)));
        // 2-byte characters: 32 Ki of them are exactly at the limit.
        assert!(!too_large(&"ü".repeat(MAX_INSERT_BYTES / 2)));
        assert!(too_large(&"ü".repeat(MAX_INSERT_BYTES / 2 + 1)));
    }

    #[test]
    fn join_lines_replaces_each_break_with_a_space() {
        assert_eq!(
            join_lines("one\ntwo\n\nthree"),
            ("one two  three".into(), true)
        );
        assert_eq!(join_lines("one\ttwo"), ("one two".into(), false));
        assert_eq!(join_lines("one line"), ("one line".into(), false));
    }

    #[test]
    fn bracket_wraps_the_whole_text_once() {
        assert_eq!(bracket("a\nb"), "\x1b[200~a\nb\x1b[201~");
    }
}
