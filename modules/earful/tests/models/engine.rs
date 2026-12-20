//! The engine with real models: the `tiny` model and the Silero VAD model on the LibriVox fixture and synthetic
//! noise (design 18, tasks 4.2 and 4.3).

use std::path::PathBuf;
use std::time::{Duration, Instant};

use earful::transcribe::{
    Language, TranscribeError, Transcriber, Transcript, Vad, WhisperTranscriber, silence, vad,
};

use crate::common::{fixture, hiss, models, request, words};

/// A word the fixture's transcript must contain: it is LibriVox's preamble, "This is a LibriVox recording. All
/// LibriVox recordings are in the public domain" (tiny hears "Librevox" or "lip-a-box", but always "recording").
pub const FIXTURE_WORD: &str = "recording";

/// A transcriber that uses the VAD model, and the tiny model; `None` when model tests are off.
pub fn transcriber() -> Option<(WhisperTranscriber, PathBuf)> {
    let (tiny, vad) = models()?;
    Some((WhisperTranscriber::with_vad_model(vad).unwrap(), tiny))
}

#[test]
fn speech_is_transcribed_and_the_model_stays_warm() {
    let Some((w, model)) = transcriber() else {
        return;
    };
    w.preload(&earful::transcribe::CheckedFile::unchecked(&model));
    let first = words(
        &w.transcribe(request(&model, fixture("speech.wav")))
            .unwrap(),
    );
    eprintln!("transcript: {first}");
    assert!(first.contains(FIXTURE_WORD), "{first}");
    let mut again = request(&model, fixture("speech.wav"));
    again.language = Language::Auto;
    again.vocabulary = vec!["LibriVox".into(), "with\0nul".into()];
    let second = words(&w.transcribe(again.clone()).unwrap());
    assert!(second.contains(FIXTURE_WORD), "{second}");
    // The same language and vocabulary again reuse the decoding settings (whisper-rs leaks a copy per build).
    let third = words(&w.transcribe(again).unwrap());
    assert_eq!(third, second);
    assert_eq!(w.param_builds(), 2);
    // Preload and three requests: one load, the model stayed warm.
    assert_eq!(w.loads(), 1);
}

#[test]
fn silence_and_steady_noise_stop_at_the_energy_gate() {
    let Some((w, model)) = transcriber() else {
        return;
    };
    let hum: Vec<f32> = (0..16_000 * 3)
        .map(|i| 0.1 * (i as f32 * std::f32::consts::TAU * 50.0 / 16_000.0).sin())
        .collect();
    for (name, audio) in [
        ("silence", vec![0.0; 16_000 * 3]),
        ("hiss", hiss(0.01, 16_000 * 3)),
        ("hum", hum),
    ] {
        assert!(
            !silence::has_sound(&audio),
            "{name} stops at the energy gate"
        );
        assert_eq!(
            w.transcribe(request(&model, audio)).unwrap(),
            Transcript::NoSpeech,
            "{name}"
        );
    }
    assert_eq!(w.loads(), 0, "the gate never needed Whisper");
    assert_eq!(w.vad_loads(), 0, "nor the VAD");
}

/// Hiss switched on and off every 300 ms: not steady, so it passes the energy gate. Without the VAD, tiny turns
/// it into "Thank you." (design 18).
pub fn noise_bursts(n: usize) -> Vec<f32> {
    let mut audio = hiss(0.05, n);
    audio
        .iter_mut()
        .enumerate()
        .filter(|(i, _)| (i / 4800) % 2 == 0)
        .for_each(|(_, x)| *x *= 0.02);
    audio
}

/// Key presses over a quiet room: each a sharp click and a rattle of the key's spring (a few ms of decaying
/// 2–4 kHz ringing), 8 to 14 a second, as fast typing. Loud and dense enough to pass the energy gate.
pub fn typing(n: usize) -> Vec<f32> {
    let mut audio = hiss(0.001, n);
    let mut seed = 11u32;
    let mut at = 800;
    while at + 1600 < n {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let freq = 2000.0 + (seed >> 22) as f32 * 2.0;
        for (i, x) in audio[at..at + 1600].iter_mut().enumerate() {
            let t = i as f32 / 16_000.0;
            *x += 0.4 * (-t / 0.012).exp() * (std::f32::consts::TAU * freq * t).sin();
        }
        at += 1150 + (seed >> 24) as usize * 3; // 72 to about 120 ms apart
    }
    audio
}

