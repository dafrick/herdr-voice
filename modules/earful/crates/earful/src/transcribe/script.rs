//! The service's side of test mode's script (ADR 0021): the script's format and parsing are in `earful-script`,
//! re-exported here; this module turns a parsed [`Script`] into the service's audio source, model catalogue and
//! scripted transcriber.

use std::sync::Mutex;
use std::time::Duration;

pub use earful_script::*;

use super::{Request, TranscribeError, Transcriber, Transcript};
use crate::audio::{
    AudioSource, FileSource, NoDeviceSource, Pace, ScriptedDevice, ScriptedDevices, SilenceSource,
    SlowSource, UnavailableSource,
};

/// The audio source `script` describes, paced in real time like a microphone.
pub fn audio_source(script: &Script) -> Result<Box<dyn AudioSource>, String> {
    let late = Duration::from_millis(script.first_audio_delay_ms);
    let source: Box<dyn AudioSource> = match &script.devices {
        Some(devices) => Box::new(
            ScriptedDevices::new(
                devices
                    .iter()
                    .map(|d| ScriptedDevice {
                        name: d.name.clone(),
                        default: d.default,
                        level: d.level,
                    })
                    .collect(),
            )
            .first_audio_after(late),
        ),
        None => audio_only(&script.audio, late)?,
    };
    Ok(match (script.open_delay_ms, &script.open_until) {
        (0, None) => source,
        (ms, gate) => {
            Box::new(SlowSource::new(source, Duration::from_millis(ms)).gated(gate.clone()))
        }
    })
}

fn audio_only(audio: &ScriptAudio, late: Duration) -> Result<Box<dyn AudioSource>, String> {
    Ok(match audio {
        ScriptAudio::Silence => Box::new(SilenceSource::new().first_audio_after(late)),
        ScriptAudio::Wav {
            path,
            at_end,
            device,
            until,
            holds,
        } => {
            let source = FileSource::from_wav(path)?.holds(
                holds
                    .iter()
                    .map(|h| (Duration::from_millis(h.at_ms), h.until.clone()))
                    .collect(),
            );
            let source = match device {
                Some(name) => source.named(name.clone()),
                None => source,
            };
            Box::new(
                source
                    .at_end(*at_end)
                    .end_until(until.clone())
                    .pace(Pace::RealTime)
                    .first_audio_after(late),
            )
        }
        ScriptAudio::None => Box::new(NoDeviceSource),
        ScriptAudio::Unavailable { device } => Box::new(UnavailableSource::new(device)),
    })
}

/// The model catalogue of `script`, if it has one: its Whisper models, and its voice activity model if one is
/// marked `vad`. Files are named `ggml-<id>.bin`.
pub fn catalogue(script: &Script) -> Result<Option<crate::models::catalogue::Catalogue>, String> {
    use crate::models::catalogue::{Catalogue, Entry};
    let Some(models) = &script.models else {
        return Ok(None);
    };
    let entry = |m: &ScriptModel| Entry {
        id: m.id.clone(),
        file: format!("ggml-{}.bin", m.id),
        url: m.url.clone(),
        sha256: m.sha256.clone(),
        size_bytes: m.size_bytes,
        english_only: m.english_only,
        cpu_only: false,
    };
    let vads: Vec<&ScriptModel> = models.iter().filter(|m| m.vad).collect();
    if vads.len() > 1 {
        return Err("invalid test script: at most one model may be `vad`".into());
    }
    if let Some(m) = models.iter().find(|m| {
        m.sha256.len() != 64
            || !m
                .sha256
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    }) {
        return Err(format!(
            "invalid test script: model {} needs a 64-digit lowercase hex sha256",
            m.id
        ));
    }
    let catalogue = Catalogue::new(models.iter().filter(|m| !m.vad).map(entry).collect());
    Ok(Some(match vads.first() {
        Some(vad) => catalogue.with_vad(entry(vad)),
        None => catalogue,
    }))
}

/// The transcriber `script` describes.
pub fn transcriber(script: &Script) -> ScriptedTranscriber {
    ScriptedTranscriber::new(script.transcripts.clone())
}

/// Returns scripted results instead of running a model. Needs no model file.
#[derive(Debug)]
pub struct ScriptedTranscriber {
    results: Vec<ScriptedResult>,
    next: Mutex<usize>,
}

