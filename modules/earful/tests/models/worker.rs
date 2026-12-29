//! The engine in the worker against the service. What the worker gives on the recordings, its models kept loaded
//! and its cancel are checked in earful-transcribe's `tests/model.rs`, against the segments it gave when it was
//! compared with the service's in-process engine (isolate-speech-engine tasks 3.1b, 4.4).

#[test]
fn the_worker_and_the_service_skip_silence_with_the_same_thresholds() {
    // Each has its copy until the service drops its engine (task 4.4).
    use earful::transcribe::silence;
    use earful_transcribe::whisper;
    assert_eq!(whisper::NO_SPEECH_THRESHOLD, silence::NO_SPEECH_THRESHOLD);
    assert_eq!(whisper::LOGPROB_THRESHOLD, silence::LOGPROB_THRESHOLD);
}
