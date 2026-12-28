//! Whisper through transcribe.cpp (ADR 0022): how a model is loaded and a segment decoded. Moved from the service's
//! `transcribe/whisper.rs` (isolate-speech-engine design 1); the language, the prompt, the GPU choice and the
//! per-segment no-speech rule stay there and come in `load` and `begin`.

use transcribe_cpp::{
    Backend, Model, ModelOptions, RunExtension, RunOptions, Session, SessionOptions, TimestampKind,
    WhisperRunOptions,
};

/// Above this no-speech probability the engine skips a 30 s window as silence (whisper.cpp's and OpenAI's default),
/// ...
pub const NO_SPEECH_THRESHOLD: f32 = 0.6;
/// ... when its mean token log probability is also below this.
pub const LOGPROB_THRESHOLD: f32 = -1.0;
/// The temperature fallback's sampler seed (any value but 0, which is random).
const SAMPLER_SEED: u32 = 1;

/// How a Whisper model is loaded: on `device` (the Vulkan build's GPU the service named, design 8) or the CPU, and
/// read into memory, never mapped, so nothing written to the file after the service's check reaches the engine
/// (design 4).
pub fn model_options(device: Option<&transcribe_cpp::Device>) -> ModelOptions {
    ModelOptions {
        backend: if device.is_some() {
            Backend::Vulkan
        } else {
            Backend::Cpu
        },
        device: device.cloned(),
        no_mmap: true,
        ..ModelOptions::default()
    }
}

/// A loaded Whisper model and its session, and whether it runs on the GPU.
pub struct Whisper {
    pub session: Session,
    pub multilingual: bool,
    pub on_gpu: bool,
}

impl Whisper {
    /// Loads the model the engine reads at `source` (the open file the service sent) with `threads` threads, onto
    /// `device` if given; a load there that fails loads on the CPU instead, as before the worker (design 8).
    pub fn load(
        source: &str,
        threads: i32,
        device: Option<&transcribe_cpp::Device>,
    ) -> Result<Self, String> {
        let (model, on_gpu) = match device {
            Some(device) => match Model::load_with(source, &model_options(Some(device))) {
                Ok(model) => (Ok(model), true),
                Err(_) => (Model::load_with(source, &model_options(None)), false),
            },
            None => (Model::load_with(source, &model_options(None)), false),
        };
        let model = model.map_err(|e| e.to_string())?;
        let multilingual = model
            .capabilities()
            .map_err(|e| e.to_string())?
            .languages
            .len()
            > 1;
        let session = model
            .session_with(&SessionOptions {
                n_threads: threads,
                ..SessionOptions::default()
            })
            .map_err(|e| e.to_string())?;
        Ok(Self {
            session,
            multilingual,
            on_gpu,
        })
    }
}

/// The settings for `language` (`None`: detect it) and `prompt` (add-voice-dictation design 9): greedy decoding
/// with the engine's temperature fallback, no tokens carried from one window to the next, the prompt as Whisper's
/// initial prompt, segment timestamps for the service's per-segment rule, and the engine's own no-speech rule per 30 s
/// window. Blank and non-speech-token suppression are always on in transcribe.cpp.
pub fn run_options(language: Option<&str>, prompt: Option<&str>) -> RunOptions {
    RunOptions {
        language: language.map(str::to_owned),
        timestamps: TimestampKind::Segment,
        family: Some(RunExtension::Whisper(WhisperRunOptions {
            initial_prompt: prompt.map(str::to_owned),
            condition_on_prev_tokens: Some(false),
            no_speech_thold: Some(NO_SPEECH_THRESHOLD),
            logprob_thold: Some(LOGPROB_THRESHOLD),
            // A fixed seed for the fallback's sampler: 0 draws a new one each run, so the same audio could give
            // other text.
            seed: Some(SAMPLER_SEED),
            ..WhisperRunOptions::default()
        })),
        ..RunOptions::default()
    }
}

/// What a run's result means: the transcript, `None` for no speech, or the engine's error. A decode stopped at the
/// generation budget, or once its output began repeating, keeps what it decoded before (one copy of a repeat); audio
/// too short for the engine is no speech.
pub fn run_outcome(
    result: Result<transcribe_cpp::Transcript, transcribe_cpp::Error>,
) -> Result<Option<transcribe_cpp::Transcript>, String> {
    match result {
        Ok(result) => Ok(Some(result)),
        Err(
            transcribe_cpp::Error::OutputTruncated {
                partial: Some(partial),
                ..
            }
            | transcribe_cpp::Error::OutputRepetition {
                partial: Some(partial),
                ..
            },
        ) => Ok(Some(*partial)),
        Err(transcribe_cpp::Error::InputTooShort(_)) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// The segments of `result`: their text and their span in samples. transcribe.cpp 0.6.0 returns no token rows for
/// Whisper, so there is no per-segment confidence to carry.
pub fn segments(result: &transcribe_cpp::Transcript) -> Vec<(String, u64, u64)> {
    let samples = |ms: i64| u64::try_from(ms.max(0)).unwrap_or(0).saturating_mul(16);
    result
        .segments
        .iter()
        .map(|s| (s.text.clone(), samples(s.t0_ms), samples(s.t1_ms)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_decoding_settings_are_todays() {
        // The service's `ParamsCache::get` until it drops its copy (task 4.4); its no-speech thresholds are tied to
        // these by the model tests.
        let options = run_options(Some("de"), Some("LibriVox."));
        assert_eq!(options.language.as_deref(), Some("de"));
        assert_eq!(options.timestamps, TimestampKind::Segment);
        assert_eq!(
            options.family,
            Some(RunExtension::Whisper(WhisperRunOptions {
                initial_prompt: Some("LibriVox.".into()),
                condition_on_prev_tokens: Some(false),
                no_speech_thold: Some(0.6),
                logprob_thold: Some(-1.0),
                seed: Some(1),
                ..WhisperRunOptions::default()
            }))
        );
    }

    #[test]
    fn the_same_audio_decodes_the_same_way() {
        // The temperature fallback samples; seed 0 would draw a new seed on every run.
        let Some(RunExtension::Whisper(w)) = run_options(Some("en"), None).family else {
            panic!("no Whisper settings");
        };
        assert!(w.seed.is_some_and(|s| s != 0), "{:?}", w.seed);
        assert_eq!(w.condition_on_prev_tokens, Some(false));
        let options = run_options(None, Some("LibriVox."));
        assert_eq!(options.language, None);
        let Some(RunExtension::Whisper(w)) = options.family else {
            panic!("no Whisper settings");
        };
        assert_eq!(w.initial_prompt.as_deref(), Some("LibriVox."));
    }

    #[test]
    fn audio_too_short_for_the_engine_is_no_speech() {
        let too_short = transcribe_cpp::Error::InputTooShort("audio is 0.1 s".into());
        assert!(matches!(run_outcome(Err(too_short)), Ok(None)));
        let other = transcribe_cpp::Error::Busy("busy".into());
        assert!(run_outcome(Err(other)).is_err());
    }

    #[test]
    fn every_model_is_read_into_memory() {
        // Nothing written to a model file after the service's check reaches the engine (design 4).
        assert!(model_options(None).no_mmap);
        assert_eq!(model_options(None).backend, Backend::Cpu);
        assert!(crate::vad::model_options().no_mmap);
        assert_eq!(crate::vad::model_options().backend, Backend::Cpu);
    }
}
