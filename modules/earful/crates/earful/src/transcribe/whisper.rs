//! What the service knows of Whisper without running it: the language codes its models know and how many threads
//! the engine worker runs inference on. Whisper itself runs only in the worker, `earful-transcribe`
//! (isolate-speech-engine design 1).

/// The language codes of Whisper's models, in the engine's order (transcribe.cpp's Whisper table, the same as
/// whisper.cpp's). The service links no engine, so Earful keeps its own list, and only codes
/// are known: a full name such as `english` is not (switch-to-transcribe-cpp design 8).
const WHISPER_LANGUAGES: &[&str] = &[
    "en", "zh", "de", "es", "ru", "ko", "fr", "ja", "pt", "tr", "pl", "ca", "nl", "ar", "sv", "it",
    "id", "hi", "fi", "vi", "he", "uk", "el", "ms", "cs", "ro", "da", "hu", "ta", "no", "th", "ur",
    "hr", "bg", "lt", "la", "mi", "ml", "cy", "sk", "te", "fa", "lv", "bn", "sr", "az", "sl", "kn",
    "et", "mk", "br", "eu", "is", "hy", "ne", "mn", "bs", "kk", "sq", "sw", "gl", "mr", "pa", "si",
    "km", "sn", "yo", "so", "af", "oc", "ka", "be", "tg", "sd", "gu", "am", "yi", "lo", "uz", "fo",
    "ht", "ps", "tk", "nn", "mt", "sa", "lb", "my", "bo", "tl", "mg", "as", "tt", "haw", "ln",
    "ha", "ba", "jw", "su", "yue",
];

/// Whether Whisper knows `code` as a language (for config validation).
pub fn known_language(code: &str) -> bool {
    WHISPER_LANGUAGES.contains(&code)
}

/// Threads for inference: half the CPUs this process may use ([`threads_for`]). `available_parallelism` counts
/// those the affinity mask and the cgroup quota allow.
pub(crate) fn threads() -> i32 {
    threads_from(std::thread::available_parallelism().ok().map(|n| n.get()))
}

/// [`threads_for`] the CPU count, or for 4 CPUs when it cannot be read: the same rule, so 2 threads.
fn threads_from(cpus: Option<usize>) -> i32 {
    threads_for(cpus.unwrap_or(4))
}

/// Half of `cpus`, at least 1 and at most 8 (more rarely helps ggml). ggml's threads wait for each other at every
/// step, so with one on every CPU a single busy thread elsewhere stalls them all, and a transcription takes 3 to
/// 20 times as long (#102). Half leaves that room, and with SMT it is about the physical cores, which do the work.
fn threads_for(cpus: usize) -> i32 {
    (cpus / 2).clamp(1, 8) as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inference_leaves_half_the_cpus_free_with_at_least_one_and_at_most_eight() {
        // ggml's threads wait for each other at every step, so one busy CPU stalls them all when they take every
        // CPU (#102); half leaves room for the rest of the machine and is about the physical cores with SMT.
        let rule: Vec<i32> = [1, 2, 3, 4, 6, 8, 12, 16, 32, 64]
            .into_iter()
            .map(threads_for)
            .collect();
        assert_eq!(rule, [1, 1, 1, 2, 3, 4, 6, 8, 8, 8]);
    }

    #[test]
    fn an_unknown_cpu_count_counts_as_four_cpus_so_two_threads() {
        // The same rule as a known count: a machine that cannot say how many CPUs it has keeps half of 4 free.
        assert_eq!(threads_from(None), threads_for(4));
        assert_eq!(threads_from(None), 2);
        assert_eq!(threads_from(Some(16)), 8);
    }

    #[test]
    fn languages() {
        assert!(known_language("en"));
        assert!(known_language("de"));
        assert!(known_language("yue"));
        assert!(!known_language("xx"));
        assert!(!known_language("e\0n"));
    }

    #[test]
    fn only_language_codes_are_known() {
        // switch-to-transcribe-cpp design 8: codes only, as the config accepts them; a full name is refused.
        for name in ["english", "English", "german", "auto", ""] {
            assert!(!known_language(name), "{name}");
        }
        for code in crate::config::LANGUAGES.iter().filter(|c| **c != "auto") {
            assert!(known_language(code), "{code}");
        }
    }
}