/// Three knocks on a door: low thuds that ring for a few hundred ms.
pub fn knocks(n: usize) -> Vec<f32> {
    let mut audio = hiss(0.001, n);
    for k in 0..3 {
        let at = 8000 + k * 4800;
        for (i, x) in audio[at..(at + 8000).min(n)].iter_mut().enumerate() {
            let t = i as f32 / 16_000.0;
            *x += 0.8 * (-t / 0.06).exp() * (std::f32::consts::TAU * 180.0 * t).sin();
        }
    }
    audio
}

#[test]
fn noise_that_passes_the_gate_is_no_speech() {
    let Some((w, model)) = transcriber() else {
        return;
    };
    for (name, audio) in [
        ("noise bursts", noise_bursts(16_000 * 4)),
        ("typing", typing(16_000 * 5)),
        ("knocks", knocks(16_000 * 3)),
    ] {
        assert!(silence::has_sound(&audio), "{name} passes the energy gate");
        assert_eq!(
            w.transcribe(request(&model, audio)).unwrap(),
            Transcript::NoSpeech,
            "{name}"
        );
    }
    // The VAD decided; Whisper was never needed.
    assert_eq!(w.vad_loads(), 1);
    assert_eq!(w.loads(), 0);
}

/// `speech` with white noise added at `snr_db` (RMS of the speech over RMS of the noise).
fn in_noise(speech: &[f32], snr_db: f32) -> Vec<f32> {
    let rms = (speech.iter().map(|s| s * s).sum::<f32>() / speech.len() as f32).sqrt();
    let noise_rms = rms / 10f32.powf(snr_db / 20.0);
    // White noise of peak a has RMS a / sqrt(3).
    let noise = hiss(noise_rms * 3f32.sqrt(), speech.len());
    speech.iter().zip(noise).map(|(s, n)| s + n).collect()
}

/// What speech in noise must at least give: text, not `no_speech`, that starts like the fixture. tiny's words in
/// noise are not this test's concern (it hears "the book of the core" at 5 dB): word error rates per model are
/// task 9.0a.
const NOISY_WORDS: &str = "this is";

#[test]
fn speech_in_noise_is_transcribed() {
    let Some((w, model)) = transcriber() else {
        return;
    };
    let speech = fixture("speech.wav");
    // Quiet room hiss around the speech.
    let mut audio = hiss(0.01, 16_000);
    let n = speech.len();
    audio.extend(speech.iter().zip(hiss(0.01, n)).map(|(s, x)| s + x));
    audio.extend(hiss(0.01, 16_000));
    let text = words(&w.transcribe(request(&model, audio)).unwrap());
    eprintln!("in room hiss: {text}");
    assert!(text.contains(NOISY_WORDS), "{text}");
    // A café or a car: steady noise only 5 dB below the speech.
    let mut audio = vec![0.0; 16_000];
    audio.extend(&speech);
    audio.extend(vec![0.0; 16_000]);
    let text = words(
        &w.transcribe(request(&model, in_noise(&audio, 5.0)))
            .unwrap(),
    );
    eprintln!("at 5 dB SNR: {text}");
    assert!(text.contains(NOISY_WORDS), "{text}");
    assert_eq!(w.vad_loads(), 1);
}

#[test]
fn noise_around_speech_is_trimmed_away() {
    let Some((w, model)) = transcriber() else {
        return;
    };
    // Typing before and noise bursts after the speech: only the speech is transcribed.
    let mut audio = typing(16_000 * 3);
    audio.extend(vec![0.0; 8000]);
    audio.extend(fixture("speech.wav"));
    audio.extend(vec![0.0; 8000]);
    audio.extend(noise_bursts(16_000 * 3));
    let text = words(&w.transcribe(request(&model, audio)).unwrap());
    eprintln!("trimmed: {text}");
    assert!(text.contains(FIXTURE_WORD), "{text}");
    assert!(!text.contains("thank"), "{text}");
}

