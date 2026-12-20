//! The vocabulary as Whisper's initial prompt (design 5).

/// Most terms used; the config allows no more (speech-transcription spec, "Vocabulary hints").
pub const MAX_TERMS: usize = 100;
/// Most characters per term.
pub const MAX_TERM_CHARS: usize = 80;

/// Builds the initial prompt from the vocabulary: the terms, cleaned, joined by commas, or `None` when there are
/// none. Control characters (NUL included, which cannot pass to C) become spaces; blank terms, repeats and terms
/// holding `<|` or `|>` (switch-to-transcribe-cpp design 9) are dropped; at most [`MAX_TERMS`] terms of
/// [`MAX_TERM_CHARS`] characters are used. The engine keeps the end of a prompt longer than its context.
pub fn initial_prompt(vocabulary: &[String]) -> Option<String> {
    let mut terms: Vec<String> = Vec::new();
    for raw in vocabulary {
        let cleaned: String = raw
            .chars()
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect();
        let term: String = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
        let term: String = term.chars().take(MAX_TERM_CHARS).collect();
        // The engine reads `<|...|>` as one of Whisper's control tokens (a language, the end of the text).
        let control = term.contains("<|") || term.contains("|>");
        if !term.is_empty() && !control && !terms.contains(&term) {
            terms.push(term);
        }
        if terms.len() == MAX_TERMS {
            break;
        }
    }
    (!terms.is_empty()).then(|| format!("{}.", terms.join(", ")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(terms: &[&str]) -> Vec<String> {
        terms.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn joins_terms() {
        assert_eq!(
            initial_prompt(&v(&["PostgreSQL", "herdr", "Claude Code"])).unwrap(),
            "PostgreSQL, herdr, Claude Code."
        );
        assert_eq!(initial_prompt(&[]), None);
        assert_eq!(initial_prompt(&v(&["", "  ", "\0"])), None);
    }

    #[test]
    fn removes_nul_and_control_characters() {
        let p = initial_prompt(&v(&["Post\0gre", "a\nb", " tab\tbed "])).unwrap();
        assert!(!p.contains('\0'));
        assert_eq!(p, "Post gre, a b, tab bed.");
        // The prompt must be a valid C string.
        assert!(std::ffi::CString::new(p).is_ok());
    }

    #[test]
    fn drops_special_token_terms() {
        // switch-to-transcribe-cpp design 9: the engine reads `<|...|>` in a prompt as a control token (a language,
        // the end of the text); such a term is dropped, the rest stay.
        assert_eq!(
            initial_prompt(&v(&["<|endoftext|>", "herdr", "a<|de|>b", "x|>", "<|y"])).unwrap(),
            "herdr."
        );
        assert_eq!(initial_prompt(&v(&["<|en|>"])), None);
        // Angle brackets and bars on their own are ordinary text.
        assert_eq!(
            initial_prompt(&v(&["a<b", "c|d", "e>f"])).unwrap(),
            "a<b, c|d, e>f."
        );
    }

    #[test]
    fn limits_and_repeats() {
        let many: Vec<String> = (0..150).map(|i| format!("t{i}")).collect();
        let p = initial_prompt(&many).unwrap();
        assert_eq!(p.split(", ").count(), MAX_TERMS);
        let long = "x".repeat(200);
        assert_eq!(initial_prompt(&[long]).unwrap().len(), MAX_TERM_CHARS + 1);
        assert_eq!(initial_prompt(&v(&["a", "a", "b"])).unwrap(), "a, b.");
    }
}
