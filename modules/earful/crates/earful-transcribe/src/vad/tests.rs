use super::*;

/// Probabilities from a pattern: one character per frame, `0`–`9` meaning 0.0–0.9 and `X` 1.0.
fn probs(pattern: &str) -> Vec<f32> {
    pattern
        .chars()
        .map(|c| match c {
            'X' => 1.0,
            d => d.to_digit(10).unwrap() as f32 / 10.0,
        })
        .collect()
}

fn span(pattern: &str) -> Option<Range<usize>> {
    let p = probs(pattern);
    speech_span(&p, p.len() * VAD_FRAME)
}

#[test]
fn no_frames_or_quiet_frames_are_no_speech() {
    assert_eq!(speech_span(&[], 0), None);
    assert_eq!(span("0000000000"), None);
    // Noise that worries the detector but never reaches the start threshold (hiss, hum, typing).
    assert_eq!(span("0123432101234321034443"), None);
}

#[test]
fn short_blips_are_no_speech() {
    // A knock or a click: confident, but shorter than a syllable.
    assert_eq!(span("00000XXXXX00000"), None);
    assert_eq!(span("00X00X00X00X00XX0XXX0"), None);
}

#[test]
fn a_word_is_speech_with_padding() {
    // Six frames from frame 50: 192 ms, a short "yes".
    let p = probs(&format!("{}XXXXXX{}", "0".repeat(50), "0".repeat(30)));
    let n = p.len() * VAD_FRAME;
    assert_eq!(
        speech_span(&p, n),
        Some(50 * VAD_FRAME - PAD_BEFORE..56 * VAD_FRAME + PAD_AFTER)
    );
}

#[test]
fn speech_continues_through_the_lower_threshold() {
    // One loud frame starts it; frames at 0.4 carry it to six frames long.
    assert_eq!(
        span(&format!("{}44X444{}", "0".repeat(40), "0".repeat(20))),
        Some(40 * VAD_FRAME - PAD_BEFORE..46 * VAD_FRAME + PAD_AFTER)
    );
    // Without a frame at 0.5 the same run is not speech.
    assert_eq!(
        span(&format!("{}444444444{}", "0".repeat(10), "0".repeat(20))),
        None
    );
}

#[test]
fn the_span_covers_every_word_and_the_pauses_between() {
    let pattern = format!(
        "{}XXXXXXXX{}XXXXXXX{}XX{}",
        "0".repeat(40),
        "0".repeat(25),
        "0".repeat(30),
        "0".repeat(40)
    );
    // Words at frames 40..48 and 73..80; the two-frame blip at 110 is not speech and is cut away.
    assert_eq!(
        span(&pattern),
        Some(40 * VAD_FRAME - PAD_BEFORE..80 * VAD_FRAME + PAD_AFTER)
    );
}

#[test]
fn padding_stops_at_the_recording_edges() {
    assert_eq!(span("XXXXXXXX"), Some(0..8 * VAD_FRAME));
    // The last frame may be short: the span never passes the last sample.
    let p = probs("00XXXXXXXX");
    assert_eq!(
        speech_span(&p, 9 * VAD_FRAME + 100),
        Some(0..9 * VAD_FRAME + 100)
    );
}

#[test]
fn chunks_overlap_and_keep_each_frame_once() {
    for n in [
        0,
        1,
        VAD_FRAME,
        VAD_FRAME * 10,
        VAD_FRAME * 10 + 7,
        VAD_FRAME * 11,
        VAD_FRAME * 25 + 300,
        VAD_FRAME * 100,
    ] {
        let plan = chunk_plan(n, 10, 3);
        let mut next = 0; // the next frame to keep
        for (i, (range, skip)) in plan.iter().enumerate() {
            assert_eq!(range.start % VAD_FRAME, 0, "{n}: whole frames");
            assert!(range.len() <= 10 * VAD_FRAME, "{n}: chunk too long");
            assert!(!range.is_empty(), "{n}: empty chunk");
            // The first chunk keeps everything; later ones reread 3 frames, or what there is.
            assert_eq!(*skip, if i == 0 { 0 } else { 3 }, "{n}: skip");
            assert_eq!(
                range.start / VAD_FRAME + skip,
                next,
                "{n}: kept frames follow on"
            );
            next = range.end.div_ceil(VAD_FRAME);
        }
        assert_eq!(next, n.div_ceil(VAD_FRAME), "{n}: every frame kept");
        assert_eq!(plan.last().map_or(0, |(r, _)| r.end), n, "{n}: to the end");
    }
    // Real sizes: a 5-minute recording reads 11 chunks.
    assert_eq!(
        chunk_plan(16_000 * 300, CHUNK_FRAMES, OVERLAP_FRAMES).len(),
        11
    );
}
