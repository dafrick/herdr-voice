//! Replacement rules (speech-transcription spec, "Replacement rules"): person-defined whole-word replacements,
//! applied once, left to right, case-insensitively, without cascading. The raw transcript is kept beside the result.

use earful_proto::types::Rule;

/// A transcript after the replacement rules, with the text as recognised.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Replaced {
    /// The text with the rules applied; this is what is delivered.
    pub text: String,
    /// The text as recognised, before any rule; kept for copying.
    pub raw: String,
}

/// Applies `rules` to `raw` in a single pass.
///
/// At each word start the longest matching `from` wins (the first rule among equally long ones). A match must
/// start and end on a word boundary: the characters around it are not letters or digits. Letters match ignoring
/// case and any whitespace matches any whitespace. Replaced text is never searched again, so rules do not cascade.
/// Rules with an empty or blank `from` are ignored.
pub fn apply_rules(rules: &[Rule], raw: &str) -> Replaced {
    let patterns: Vec<(Vec<char>, &str)> = {
        let mut p: Vec<(Vec<char>, &str)> = rules
            .iter()
            .filter(|r| !r.from.trim().is_empty())
            .map(|r| (r.from.trim().chars().collect(), r.to.as_str()))
            .collect();
        // Longest first; the sort is stable, so the earlier rule wins among equal lengths.
        p.sort_by_key(|(from, _)| std::cmp::Reverse(from.len()));
        p
    };
    let chars: Vec<char> = raw.chars().collect();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0;
    while i < chars.len() {
        let at_word_start = i == 0 || !is_word_at(&chars, i - 1);
        if let Some((len, to)) = patterns
            .iter()
            // A rule that starts with punctuation needs no word boundary before it, as one that ends with
            // punctuation needs none after it.
            .filter(|(from, _)| at_word_start || !is_word_char(from[0]))
            .find_map(|(from, to)| matches_at(&chars, i, from).map(|len| (len, *to)))
        {
            out.push_str(to);
            i += len;
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    Replaced {
        text: out,
        raw: raw.to_owned(),
    }
}

/// The length of the match of `from` at `start`, if it matches there on word boundaries.
fn matches_at(chars: &[char], start: usize, from: &[char]) -> Option<usize> {
    let end = start + from.len();
    if end > chars.len() {
        return None;
    }
    let same = chars[start..end]
        .iter()
        .zip(from)
        .all(|(&c, &f)| same_char(c, f));
    let at_word_end =
        end == chars.len() || !is_word_at(chars, end) || !is_word_char(chars[end - 1]);
    (same && at_word_end).then_some(from.len())
}

fn same_char(c: char, f: char) -> bool {
    c == f
        || (c.is_whitespace() && f.is_whitespace())
        || (is_apostrophe(c) && is_apostrophe(f))
        || c.to_lowercase().eq(f.to_lowercase())
}

/// Letters, digits and `_`.
fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// Whether `chars[i]` is part of a word: a word character, or an apostrophe between two of them, so `code's` is
/// one word whichever apostrophe Whisper wrote, while a quote mark around a word is not part of it.
fn is_word_at(chars: &[char], i: usize) -> bool {
    let c = chars[i];
    is_word_char(c)
        || (is_apostrophe(c)
            && i > 0
            && is_word_char(chars[i - 1])
            && chars.get(i + 1).is_some_and(|&n| is_word_char(n)))
}

/// The ASCII apostrophe and the typographic ones Whisper also writes (’ U+2019, ʼ U+02BC).
fn is_apostrophe(c: char) -> bool {
    matches!(c, '\'' | '\u{2019}' | '\u{02BC}')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(from: &str, to: &str) -> Rule {
        Rule {
            from: from.into(),
            to: to.into(),
        }
    }

    fn text(rules: &[Rule], raw: &str) -> String {
        apply_rules(rules, raw).text
    }

    #[test]
    fn spec_scenario_does_not_cascade() {
        // speech-transcription spec, "Rule applied once".
        let rules = [
            rule("cloud code", "Claude Code"),
            rule("Claude", "Claude Opus"),
        ];
        let r = apply_rules(&rules, "ask cloud code");
        assert_eq!(r.text, "ask Claude Code");
        assert_eq!(r.raw, "ask cloud code");
    }

    #[test]
    fn cascade_in_either_rule_order() {
        let rules = [
            rule("Claude", "Claude Opus"),
            rule("cloud code", "Claude Code"),
        ];
        assert_eq!(
            text(&rules, "ask cloud code and Claude"),
            "ask Claude Code and Claude Opus"
        );
        // A rule whose output is another rule's input is still applied once.
        let rules = [rule("a", "b"), rule("b", "c")];
        assert_eq!(text(&rules, "a b"), "b c");
    }

    #[test]
    fn whole_words_only() {
        let rules = [rule("cat", "dog")];
        assert_eq!(text(&rules, "cat concat cats cat."), "dog concat cats dog.");
        assert_eq!(text(&rules, "(cat)"), "(dog)");
        assert_eq!(text(&rules, "cat's"), "cat's");
    }

    #[test]
    fn apostrophes_are_the_same_everywhere() {
        let rules = [rule("cloud code", "Claude Code")];
        // A possessive is another word for either apostrophe.
        assert_eq!(
            text(&rules, "cloud code's cloud code\u{2019}s"),
            "cloud code's cloud code\u{2019}s"
        );
        assert_eq!(
            text(&rules, "'cloud code' \u{2018}cloud code\u{2019}"),
            "'Claude Code' \u{2018}Claude Code\u{2019}"
        );
        // A rule written with one apostrophe matches the other.
        let rules = [rule("don't", "do not")];
        assert_eq!(
            text(&rules, "don't don\u{2019}t donʼt"),
            "do not do not do not"
        );
    }

    #[test]
    fn rules_starting_with_punctuation() {
        let rules = [rule(".net", ".NET")];
        assert_eq!(text(&rules, "asp.net and .net"), "asp.NET and .NET");
    }

    #[test]
    fn case_insensitive_and_whitespace() {
        let rules = [rule("Cloud Code", "Claude Code")];
        assert_eq!(
            text(&rules, "CLOUD CODE, cloud\tcode"),
            "Claude Code, Claude Code"
        );
        let rules = [rule("straße", "street")];
        assert_eq!(text(&rules, "STRASSE Straße"), "STRASSE street");
    }

    #[test]
    fn longest_match_wins() {
        let rules = [rule("new", "New"), rule("new york", "New York")];
        assert_eq!(text(&rules, "new york is new"), "New York is New");
    }

    #[test]
    fn rules_ending_in_punctuation() {
        let rules = [rule("dot com.", ".com")];
        assert_eq!(text(&rules, "example dot com.x"), "example .comx");
    }

    #[test]
    fn empty_rules_and_text() {
        assert_eq!(text(&[], "keep this"), "keep this");
        assert_eq!(text(&[rule(" ", "x"), rule("", "y")], "a b"), "a b");
        assert_eq!(text(&[rule("a", "b")], ""), "");
        assert_eq!(text(&[rule("a", "")], "a b"), " b");
    }
}
