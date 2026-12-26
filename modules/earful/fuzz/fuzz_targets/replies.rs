//! The service's reader of the engine worker's replies (`earful_engine_ipc::Checker`, isolate-speech-engine design
//! 5) on arbitrary bytes, after a fixed set of messages the service sent: it never panics, and what it accepts
//! stays within the limits a compromised worker must not pass.
#![no_main]

use earful_engine_ipc::audio::SAMPLE_RATE;
use earful_engine_ipc::check::{CHARS_PER_JOB, CHARS_PER_SECOND};
use earful_engine_ipc::message::{FileKey, Role};
use earful_engine_ipc::{Checker, FromWorker};

/// What the service sent before the replies: a Whisper load, then job 1 with two seconds of audio cut after the
/// first second, then finished.
fn sent() -> Checker {
    let mut c = Checker::new("0.1.1");
    let key = FileKey {
        dev: 1,
        ino: 2,
        size: 3,
        ctime: 4,
        ctime_nsec: 5,
        mtime: 6,
        mtime_nsec: 7,
    };
    c.sent_load(Role::Whisper, key);
    c.sent_begin(1).unwrap();
    c.sent_audio(1, 0, SAMPLE_RATE as usize).unwrap();
    c.sent_cut(1, 0).unwrap();
    c.sent_audio(1, 1, SAMPLE_RATE as usize).unwrap();
    c.sent_finish(1).unwrap();
    c
}

libfuzzer_sys::fuzz_target!(|bytes: &[u8]| {
    let mut checker = sent();
    let mut input = bytes;
    let mut chars = 0u64;
    while let Ok(reply) = checker.read(&mut input) {
        if let FromWorker::Segment(segment) = reply {
            for p in &segment.pieces {
                assert!(p.start <= p.end && p.end <= 2 * SAMPLE_RATE);
                assert!(!p.text.chars().any(char::is_control));
                chars += p.text.chars().count() as u64;
            }
        }
    }
    assert!(chars <= CHARS_PER_JOB + 2 * CHARS_PER_SECOND);
});
