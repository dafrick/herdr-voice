//! One session's task: open the microphone, record until finish, cancel, the limit or a lost microphone, then
//! transcribe, apply the rules, deliver and keep the result. Every path ends in [`end`], which removes the
//! session from the state and records its outcome; every path releases the microphone first.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use earful_proto::types::{
    DictationResult, Level, Note, NoteCode, Outcome, OutcomeCode, Reason, Session, SessionState,
    Sink as SinkKind, Target,
};
use tokio::sync::mpsc;
use tokio::time::MissedTickBehavior;

use super::release::{DoneOnDrop, Release};
use super::{Command, Inner, time};
use crate::audio::{
    self, AudioError, Capture, CaptureEvent, CaptureOptions, DeviceChoice, Failure,
};
use crate::events::ConnectionId;
use crate::sink::DeliverOptions;
use crate::text::apply_rules;
use crate::transcribe::{CancelToken, Language, Request, TranscribeError, Transcript};

/// How often the recording time is checked against the limit.
const TICK: Duration = Duration::from_millis(50);
/// The last stretch before the limit in which `recorded_ms` is published once a second, so clients can show a
/// countdown without a timer of their own.
pub const WARNING_MS: u64 = 30_000;

/// What a session needs, fixed at start.
pub(super) struct Spec {
    pub id: String,
    /// The connection that started it: it alone gets `event.result`.
    pub owner: ConnectionId,
    pub sink: SinkKind,
    /// The target, fixed at start (ADR 0012).
    pub target: Option<Target>,
    pub limit_ms: u64,
    pub choice: DeviceChoice,
    pub model: crate::transcribe::CheckedFile,
    /// The voice activity model, from the models folder (`Vad::Off` only in test builds, see `request_vad`).
    pub vad: crate::transcribe::Vad,
    pub language: Language,
    pub vocabulary: Vec<String>,
    pub rules: Vec<earful_proto::types::Rule>,
    pub recorded_ms: Arc<AtomicU64>,
    #[cfg(test)]
    pub hooks: TestHooks,
}

/// Faults the unit tests inject.
#[cfg(test)]
#[derive(Debug, Default)]
pub(super) struct TestHooks {
    /// Panic in the session task once the microphone is open.
    pub panic_after_open: bool,
    /// Fail the capture (as a resampler error) after this many input samples.
    pub capture_fail_after: Option<usize>,
    /// The first-audio time in place of the default (5 s).
    pub first_audio: Option<Duration>,
}

/// Cancels the transcription when the session task is dropped (the runtime shutting down), so inference on its
/// blocking thread stops at its next step instead of holding up the exit.
struct CancelOnDrop(CancelToken);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

/// How recording stopped.
enum Stopped {
    Finish,
    Cancel,
    Failed(Failure),
}

struct Ending {
    code: OutcomeCode,
    reason: Option<Reason>,
    detail: Option<String>,
}

impl Ending {
    fn code(code: OutcomeCode) -> Ending {
        Ending {
            code,
            reason: None,
            detail: None,
        }
    }

    fn detail(code: OutcomeCode, detail: impl Into<String>) -> Ending {
        Ending {
            code,
            reason: None,
            detail: Some(detail.into()),
        }
    }
}

fn note(code: NoteCode) -> Note {
    Note { code, reason: None }
}

/// Changes this session's entry in the state.
fn update(inner: &Inner, id: &str, change: impl FnOnce(&mut Session)) {
    inner.hub.update_state(|state| {
        if let Some(s) = state.sessions.iter_mut().find(|s| s.id == id) {
            change(s);
        }
    });
}

/// Ends the session with `ending`; see [`close`].
fn end(inner: &Inner, id: &str, ending: Ending, notes: Vec<Note>) {
    close(
        inner,
        Outcome {
            id: id.to_string(),
            code: ending.code,
            reason: ending.reason,
            detail: ending.detail,
            notes,
            at: time::now(),
        },
    );
}

/// Ends a session whose task died, with `error_internal`, if it is still active.
pub(super) fn abandon(inner: &Inner, id: &str) {
    let active = inner
        .active
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .is_some_and(|a| a.id == id);
    if active {
        end(
            inner,
            id,
            Ending::code(OutcomeCode::ErrorInternal),
            Vec::new(),
        );
    }
}