/// Where the VAD's second chunk starts: 937 frames of 512 samples (about 30 s, `vad::CHUNK_FRAMES`).
const CHUNK_BOUNDARY: usize = 937 * 512;

#[test]
fn speech_across_a_vad_chunk_boundary_is_whole() {
    let Some((tiny, vad_model)) = models() else {
        return;
    };
    let speech = fixture("speech.wav");
    let mut detector = vad::Detector::load(&vad_model).unwrap();
    let alone = detector.speech_span(&speech, || false).unwrap().unwrap();
    // The fixture placed so the boundary falls 1 s into its first sentence, in a 40 s recording of quiet hiss.
    let offset = CHUNK_BOUNDARY - (alone.start + vad::PAD_BEFORE) - 16_000;
    let mut audio = hiss(0.001, 16_000 * 40);
    for (x, s) in audio[offset..].iter_mut().zip(&speech) {
        *x += s;
    }
    let span = detector.speech_span(&audio, || false).unwrap().unwrap();
    eprintln!("alone {alone:?}, at {offset}: {span:?}");
    // The same span as on its own, give or take two frames.
    let near = |a: usize, b: usize| a.abs_diff(b) <= 2 * vad::VAD_FRAME;
    assert!(near(span.start, offset + alone.start), "{span:?}");
    assert!(
        span.end >= offset + speech.len() - 2 * vad::VAD_FRAME,
        "{span:?}"
    );
    // The first 192 ms of the fixture's first word, just long enough to count, split three and three frames by
    // the boundary. whisper.cpp restarts the model at each chunk, and a cold model needs two frames to hear
    // speech: without the overlap, the halves are three frames and one, too short, and the word is lost.
    let word_at = alone.start + vad::PAD_BEFORE;
    let word = &speech[word_at..word_at + 6 * vad::VAD_FRAME];
    assert!(
        detector.speech_span(word, || false).unwrap().is_some(),
        "the word alone is speech"
    );
    let mut audio = hiss(0.001, 16_000 * 40);
    let at = CHUNK_BOUNDARY - 3 * vad::VAD_FRAME;
    for (x, s) in audio[at..].iter_mut().zip(word) {
        *x += s;
    }
    let span = detector.speech_span(&audio, || false).unwrap();
    assert!(
        span.as_ref().is_some_and(|s| s.contains(&CHUNK_BOUNDARY)),
        "{span:?}"
    );
    // And Whisper, given the long recording, hears the sentence.
    let w = WhisperTranscriber::with_vad_model(vad_model).unwrap();
    let mut audio = hiss(0.001, 16_000 * 40);
    for (x, s) in audio[offset..].iter_mut().zip(&speech) {
        *x += s;
    }
    let text = words(&w.transcribe(request(&tiny, audio)).unwrap());
    assert!(text.contains(FIXTURE_WORD), "{text}");
}

#[test]
fn cancel_stops_voice_detection() {
    let Some((w, model)) = transcriber() else {
        return;
    };
    let w = std::sync::Arc::new(w);
    // Five minutes of noise bursts: they pass the gate, and the VAD reads them in eleven chunks.
    let r = request(&model, noise_bursts(16_000 * 300));
    let token = r.cancel.clone();
    let started = Instant::now();
    let worker = std::thread::spawn({
        let w = std::sync::Arc::clone(&w);
        move || w.transcribe(r)
    });
    std::thread::sleep(Duration::from_millis(100));
    token.cancel();
    assert_eq!(worker.join().unwrap(), Err(TranscribeError::Cancelled));
    let took = started.elapsed();
    eprintln!("voice detection cancelled after {took:?}");
    assert!(took < Duration::from_secs(2), "cancel took {took:?}");
    assert_eq!(w.vad_loads(), 1);
    assert_eq!(w.loads(), 0, "Whisper was never needed");
}