impl ScriptedTranscriber {
    /// A transcriber that returns `results` in order, then the last one again.
    pub fn new(results: Vec<ScriptedResult>) -> Self {
        Self {
            results,
            next: Mutex::new(0),
        }
    }
}

impl Transcriber for ScriptedTranscriber {
    fn preload(&self, _model: &crate::transcribe::CheckedFile) {}

    fn transcribe(&self, request: Request) -> Result<Transcript, TranscribeError> {
        let result = {
            let mut next = self
                .next
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let r = self.results.get(*next).or(self.results.last()).cloned();
            *next += 1;
            r
        };
        let Some(result) = result else {
            return Ok(Transcript::NoSpeech);
        };
        let mut gate = None;
        let (delay, outcome) = match result {
            ScriptedResult::Text {
                text,
                delay_ms,
                until,
            } => {
                gate = until;
                (delay_ms, Ok(Transcript::Text(text)))
            }
            ScriptedResult::NoSpeech { delay_ms } => (delay_ms, Ok(Transcript::NoSpeech)),
            ScriptedResult::Error { detail, delay_ms } => {
                (delay_ms, Err(TranscribeError::Inference(detail)))
            }
        };
        // Wait out the delay in small steps, so a cancel ends it as it would end real inference.
        let until = std::time::Instant::now() + Duration::from_millis(delay);
        while std::time::Instant::now() < until {
            if request.cancel.is_cancelled() {
                return Err(TranscribeError::Cancelled);
            }
            std::thread::sleep(Duration::from_millis(5).min(until - std::time::Instant::now()));
        }
        if let Some(gate) = gate
            && !wait_for_gate(&gate, || request.cancel.is_cancelled())
        {
            return Err(TranscribeError::Cancelled);
        }
        if request.cancel.is_cancelled() {
            return Err(TranscribeError::Cancelled);
        }
        outcome
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcribe::{CancelToken, Language};
    use std::path::Path;
    use std::time::Instant;

    fn request() -> Request {
        Request {
            model: crate::transcribe::CheckedFile::unchecked(""),
            audio: vec![],
            language: Language::Auto,
            vocabulary: vec![],
            vad: crate::transcribe::Vad::Own,
            cancel: CancelToken::new(),
        }
    }

    #[test]
    fn a_machine_without_a_microphone_lists_no_device() {
        let s = Script::parse(
            r#"{"version": 1, "audio": {"source": "none"}}"#,
            Path::new("/x"),
        )
        .unwrap();
        assert!(matches!(
            audio_source(&s).unwrap().devices().as_deref(),
            Ok([])
        ));
    }

    #[test]
    fn a_wav_microphone_can_have_a_name() {
        let dir = std::env::temp_dir().join(format!("earful-script-named-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let wav = dir.join("tone.wav");
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: 16_000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut w = hound::WavWriter::create(&wav, spec).unwrap();
        for _ in 0..160 {
            w.write_sample(0i16).unwrap();
        }
        w.finalize().unwrap();
        let s = Script::parse(
            r#"{"version": 1, "audio": {"source": "wav", "path": "tone.wav", "at_end": "lost", "device": "USB Mic"}}"#,
            &dir,
        )
        .unwrap();
        let listed = audio_source(&s).unwrap().devices().unwrap();
        assert_eq!(listed[0].name, "USB Mic");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn devices_replace_audio() {
        let s = Script::parse(
            r#"{"version": 1, "open_delay_ms": 1500, "devices": [
                {"name": "Built-in Microphone", "default": true},
                {"name": "USB Headset", "level": 0.6}
            ]}"#,
            Path::new("."),
        )
        .unwrap();
        assert_eq!(s.open_delay_ms, 1500);
        let listed = audio_source(&s).unwrap().devices().unwrap();
        let names: Vec<(&str, bool)> = listed
            .iter()
            .map(|d| (d.name.as_str(), d.default))
            .collect();
        assert_eq!(
            names,
            [("Built-in Microphone", true), ("USB Headset", false)]
        );
        let none = Script::parse(r#"{"version": 1, "devices": []}"#, Path::new(".")).unwrap();
        assert!(matches!(
            audio_source(&none).unwrap().devices().as_deref(),
            Ok([])
        ));
    }

    #[test]
    fn results_in_order_then_last_repeats() {
        let t = ScriptedTranscriber::new(vec![
            ScriptedResult::Text {
                text: "one".into(),
                delay_ms: 0,
                until: None,
            },
            ScriptedResult::Error {
                detail: "boom".into(),
                delay_ms: 0,
            },
        ]);
        assert_eq!(t.transcribe(request()), Ok(Transcript::Text("one".into())));
        assert_eq!(
            t.transcribe(request()),
            Err(TranscribeError::Inference("boom".into()))
        );
        assert_eq!(
            t.transcribe(request()),
            Err(TranscribeError::Inference("boom".into()))
        );
        assert_eq!(
            ScriptedTranscriber::new(vec![]).transcribe(request()),
            Ok(Transcript::NoSpeech)
        );
    }

    #[test]
    fn delay_is_honoured() {
        let t = ScriptedTranscriber::new(vec![ScriptedResult::NoSpeech { delay_ms: 120 }]);
        let started = Instant::now();
        assert_eq!(t.transcribe(request()), Ok(Transcript::NoSpeech));
        assert!(started.elapsed() >= Duration::from_millis(120));
    }

    #[test]
    fn a_gate_holds_the_result_until_its_file_exists() {
        let dir = std::env::temp_dir().join(format!("earful-gate-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let s = Script::parse(
            r#"{"version": 1, "open_until": "opened", "transcripts": [{"result": "text", "text": "held", "until": "release"}]}"#,
            &dir,
        )
        .unwrap();
        assert_eq!(s.open_until.as_deref(), Some(dir.join("opened").as_path()));
        let t = std::sync::Arc::new(transcriber(&s));
        let worker = std::thread::spawn({
            let t = std::sync::Arc::clone(&t);
            move || t.transcribe(request())
        });
        std::thread::sleep(Duration::from_millis(200));
        assert!(!worker.is_finished(), "held while the gate is shut");
        std::fs::write(dir.join("release"), "").unwrap();
        assert_eq!(worker.join().unwrap(), Ok(Transcript::Text("held".into())));
        // A cancel ends a held transcription.
        std::fs::remove_file(dir.join("release")).unwrap();
        let r = request();
        let token = r.cancel.clone();
        let worker = std::thread::spawn(move || t.transcribe(r));
        std::thread::sleep(Duration::from_millis(50));
        token.cancel();
        assert_eq!(worker.join().unwrap(), Err(TranscribeError::Cancelled));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn cancel_ends_the_delay() {
        let t = std::sync::Arc::new(ScriptedTranscriber::new(vec![ScriptedResult::Text {
            text: "late".into(),
            // Far past the hang ceiling: only the cancel can end it.
            delay_ms: 10 * crate::hang::HANG.as_millis() as u64,
            until: None,
        }]));
        let r = request();
        let token = r.cancel.clone();
        let worker = std::thread::spawn({
            let t = std::sync::Arc::clone(&t);
            move || t.transcribe(r)
        });
        std::thread::sleep(Duration::from_millis(50));
        token.cancel();
        let ended = crate::hang::within("the transcription", move || worker.join().unwrap());
        assert_eq!(ended, Err(TranscribeError::Cancelled));
    }

    #[test]
    fn a_catalogue_needs_lowercase_hex_and_at_most_one_vad() {
        let model = |id: &str, sha: &str, vad: bool| serde_json::json!({"id": id, "url": "http://127.0.0.1:1/x", "sha256": sha, "size_bytes": 3, "vad": vad});
        let ok = "a".repeat(64);
        let parse = |models: serde_json::Value| {
            let script = Script::parse(
                &serde_json::json!({"version": 1, "models": models}).to_string(),
                Path::new("/"),
            )
            .unwrap();
            catalogue(&script)
        };
        let cat = parse(serde_json::json!([
            model("base", &ok, false),
            model("silero", &ok, true)
        ]))
        .unwrap()
        .unwrap();
        assert_eq!(cat.ids(), ["base"]);
        assert_eq!(cat.vad().unwrap().file, "ggml-silero.bin");
        assert!(
            parse(serde_json::json!([
                model("a", &ok, true),
                model("b", &ok, true)
            ]))
            .is_err()
        );
        assert!(parse(serde_json::json!([model("a", &"A".repeat(64), false)])).is_err());
        let none = Script::parse(r#"{"version": 1}"#, Path::new("/")).unwrap();
        assert!(catalogue(&none).unwrap().is_none());
    }
}