/// Ends the session: it leaves the list and its outcome becomes the last one, in one state change, and the
/// engine is free for the next start.
fn close(inner: &Inner, mut outcome: Outcome) {
    gpu_fallback(inner, &mut outcome.notes);
    let mut active = inner.active.lock().unwrap_or_else(|e| e.into_inner());
    if active.as_ref().is_some_and(|a| a.id == outcome.id) {
        *active = None;
    }
    inner.hub.update_state(|state| {
        state.sessions.retain(|s| s.id != outcome.id);
        state.last_outcome = Some(outcome);
    });
}

/// Adds the `gpu_fallback` note when the transcriber moved to the CPU since the last outcome (isolate-speech-engine
/// design 9): to this one, whatever its code, once.
fn gpu_fallback(inner: &Inner, notes: &mut Vec<Note>) {
    if inner.deps.transcriber.take_gpu_fallback() {
        notes.push(note(NoteCode::GpuFallback));
    }
}

/// Releases the microphone on a blocking thread (joining the capture worker) and drops the audio.
async fn release(capture: Capture) {
    let _ = tokio::task::spawn_blocking(move || drop(capture)).await;
}

/// Releases the microphone `device` on a blocking thread without waiting for it, so a cancel ends its session at
/// once; the next start or device test waits for the release (`Inner::wait_for_release`).
fn release_later(inner: &Inner, device: &str, capture: Capture) {
    let release = Release::new(device);
    inner.releasing(Arc::clone(&release));
    drop(tokio::task::spawn_blocking(move || {
        let _done = DoneOnDrop(release);
        drop(capture);
    }));
}