#[test]
fn cancel_stops_inference() {
    let Some((w, model)) = transcriber() else {
        return;
    };
    let w = std::sync::Arc::new(w);
    // Five minutes of speech (the default limit) takes many seconds; cancel once Whisper is running (after the
    // VAD), through whisper's abort callback.
    let speech = fixture("speech.wav");
    let audio: Vec<f32> = speech.iter().cycle().take(16_000 * 300).copied().collect();
    let r = request(&model, audio);
    let token = r.cancel.clone();
    w.preload(&earful::transcribe::CheckedFile::unchecked(&model));
    let worker = std::thread::spawn({
        let w = std::sync::Arc::clone(&w);
        move || w.transcribe(r)
    });
    let waiting = Instant::now();
    while w.inferences() == 0 {
        assert!(
            waiting.elapsed() < Duration::from_secs(120),
            "Whisper never started"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    std::thread::sleep(Duration::from_millis(300));
    let cancelled = Instant::now();
    token.cancel();
    assert_eq!(worker.join().unwrap(), Err(TranscribeError::Cancelled));
    let took = cancelled.elapsed();
    eprintln!("inference stopped {took:?} after the cancel");
    // whisper.cpp 1.8 checks the abort callback after each encoder and decoder step, not inside the encoder's
    // graph: a cancel waits for the step that is running, at most one encoder pass. With tiny that is about
    // 0.1-0.3 s on an idle 8-core machine and seconds on a loaded one, so the time is only logged and bounded
    // loosely; that the callback stopped it is what `aborts` shows. Without it this request would run on for
    // every 30 s window of the five minutes.
    assert_eq!(w.aborts(), 1, "the abort callback stopped the inference");
    assert!(took < Duration::from_secs(60), "cancel took {took:?}");
    // The transcriber still works afterwards, with the model still loaded.
    let text = words(
        &w.transcribe(request(&model, fixture("speech.wav")))
            .unwrap(),
    );
    assert!(text.contains(FIXTURE_WORD), "{text}");
    assert_eq!(w.loads(), 1);
    assert_eq!(w.inferences(), 2);
}

#[test]
fn the_request_names_the_vad_model() {
    let Some((tiny, vad_model)) = models() else {
        return;
    };
    // A transcriber with no VAD model of its own, as the service makes it; the session passes
    // `Models::vad_path()` with each request.
    let w = WhisperTranscriber::new().unwrap();
    let mut r = request(&tiny, noise_bursts(16_000 * 3));
    r.vad = Vad::File(earful::transcribe::CheckedFile::unchecked(vad_model));
    assert_eq!(w.transcribe(r).unwrap(), Transcript::NoSpeech);
    assert_eq!(w.vad_loads(), 1);
}

#[test]
fn missing_and_corrupt_models_fail_to_load() {
    let Some((w, _)) = transcriber() else {
        return;
    };
    let speech = fixture("speech.wav");
    let missing = PathBuf::from("/nonexistent/ggml-none.bin");
    assert!(matches!(
        w.transcribe(request(&missing, speech.clone())),
        Err(TranscribeError::Load { .. })
    ));
    let corrupt = std::env::temp_dir().join(format!("eng-corrupt-{}.bin", std::process::id()));
    std::fs::write(&corrupt, b"not a model").unwrap();
    let result = w.transcribe(request(&corrupt, speech));
    std::fs::remove_file(&corrupt).unwrap();
    assert!(
        matches!(result, Err(TranscribeError::Load { .. })),
        "{result:?}"
    );
}

#[test]
fn every_model_file_is_in_a_format_earful_opens() {
    // switch-to-transcribe-cpp design 5: the format allowlist holds the magic of every model file the catalogue
    // ships. models.json holds one file of each kind: Whisper (multilingual and English-only, two sizes) and
    // Silero; the catalogue's other sizes come from the same Hugging Face repository in the same format.
    let list: serde_json::Value = serde_json::from_str(crate::common::MODELS_JSON).unwrap();
    for entry in list["models"].as_array().unwrap() {
        let name = entry["name"].as_str().unwrap();
        let Some(path) = crate::common::model(name) else {
            return;
        };
        let mut magic = [0u8; 4];
        std::io::Read::read_exact(&mut std::fs::File::open(&path).unwrap(), &mut magic).unwrap();
        assert!(
            earful::transcribe::MODEL_MAGICS.contains(&magic),
            "{name} starts with {magic:02x?}"
        );
        assert!(
            earful::transcribe::CheckedFile::unchecked(&path)
                .open()
                .is_ok(),
            "{name}"
        );
    }
}
