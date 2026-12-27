//! The service's reader of the engine worker's replies (`earful_engine_ipc::Checker`, isolate-speech-engine design
//! 5) on arbitrary bytes, after one of a few sets of messages the service sent: it never panics, and what it accepts
//! stays within the limits a compromised worker must not pass.
#![no_main]

use earful_engine_ipc::audio::SAMPLE_RATE;
use earful_engine_ipc::check::{
    CHARS_PER_JOB, CHARS_PER_SECOND, SEGMENTS_PER_JOB, SEGMENTS_PER_SECOND,
};
use earful_engine_ipc::message::{Begin, Cut, FileKey, Mode, Role};
use earful_engine_ipc::{Checker, FromWorker};

fn key(ino: u64) -> FileKey {
    FileKey {
        dev: 1,
        ino,
        size: 3,
        ctime: 4,
        ctime_nsec: 5,
        mtime: 6,
        mtime_nsec: 7,
    }
}

/// What the service sent before the replies, chosen by the input's first byte: always job 1 with two seconds of
/// audio, cut after the first second, then finished; after a Whisper load (0), also cancelled (1), after a voice
/// activity load and a Whisper load (2), or after a Whisper load on GPU 0 (3).
fn sent(choice: u8) -> Checker {
    let choice = choice % 4;
    let mut c = Checker::new("0.1.1", false);
    if choice == 2 {
        c.sent_load(Role::Vad, key(1), None).unwrap();
    }
    c.sent_load(Role::Whisper, key(2), (choice == 3).then_some(0))
        .unwrap();
    c.sent_begin(&Begin {
        job: 1,
        mode: Mode::Whole,
        language: None,
        prompt: None,
        vad: true,
    })
    .unwrap();
    c.sent_audio(1, 0, SAMPLE_RATE as usize).unwrap();
    c.sent_cut(&Cut {
        job: 1,
        seq: 0,
        prompt: None,
    })
    .unwrap();
    c.sent_audio(1, 1, SAMPLE_RATE as usize).unwrap();
    c.sent_finish(1).unwrap();
    if choice == 1 {
        c.sent_cancel(1).unwrap();
    }
    c
}

libfuzzer_sys::fuzz_target!(|bytes: &[u8]| {
    let Some((&choice, mut input)) = bytes.split_first() else {
        return;
    };
    let mut checker = sent(choice);
    let (mut chars, mut segments) = (0u64, 0u64);
    while let Ok(reply) = checker.read(&mut input) {
        if let FromWorker::Segment(segment) = reply {
            // Each closed segment is one second: frame 0 holds 0..1 s, frame 1 holds 1..2 s.
            assert!(segment.seq <= 1);
            let start = u64::from(segment.seq) * SAMPLE_RATE;
            let inside = |s: u64, e: u64| start <= s && s <= e && e <= start + SAMPLE_RATE;
            assert!(inside(segment.span.start, segment.span.end));
            for p in &segment.pieces {
                assert!(inside(p.start, p.end));
                assert!(!p.text.chars().any(char::is_control));
                chars += p.text.chars().count() as u64;
            }
            segments += segment.pieces.len() as u64;
        }
    }
    assert!(chars <= CHARS_PER_JOB + 2 * CHARS_PER_SECOND);
    assert!(segments <= SEGMENTS_PER_JOB + 2 * SEGMENTS_PER_SECOND);
});