pub(super) async fn run(
    inner: Arc<Inner>,
    spec: Spec,
    mut commands: mpsc::UnboundedReceiver<Command>,
) {
    let id = spec.id.clone();
    let mut notes = Vec::new();
    let cancel = CancelToken::new();
    let _cancel_on_drop = CancelOnDrop(cancel.clone());

    // A cancelled session may still be releasing the microphone: wait for it, so it is never open twice.
    let waiting = Arc::clone(&inner);
    let mut waiting = tokio::task::spawn_blocking(move || waiting.wait_for_release());
    // A finish meanwhile stops the recording as soon as it opens, as it would have in `starting`.
    let mut finish_early = false;
    let waited = loop {
        tokio::select! {
            biased;
            command = commands.recv(), if !finish_early => match command {
                Some(Command::Finish) => finish_early = true,
                Some(Command::Cancel) | None => {
                    end(&inner, &id, Ending::code(OutcomeCode::Cancelled), notes);
                    return;
                }
            },
            waited = &mut waiting => break waited,
        }
    };
    match waited {
        Ok(Ok(())) => {}
        Ok(Err(device)) => {
            crate::log_line!("earful: {device} is still being released");
            end(
                &inner,
                &id,
                Ending::detail(
                    OutcomeCode::ErrorMic,
                    format!("{device} (it is still being released)"),
                ),
                notes,
            );
            return;
        }
        Err(_) => {
            end(&inner, &id, Ending::code(OutcomeCode::ErrorInternal), notes);
            return;
        }
    }

    // Open the microphone. Its events come back on a channel from the capture worker thread.
    let (events, mut capture_events) = mpsc::unbounded_channel();
    let audio_source = Arc::clone(&inner.deps.audio);
    #[cfg_attr(
        not(test),
        expect(unused_mut, reason = "only tests change the options")
    )]
    let mut options = CaptureOptions::new(Duration::from_millis(spec.limit_ms));
    #[cfg(test)]
    {
        options.fail_after = spec.hooks.capture_fail_after;
        if let Some(first_audio) = spec.hooks.first_audio {
            options.first_audio = first_audio;
        }
    }
    let choice = spec.choice.clone();
    let opened = tokio::task::spawn_blocking(move || {
        audio::start(&*audio_source, &choice, &options, move |e| {
            let _ = events.send(e);
        })
    })
    .await;
    let capture = match opened {
        Ok(Ok(capture)) => capture,
        Ok(Err(AudioError::NoDevice)) => {
            end(
                &inner,
                &id,
                Ending::detail(OutcomeCode::ErrorNoMic, "no input device"),
                notes,
            );
            return;
        }
        Ok(Err(AudioError::Open { device, message })) => {
            crate::log_line!("earful: cannot record from {device}: {message}");
            end(
                &inner,
                &id,
                Ending::detail(OutcomeCode::ErrorMic, device),
                notes,
            );
            return;
        }
        Err(_) => {
            end(&inner, &id, Ending::code(OutcomeCode::ErrorInternal), notes);
            return;
        }
    };
    let device = capture.info().device.clone();
    if capture.info().fallback {
        notes.push(note(NoteCode::DeviceFallback));
    }
    update(&inner, &id, |s| s.device = device.clone());
    #[cfg(test)]
    if spec.hooks.panic_after_open {
        panic!("injected session panic");
    }

    // Record. `starting` turns into `recording` with the first audio, not before (ADR 0007).
    let mut tick = tokio::time::interval(TICK);
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut recording = false;
    let mut mic_lost = false;
    let stopped = if finish_early {
        Stopped::Finish
    } else {
        loop {
            tokio::select! {
                biased;
                command = commands.recv() => match command {
                    Some(Command::Finish) => break Stopped::Finish,
                    Some(Command::Cancel) | None => break Stopped::Cancel,
                },
                event = capture_events.recv() => match event {
                    Some(CaptureEvent::Audio) => {
                        recording = true;
                        update(&inner, &id, |s| s.state = SessionState::Recording);
                    }
                    Some(CaptureEvent::Level(levels)) => {
                        if recording {
                            inner.hub.publish_level(Level { id: id.clone(), levels });
                        }
                    }
                    Some(CaptureEvent::Lost) => {
                        mic_lost = true;
                        break Stopped::Finish;
                    }
                    // Capture keeps at most the limit plus a margin; the limit below normally comes first.
                    Some(CaptureEvent::Full) => break Stopped::Finish,
                    Some(CaptureEvent::Failed(why)) => break Stopped::Failed(why),
                    None => break Stopped::Finish,
                },
                _ = tick.tick() => {
                    let ms = capture.recorded_ms();
                    spec.recorded_ms.store(ms, Ordering::Relaxed);
                    if ms >= spec.limit_ms {
                        break Stopped::Finish;
                    }
                    if recording && spec.limit_ms - ms <= WARNING_MS {
                        // Whole seconds, so the state changes once a second, not at every tick.
                        update(&inner, &id, |s| s.recorded_ms = ms / 1000 * 1000);
                    }
                }
            }
        }
    };

    let recording = match stopped {
        Stopped::Cancel => {
            release_later(&inner, &device, capture);
            end(&inner, &id, Ending::code(OutcomeCode::Cancelled), notes);
            return;
        }
        Stopped::Failed(why) => {
            // The worker released the device before it reported the failure.
            crate::log_line!("earful: recording from {device} failed: {why}");
            release(capture).await;
            end(
                &inner,
                &id,
                Ending::detail(OutcomeCode::ErrorMic, why.detail(&device)),
                notes,
            );
            return;
        }
        Stopped::Finish => {
            let ms = capture.recorded_ms();
            update(&inner, &id, |s| {
                s.state = SessionState::Transcribing;
                s.recorded_ms = ms;
            });
            // A cancel ends the session even while capture finishes; the worker drops the audio when it is done,
            // and the next start or device test waits for it.
            let release = Release::new(&device);
            let done = DoneOnDrop(Arc::clone(&release));
            let mut finishing = tokio::task::spawn_blocking(move || {
                let _done = done;
                capture.finish()
            });
            let finished = loop {
                tokio::select! {
                    biased;
                    command = commands.recv() => {
                        if matches!(command, Some(Command::Cancel) | None) {
                            inner.releasing(release);
                            end(&inner, &id, Ending::code(OutcomeCode::Cancelled), notes);
                            return;
                        }
                    }
                    finished = &mut finishing => break finished,
                }
            };
            match finished {
                Ok(Ok(recording)) => recording,
                Ok(Err(err)) => {
                    crate::log_line!("earful: {err}");
                    end(
                        &inner,
                        &id,
                        Ending::detail(OutcomeCode::ErrorMic, device),
                        notes,
                    );
                    return;
                }
                Err(_) => {
                    end(&inner, &id, Ending::code(OutcomeCode::ErrorInternal), notes);
                    return;
                }
            }
        }
    };
    if mic_lost || recording.mic_lost {
        notes.push(note(NoteCode::MicLost));
    }

    // Transcribe. A cancel stops inference at its next step; its result is dropped either way.
    let request = Request {
        model: spec.model.clone(),
        audio: recording.to_f32(),
        language: spec.language.clone(),
        vocabulary: spec.vocabulary.clone(),
        vad: spec.vad.clone(),
        cancel: cancel.clone(),
    };
    drop(recording);
    let transcriber = Arc::clone(&inner.deps.transcriber);
    let mut job = tokio::task::spawn_blocking(move || transcriber.transcribe(request));
    let mut cancelled = false;
    let transcript = loop {
        tokio::select! {
            result = &mut job => break result,
            command = commands.recv(), if !cancelled => {
                if matches!(command, Some(Command::Cancel) | None) {
                    cancel.cancel();
                    cancelled = true;
                }
            }
        }
    };
    if cancelled {
        end(&inner, &id, Ending::code(OutcomeCode::Cancelled), notes);
        return;
    }
    let raw = match transcript {
        Ok(Ok(Transcript::Text(raw))) => raw,
        Ok(Ok(Transcript::NoSpeech)) => {
            end(&inner, &id, Ending::code(OutcomeCode::NoSpeech), notes);
            return;
        }
        Ok(Err(TranscribeError::Cancelled)) => {
            end(&inner, &id, Ending::code(OutcomeCode::Cancelled), notes);
            return;
        }
        // The person reads one plain sentence; the log keeps the whole chain of why (#243 follow-up).
        Ok(Err(err @ (TranscribeError::Install(_) | TranscribeError::Unavailable(_)))) => {
            crate::log_line!("earful: dictation {id} failed: {err}");
            end(
                &inner,
                &id,
                Ending::detail(OutcomeCode::ErrorInternal, err.detail()),
                notes,
            );
            return;
        }
        Ok(Err(err)) => {
            crate::log_line!("earful: dictation {id} failed: {err}");
            end(
                &inner,
                &id,
                Ending::detail(OutcomeCode::ErrorModel, err.detail()),
                notes,
            );
            return;
        }
        Err(_) => {
            end(&inner, &id, Ending::code(OutcomeCode::ErrorInternal), notes);
            return;
        }
    };

    // Replace and deliver, to the target fixed at start.
    let mut replaced = apply_rules(&spec.rules, &raw);
    // One line for every sink and client, and for the kept result: a line break can act as Enter wherever the
    // text is pasted or typed (always-join-lines design 2).
    let (text, joined) = crate::sink::text::one_line(&replaced.text);
    replaced.text = text;
    replaced.raw = crate::sink::text::one_line(&replaced.raw).0;
    if joined {
        notes.push(Note {
            code: NoteCode::JoinedLines,
            reason: None,
        });
    }
    update(&inner, &id, |s| s.state = SessionState::Delivering);
    let sinks = Arc::clone(&inner.deps.sinks);
    let (kind, target, text) = (spec.sink, spec.target.clone(), replaced.text.clone());
    let name = super::sink_name(spec.sink);
    let guard_name = format!("sink {name}");
    // A panic in the sink is caught and logged without its message, which may hold the text.
    let delivered = tokio::task::spawn_blocking(move || {
        super::quiet::guarded(&guard_name, || {
            sinks.get(kind).ok().map(|sink| {
                sink.deliver(
                    &text,
                    &DeliverOptions {
                        target: target.as_ref(),
                    },
                )
            })
        })
    })
    .await;
    // A sink missing from this build (it was there at start) or one that failed outright keeps the text, as
    // every ending without delivery must (ADR 0012), and says which sink.
    let (delivery, detail) = match delivered {
        Ok(Some(Some(mut delivery))) => {
            let detail = delivery.detail.take();
            (delivery, detail)
        }
        Ok(Some(None)) => (
            crate::sink::delivery(OutcomeCode::ErrorInternal),
            Some(format!("sink {name} is not available in this build")),
        ),
        Ok(None) | Err(_) => (
            crate::sink::delivery(OutcomeCode::ErrorInternal),
            Some(format!("sink {name} failed while delivering")),
        ),
    };
    if let Some(detail) = &detail {
        crate::log_line!("earful: {}", crate::sink::text::label(detail, 500));
    }
    notes.extend(delivery.notes);
    gpu_fallback(&inner, &mut notes);
    let outcome = Outcome {
        id: id.clone(),
        code: delivery.code,
        reason: delivery.reason,
        detail,
        notes,
        at: time::now(),
    };
    let result = DictationResult {
        id: id.clone(),
        text: replaced.text,
        raw: replaced.raw,
        sink: spec.sink,
        target: spec.target,
        outcome: outcome.clone(),
    };
    // The text is kept for every outcome that has text (ADR 0012), then sent to the owner alone.
    if let Err(err) = inner.last.set(&result) {
        crate::log_line!("earful: cannot keep the last result: {err}");
    }
    inner.hub.publish_result(spec.owner, result);
    close(&inner, outcome);
}
