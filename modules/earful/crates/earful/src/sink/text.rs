//! Preparing text for insertion (text-delivery spec): control characters removed, the 64 KiB limit, and line
//! breaks joined into one line for every terminal.

/// The largest text a sink inserts, in bytes of UTF-8; larger text falls back to the clipboard (`too_large`).
pub const MAX_INSERT_BYTES: usize = 64 * 1024;

/// Bracketed paste's start and end markers (`CSI 200 ~`, `CSI 201 ~`).
pub const PASTE_START: &str = "\x1b[200~";
/// See [`PASTE_START`].
pub const PASTE_END: &str = "\x1b[201~";

/// `text` without control characters other than newline and tab, so it can carry no escape sequence and cannot
/// end a bracketed paste early. A carriage return (alone or before a newline), NEL, VT, FF and U+2028 and U+2029
/// become a newline; every other control character (C0, DEL and C1) and the bidirectional controls
/// (U+202A-U+202E, U+2066-U+2069) are dropped.
pub fn sanitize(text: &str) -> String {
    clean(text, false)
}

/// [`sanitize`], keeping the bidirectional controls when `keep_bidi`.
fn clean(text: &str, keep_bidi: bool) -> String {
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
            // Unicode's other line breaks: NEL, VT, FF and the line and paragraph separators. A space where
            // they were, not words glued together.
            '\u{85}' | '\u{0b}' | '\u{0c}' | '\u{2028}' | '\u{2029}' => out.push('\n'),
            // Bidirectional marks, embeddings, overrides and isolates (Unicode's Bidi_Control) can make text read
            // differently from what it is.
            '\u{061c}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}'
                if !keep_bidi => {}
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

/// `text` as a one-line label that is safe to print: a name that comes from a device or a client. Control
/// characters (newline and tab too) and bidirectional controls are dropped, and it is cut to `max` characters.
pub fn label(text: &str, max: usize) -> String {
    text.chars()
        .filter(|&c| {
            !(c.is_control()
                || matches!(
                    c,
                    '\u{2028}' | '\u{2029}' | '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
                ))
        })
        .take(max)
        .collect()
}

/// Whether sanitised `text` is over the insert limit.
pub fn too_large(text: &str) -> bool {
    text.len() > MAX_INSERT_BYTES
}

/// Sanitised `text` as one line, for every terminal delivery, since a line break can act as Enter even inside a
/// bracketed paste (always-join-lines design 1). Each run of line breaks, with the spaces and tabs next to it,
/// becomes one space; a run at the start or end is removed; every other tab becomes a space (a typed tab would
/// complete in a shell). Returns the line and whether two lines were joined (note `joined_lines`).
pub fn join_lines(text: &str) -> (String, bool) {
    let blank = |c: char| c == ' ' || c == '\t';
    let parts: Vec<&str> = text.split('\n').collect();
    let last = parts.len() - 1;
    let lines: Vec<&str> = parts
        .iter()
        .enumerate()
        .map(|(i, part)| {
            // Only the blanks next to a line break belong to it.
            let part = if i > 0 {
                part.trim_start_matches(blank)
            } else {
                part
            };
            if i < last {
                part.trim_end_matches(blank)
            } else {
                part
            }
        })
        .filter(|line| !line.is_empty())
        .collect();
    (lines.join(" ").replace('\t', " "), lines.len() > 1)
}

/// `text` as one line, without control characters: what a dictation keeps and every client gets
/// (always-join-lines design 2). Line breaks are those of [`sanitize`], and control characters go before lines
/// are joined, so a line that held only one is blank. Bidirectional controls stay for the sinks to remove.
/// Returns the line and whether lines were joined.
pub fn one_line(text: &str) -> (String, bool) {
    join_lines(&clean(text, true))
}

/// `text` as the clipboard gets it: sanitised and one line, since a person may paste it into a terminal without
/// bracketed paste, where a line break would submit (always-join-lines design 2).
pub fn for_clipboard(text: &str) -> String {
    join_lines(&sanitize(text)).0
}

/// Sanitised `text` as one bracketed paste.
pub fn bracket(text: &str) -> String {
    format!("{PASTE_START}{text}{PASTE_END}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_are_one_line_without_controls_and_capped() {
        assert_eq!(
            label("USB\x1b[2J Mic\n\u{202e}kcab\u{7}\tX", 64),
            "USB[2J MickcabX"
        );
        assert_eq!(label("ééé", 2), "éé");
        assert_eq!(label("Plain name", 64), "Plain name");
    }

    #[test]
    fn sanitize_keeps_newline_and_tab() {
        assert_eq!(sanitize("a\tb\nc"), "a\tb\nc");
    }

    #[test]
    fn sanitize_removes_escape_and_other_controls() {
        // ESC (a replacement rule's escape sequence), BEL, NUL, BS, DEL, the C1 CSI and NEL.
        assert_eq!(
            sanitize("x\x1b[31my\x07\0\x08\x7f\u{9b}2004lz"),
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
    fn sanitize_treats_unicode_separators_as_line_breaks() {
        assert_eq!(sanitize("a\u{2028}b\u{2029}c"), "a\nb\nc");
        assert_eq!(join_lines(&sanitize("a\u{2028}b")), ("a b".into(), true));
    }

    #[test]
    fn sanitize_drops_bidirectional_controls() {
        // All twelve of Unicode's Bidi_Control characters.
        let trojan = "x\u{061c}\u{200e}\u{200f}\u{202a}\u{202b}\u{202c}\u{202d}\u{202e}\u{2066}\u{2067}\u{2068}\u{2069}y";
        assert_eq!(sanitize(trojan), "xy");
        assert_eq!(label(trojan, 64), "xy");
        assert_eq!(
            sanitize("\u{200d}\u{2070}\u{061b}"),
            "\u{200d}\u{2070}\u{061b}",
            "neighbours stay"
        );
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
        assert_eq!(join_lines("one\ntwo"), ("one two".into(), true));
        assert_eq!(join_lines("one\ttwo"), ("one two".into(), false));
        assert_eq!(join_lines("one line"), ("one line".into(), false));
        assert_eq!(
            join_lines(" four"),
            (" four".into(), false),
            "spaces without a break stay"
        );
    }

    #[test]
    fn join_lines_collapses_runs_of_breaks_and_blank_lines() {
        assert_eq!(
            join_lines(&sanitize("one\r\ntwo\n\n\nthree\r\rfour")),
            ("one two three four".into(), true)
        );
        assert_eq!(
            join_lines("a \n \t\n b"),
            ("a b".into(), true),
            "the spaces and tabs around a break are part of it"
        );
    }

    #[test]
    fn join_lines_drops_breaks_at_the_ends_without_a_note() {
        assert_eq!(join_lines("done\n"), ("done".into(), false));
        assert_eq!(join_lines(&sanitize("done\r\n")), ("done".into(), false));
        assert_eq!(join_lines("\n\n start \n"), ("start".into(), false));
        assert_eq!(join_lines("\n"), (String::new(), false));
        assert_eq!(join_lines("one\ntwo\n"), ("one two".into(), true));
    }

    #[test]
    fn joined_text_holds_nothing_that_acts_as_enter() {
        let (line, _) = join_lines(&sanitize("a\r\nb\rc\u{2028}d\u{2029}e\u{85}f\x0bg\x0ch\n"));
        assert_eq!(
            line, "a b c d e f g h",
            "NEL, VT and FF are line breaks too"
        );
        assert!(!line.contains(['\r', '\n']), "{line:?}");
    }

    #[test]
    fn one_line_joins_and_drops_control_characters() {
        assert_eq!(
            one_line("a\r\nb\rc\u{2028}d\u{2029}\n\x1b[31me\u{85}f\x0bg\x0ch\n"),
            ("a b c d [31me f g h".into(), true)
        );
        assert_eq!(one_line("one line\r\n"), ("one line".into(), false));
        assert_eq!(
            one_line("x\u{202e}y"),
            ("x\u{202e}y".into(), false),
            "bidirectional controls stay for the sinks"
        );
    }

    #[test]
    fn a_line_of_only_control_characters_is_blank() {
        assert_eq!(one_line("a\n\x07\nb"), ("a b".into(), true));
        assert_eq!(join_lines(&sanitize("a\n\x07\nb")), ("a b".into(), true));
        assert_eq!(for_clipboard("a\n\x07\x1b\nb"), "a b");
    }

    #[test]
    fn sanitize_turns_nel_vt_and_ff_into_line_breaks() {
        assert_eq!(sanitize("e\u{85}f\x0bg\x0ch"), "e\nf\ng\nh");
        assert_eq!(for_clipboard("e\u{85}f"), "e f");
    }

    #[test]
    fn clipboard_text_is_sanitised_and_one_line() {
        assert_eq!(for_clipboard("two\r\n\nlines\x07\n"), "two lines");
        assert_eq!(for_clipboard("a\tb"), "a b");
    }

    #[test]
    fn bracket_wraps_the_whole_text_once() {
        assert_eq!(bracket("a\nb"), "\x1b[200~a\nb\x1b[201~");
    }
}
