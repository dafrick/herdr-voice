//! The capture worker: drains the ring buffer, resamples to 16 kHz, publishes levels and keeps the recording.
//! The worker owns the open input, so it releases the device itself when it stops for any reason.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use ringbuf::HeapRb;
use ringbuf::traits::{Consumer, Split};

use super::level::{LEVELS, LevelMeter};
use super::resample::StreamResampler;
use super::{
    AudioError, AudioSource, DeviceChoice, FrameSink, InputInfo, SAMPLE_RATE, SinkShared, convert,
};

/// Ring buffer size in samples: over 5 s at 96 kHz, far more than the worker ever falls behind.
const RING: usize = 1 << 19;
/// How often the worker drains the ring buffer.
const POLL: Duration = Duration::from_millis(10);
/// The shortest time between two level events: at most 12 a second (dictation-session spec), even when a backlog
/// of audio completes several windows at once.
pub const LEVEL_INTERVAL: Duration = Duration::from_millis(85);
/// How much audio capture keeps beyond the recording limit before it stops keeping more.
pub const LIMIT_MARGIN: Duration = Duration::from_secs(5);
/// No audio for this long, after the first, counts as a lost device by default.
pub const STALL: Duration = Duration::from_secs(1);
/// How long a device that opened may take to send its first audio by default: a Bluetooth headset switching
/// profile or negotiating its codec, or a sound server waking from suspend, can take seconds. Too short ends a
/// working headset; too long only keeps a dictation `starting` longer, which the person can cancel.
pub const FIRST_AUDIO: Duration = Duration::from_secs(8);
/// How far ahead of the clock since opening the audio may be by default before the device counts as no
/// microphone (ALSA's `null` sends zeros as fast as they are taken).
pub const MAX_AHEAD: Duration = Duration::from_secs(2);
/// How long after the first audio running ahead fails capture by default. `null` runs ahead within
/// milliseconds; later, a device whose clock runs fast only stops the recording, which keeps its audio.
pub const PACE_WINDOW: Duration = Duration::from_secs(3);

/// Why capture failed. The device is released before anyone hears of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Failure {
    /// The device sent no audio within the first-audio time.
    NoAudio,
    /// The device sent audio much faster than real time, soon after its first audio, so it is no microphone.
    TooFast,
    /// Processing failed (the resampler); for logs only.
    Internal(String),
}

impl Failure {
    /// The outcome's detail: the device, and what it did when that helps the person choose another.
    pub fn detail(&self, device: &str) -> String {
        match self {
            Self::NoAudio => format!("{device} (it sent no audio)"),
            Self::TooFast => format!("{device} (it isn't a working microphone)"),
            Self::Internal(_) => device.to_owned(),
        }
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoAudio => write!(f, "the microphone sent no audio"),
            Self::TooFast => write!(f, "the device sent audio faster than real time"),
            Self::Internal(message) => f.write_str(message),
        }
    }
}

/// What capture reports while it runs, from the capture worker thread.
#[derive(Debug, Clone, PartialEq)]
pub enum CaptureEvent {
    /// The first audio arrived: the session can move from `starting` to `recording`. Sent once.
    Audio,
    /// The input levels of the last eight 100 ms windows, oldest first (`event.level`), about 10 times a second.
    Level([f32; LEVELS]),
    /// The device went away, or delivered nothing for the stall time after its first audio. Capture keeps what it
    /// has; finish the session as usual with note `mic_lost`. Sent once.
    Lost,
    /// The recording reached the limit plus [`LIMIT_MARGIN`], or the device ran ahead of the clock after the pace
    /// window; later audio is dropped. Finish the session. Sent once.
    Full,
    /// Capture failed and stopped; the device is already released. [`Capture::finish`] returns the error.
    Failed(Failure),
}

/// How a capture runs.
#[derive(Debug, Clone)]
pub struct CaptureOptions {
    /// The recording limit. Capture keeps at most this plus [`LIMIT_MARGIN`], whatever the session does.
    pub limit: Duration,
    /// No audio for this long, after the first, counts as a lost device.
    pub stall: Duration,
    /// No first audio this long after opening fails capture ([`Failure::NoAudio`]).
    pub first_audio: Duration,
    /// Audio this far ahead of the clock since opening fails capture ([`Failure::TooFast`]) within
    /// `pace_window` of the first audio; later it stops the recording as [`CaptureEvent::Full`] does.
    pub max_ahead: Duration,
    /// How long after the first audio running ahead fails capture.
    pub pace_window: Duration,
    /// Test hook: fail as a resampler error would after this many input samples.
    #[cfg(test)]
    pub(crate) fail_after: Option<usize>,
}

impl CaptureOptions {
    /// Options for a recording limit, with the default stall time.
    pub fn new(limit: Duration) -> Self {
        Self {
            limit,
            stall: STALL,
            first_audio: FIRST_AUDIO,
            max_ahead: MAX_AHEAD,
            pace_window: PACE_WINDOW,
            #[cfg(test)]
            fail_after: None,
        }
    }

    fn max_samples(&self) -> usize {
        let total = self.limit.saturating_add(LIMIT_MARGIN);
        usize::try_from(total.as_millis() * u128::from(SAMPLE_RATE) / 1000).unwrap_or(usize::MAX)
    }
}

/// A finished recording: 16 kHz mono 16-bit samples, in memory only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recording {
    /// The samples at [`SAMPLE_RATE`].
    pub samples: Vec<i16>,
    /// What was recorded from.
    pub info: InputInfo,
    /// Whether the device went away (or stalled) during the recording.
    pub mic_lost: bool,
    /// Whether audio past the limit plus margin was dropped.
    pub full: bool,
    /// Device samples dropped because the worker fell behind (should be 0).
    pub overrun_samples: u64,
    /// Stream errors the device survived (xruns, backend hiccups).
    pub glitches: u64,
}

impl Recording {
    /// The recorded time in milliseconds.
    pub fn duration_ms(&self) -> u64 {
        self.samples.len() as u64 * 1000 / u64::from(SAMPLE_RATE)
    }

    /// The samples as f32 in [-1, 1], as Whisper takes them.
    pub fn to_f32(&self) -> Vec<f32> {
        self.samples.iter().map(|&s| convert::from_i16(s)).collect()
    }
}

/// A running capture. [`Capture::finish`] stops it and returns the recording; dropping it cancels and discards
/// the audio. Either way the device is released.
pub struct Capture {
    info: InputInfo,
    stop: Arc<AtomicBool>,
    recorded: Arc<AtomicU64>,
    worker: Option<JoinHandle<Result<Worker, Failure>>>,
}

/// Opens `choice` on `source` and starts capturing. `on_event` runs on the capture worker thread; keep it short
/// (send to a channel).
pub fn start(
    source: &dyn AudioSource,
    choice: &DeviceChoice,
    options: &CaptureOptions,
    on_event: impl FnMut(CaptureEvent) + Send + 'static,
) -> Result<Capture, AudioError> {
    let (producer, consumer) = HeapRb::<f32>::new(RING).split();
    let shared = Arc::new(SinkShared::default());
    let opened = source.open(choice, FrameSink::new(producer, Arc::clone(&shared)))?;
    let opened_at = Instant::now();
    let info = opened.info.clone();
    let resampler = StreamResampler::new(info.sample_rate).map_err(|message| AudioError::Open {
        device: info.device.clone(),
        message,
    })?;
    let stop = Arc::new(AtomicBool::new(false));
    let recorded = Arc::new(AtomicU64::new(0));
    let worker = Worker {
        guard: Some(opened.guard),
        consumer,
        shared,
        resampler: Some(resampler),
        meter: LevelMeter::default(),
        pending_level: None,
        last_level: None,
        samples: Vec::new(),
        scratch: Vec::new(),
        heard: false,
        lost_sent: false,
        full: false,
        max_samples: options.max_samples(),
        stall: options.stall,
        first_audio: options.first_audio,
        max_ahead: options.max_ahead,
        pace_window: options.pace_window,
        first_heard: None,
        opened_at,
        sample_rate: info.sample_rate,
        input_seen: 0,
        #[cfg(test)]
        fail_after: options.fail_after,
        recorded: Arc::clone(&recorded),
        on_event: Box::new(on_event),
    };
    let stop_flag = Arc::clone(&stop);
    let handle = std::thread::Builder::new()
        .name("earful-capture".into())
        .spawn(move || worker.run(&stop_flag))
        .map_err(|e| AudioError::Open {
            device: info.device.clone(),
            message: e.to_string(),
        })?;
    Ok(Capture {
        info,
        stop,
        recorded,
        worker: Some(handle),
    })
}

impl Capture {
    /// What is being recorded from.
    pub fn info(&self) -> &InputInfo {
        &self.info
    }

    /// The recorded time so far, in milliseconds (for the recording limit and `Session.recorded_ms`).
    pub fn recorded_ms(&self) -> u64 {
        self.recorded.load(Ordering::Relaxed) * 1000 / u64::from(SAMPLE_RATE)
    }

    /// Stops recording, releases the device and returns everything captured.
    pub fn finish(mut self) -> Result<Recording, AudioError> {
        let device = self.info.device.clone();
        let w = self.stop_worker().map_err(|failure| AudioError::Open {
            device,
            message: failure.to_string(),
        })?;
        let overrun_samples = w.shared.overruns.load(Ordering::Relaxed);
        let glitches = w.shared.glitches.load(Ordering::Relaxed);
        if overrun_samples > 0 || glitches > 0 {
            // Counts only, never audio content.
            eprintln!(
                "earful: capture dropped {overrun_samples} samples; the device reported {glitches} glitches"
            );
        }
        Ok(Recording {
            mic_lost: w.lost_sent || w.shared.lost.load(Ordering::Acquire),
            full: w.full,
            overrun_samples,
            glitches,
            info: self.info.clone(),
            samples: w.samples,
        })
    }

    fn stop_worker(&mut self) -> Result<Worker, Failure> {
        self.stop.store(true, Ordering::Release);
        match self.worker.take() {
            Some(h) => h
                .join()
                .unwrap_or_else(|_| Err(Failure::Internal("the capture worker panicked".into()))),
            None => Err(Failure::Internal("capture already stopped".into())),
        }
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        if self.worker.is_some() {
            // Cancel: the audio is dropped with the worker.
            let _ = self.stop_worker();
        }
    }
}

struct Worker {
    /// The open input; dropping it releases the device.
    guard: Option<Box<dyn Send>>,
    consumer: ringbuf::HeapCons<f32>,
    shared: Arc<SinkShared>,
    resampler: Option<StreamResampler>,
    meter: LevelMeter,
    pending_level: Option<[f32; LEVELS]>,
    last_level: Option<Instant>,
    samples: Vec<i16>,
    scratch: Vec<f32>,
    heard: bool,
    lost_sent: bool,
    full: bool,
    max_samples: usize,
    stall: Duration,
    first_audio: Duration,
    max_ahead: Duration,
    pace_window: Duration,
    /// When the first audio arrived: the start of the pace window.
    first_heard: Option<Instant>,
    /// When the device opened: the clock for the first-audio time and the pace check.
    opened_at: Instant,
    /// The device's rate, for the pace check.
    sample_rate: u32,
    /// Device samples taken from the ring buffer so far.
    input_seen: usize,
    #[cfg(test)]
    fail_after: Option<usize>,
    recorded: Arc<AtomicU64>,
    on_event: Box<dyn FnMut(CaptureEvent) + Send>,
}

impl Worker {
    fn run(mut self, stop: &AtomicBool) -> Result<Self, Failure> {
        match self.capture(stop) {
            Ok(()) => Ok(self),
            Err(failure) => {
                // Release the microphone before anyone hears of the failure.
                drop(self.guard.take());
                (self.on_event)(CaptureEvent::Failed(failure.clone()));
                Err(failure)
            }
        }
    }

    fn capture(&mut self, stop: &AtomicBool) -> Result<(), Failure> {
        let mut buf = vec![0.0f32; 4096];
        let mut last_audio: Option<Instant> = None;
        loop {
            let stopping = stop.load(Ordering::Acquire);
            if stopping {
                // Release the device first, so no more audio arrives, then drain what is in the ring buffer.
                drop(self.guard.take());
            }
            loop {
                // A device faster than this loop never empties the ring buffer: look for a stop between blocks.
                if !stopping && stop.load(Ordering::Acquire) {
                    break;
                }
                let n = self.consumer.pop_slice(&mut buf);
                if n == 0 {
                    break;
                }
                last_audio = Some(Instant::now());
                if !self.heard {
                    self.heard = true;
                    self.first_heard = Some(Instant::now());
                    (self.on_event)(CaptureEvent::Audio);
                }
                self.process(&buf[..n])?;
                if !stopping {
                    self.check_pace()?;
                }
            }
            if stopping {
                break;
            }
            self.flush_level();
            // The stall watch starts with the first audio; until then the device has the first-audio time.
            let stalled = match last_audio {
                Some(at) => at.elapsed() >= self.stall,
                None if self.opened_at.elapsed() >= self.first_audio => {
                    return Err(Failure::NoAudio);
                }
                None => false,
            };
            if !self.lost_sent && (stalled || self.shared.lost.load(Ordering::Acquire)) {
                self.lost_sent = true;
                (self.on_event)(CaptureEvent::Lost);
            }
            std::thread::sleep(POLL);
        }
        if let Some(r) = self.resampler.take() {
            let mut tail = std::mem::take(&mut self.scratch);
            tail.clear();
            r.finish(&mut tail).map_err(Failure::Internal)?;
            self.keep(&tail);
        }
        Ok(())
    }

    /// Checks that the audio taken so far is at most `max_ahead` ahead of the clock since the device opened. A
    /// worker that fell behind only ever sees less audio than the clock, never more. Within the pace window it
    /// fails; later it stops keeping audio and reports [`CaptureEvent::Full`], so the recording so far is kept.
    fn check_pace(&mut self) -> Result<(), Failure> {
        if self.full {
            return Ok(());
        }
        let audio = Duration::from_secs_f64(self.input_seen as f64 / f64::from(self.sample_rate));
        let ahead = audio.saturating_sub(self.opened_at.elapsed());
        if ahead <= self.max_ahead {
            return Ok(());
        }
        let early = self
            .first_heard
            .is_none_or(|t| t.elapsed() < self.pace_window);
        if early {
            return Err(Failure::TooFast);
        }
        eprintln!(
            "earful: the device runs {} ms ahead of the clock; recording stopped",
            ahead.as_millis()
        );
        self.max_samples = self.samples.len();
        self.full = true;
        (self.on_event)(CaptureEvent::Full);
        Ok(())
    }

    fn process(&mut self, input: &[f32]) -> Result<(), Failure> {
        self.input_seen += input.len();
        #[cfg(test)]
        if self.fail_after.is_some_and(|n| self.input_seen > n) {
            return Err(Failure::Internal("injected resampler failure".into()));
        }
        let mut out = std::mem::take(&mut self.scratch);
        out.clear();
        if let Some(r) = &mut self.resampler {
            r.push(input, &mut out).map_err(Failure::Internal)?;
        }
        let pending = &mut self.pending_level;
        self.meter.push(&out, |levels| *pending = Some(levels));
        self.flush_level();
        self.keep(&out);
        self.scratch = out;
        Ok(())
    }

    /// Sends the newest level series, at most once per [`LEVEL_INTERVAL`].
    fn flush_level(&mut self) {
        let due = self
            .last_level
            .is_none_or(|t| t.elapsed() >= LEVEL_INTERVAL);
        if due && let Some(levels) = self.pending_level.take() {
            self.last_level = Some(Instant::now());
            (self.on_event)(CaptureEvent::Level(levels));
        }
    }

    fn keep(&mut self, samples: &[f32]) {
        let room = self.max_samples.saturating_sub(self.samples.len());
        let take = samples.len().min(room);
        self.samples
            .extend(samples[..take].iter().map(|&s| convert::to_i16(s)));
        self.recorded
            .store(self.samples.len() as u64, Ordering::Relaxed);
        if take < samples.len() && !self.full {
            self.full = true;
            (self.on_event)(CaptureEvent::Full);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::level::level;
    use crate::audio::{AtEnd, FileSource, OpenInput, Pace};
    use earful_proto::types::Device;
    use std::f32::consts::TAU;
    use std::sync::mpsc;

    /// A fake microphone: interleaved i16 stereo at 48 kHz, pushed through the same path as the cpal callback,
    /// in blocks the size ALSA uses, as fast as possible.
    struct FakeMic {
        seconds: f32,
        lose_at_end: bool,
        released: Arc<AtomicBool>,
    }

    struct Guard(Arc<AtomicBool>, Option<std::thread::JoinHandle<()>>);

    impl Drop for Guard {
        fn drop(&mut self) {
            if let Some(t) = self.1.take() {
                let _ = t.join();
            }
            self.0.store(true, Ordering::SeqCst);
        }
    }

    impl AudioSource for FakeMic {
        fn devices(&self) -> Result<Vec<Device>, AudioError> {
            Ok(vec![Device {
                name: "fake".into(),
                default: true,
            }])
        }

        fn open(
            &self,
            _choice: &DeviceChoice,
            mut sink: FrameSink,
        ) -> Result<OpenInput, AudioError> {
            let frames = (48_000.0 * self.seconds) as usize;
            let lose = self.lose_at_end;
            let t = std::thread::spawn(move || {
                let data: Vec<i16> = (0..frames)
                    .flat_map(|i| {
                        let x = (0.25 * (TAU * 500.0 * i as f32 / 48_000.0).sin() * 32767.0) as i16;
                        [x, x]
                    })
                    .collect();
                for block in data.chunks(2 * 512) {
                    sink.push_interleaved(block, 2);
                }
                if lose {
                    sink.lost();
                }
            });
            let info = InputInfo {
                device: "fake".into(),
                fallback: false,
                sample_rate: 48_000,
            };
            Ok(OpenInput {
                info,
                guard: Box::new(Guard(Arc::clone(&self.released), Some(t))),
            })
        }
    }

    fn options() -> CaptureOptions {
        CaptureOptions::new(Duration::from_secs(300))
    }

    fn record_with(
        source: &dyn AudioSource,
        options: &CaptureOptions,
        wait: Duration,
    ) -> (Recording, Vec<CaptureEvent>) {
        let (tx, rx) = mpsc::channel();
        let capture = start(source, &DeviceChoice::System, options, move |e| {
            let _ = tx.send(e);
        })
        .unwrap();
        std::thread::sleep(wait);
        let recording = capture.finish().unwrap();
        (recording, rx.try_iter().collect())
    }

    /// Records until an event matches `done` (or `ceiling` passes), then finishes; returns every event.
    fn record_until(
        source: &dyn AudioSource,
        done: impl Fn(&CaptureEvent) -> bool,
        ceiling: Duration,
    ) -> (Recording, Vec<CaptureEvent>) {
        let (tx, rx) = mpsc::channel();
        let capture = start(source, &DeviceChoice::System, &options(), move |e| {
            let _ = tx.send(e);
        })
        .unwrap();
        let deadline = Instant::now() + ceiling;
        let mut events = Vec::new();
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            let Ok(e) = rx.recv_timeout(left) else { break };
            let stop = done(&e);
            events.push(e);
            if stop {
                break;
            }
        }
        let recording = capture.finish().unwrap();
        events.extend(rx.try_iter());
        (recording, events)
    }

    fn record(source: &dyn AudioSource, wait: Duration) -> (Recording, Vec<CaptureEvent>) {
        record_with(source, &options(), wait)
    }

    fn levels(events: &[CaptureEvent]) -> Vec<[f32; LEVELS]> {
        events
            .iter()
            .filter_map(|e| {
                if let CaptureEvent::Level(l) = e {
                    Some(*l)
                } else {
                    None
                }
            })
            .collect()
    }

    #[test]
    fn fake_mic_is_resampled_and_metered() {
        let released = Arc::new(AtomicBool::new(false));
        let mic = FakeMic {
            seconds: 1.0,
            lose_at_end: false,
            released: Arc::clone(&released),
        };
        let expected = level(0.25 * std::f32::consts::FRAC_1_SQRT_2);
        let full_second = |e: &CaptureEvent| match e {
            CaptureEvent::Level(l) => l.iter().all(|&l| (l - expected).abs() < 0.02),
            _ => false,
        };
        // Wait for the series that covers the sine in every window, not for a fixed time: under load the worker
        // may take far longer than usual to get through the second.
        let started = Instant::now();
        let (rec, events) = record_until(&mic, full_second, Duration::from_secs(10));
        let elapsed = started.elapsed();
        assert!(released.load(Ordering::SeqCst), "the device is released");
        assert_eq!(rec.samples.len(), 16_000);
        assert_eq!(rec.duration_ms(), 1000);
        assert!(!rec.mic_lost && !rec.full);
        assert_eq!((rec.overrun_samples, rec.glitches), (0, 0));
        assert_eq!(rec.info.device, "fake");

        // The 500 Hz sine survives at 16 kHz.
        let f = rec.to_f32();
        let rms = crate::audio::level::rms(&f[800..15_200]);
        assert!(
            (rms - 0.25 * std::f32::consts::FRAC_1_SQRT_2).abs() < 0.01,
            "rms {rms}"
        );

        assert_eq!(events.first(), Some(&CaptureEvent::Audio));
        // The whole second arrives at once: levels are not sent faster than LEVEL_INTERVAL, and the newest
        // series is sent once the interval has passed.
        let levels = levels(&events);
        let most = (elapsed.as_secs_f64() / LEVEL_INTERVAL.as_secs_f64()) as usize + 1;
        assert!(
            (1..=most).contains(&levels.len()),
            "{} level events in {elapsed:?}",
            levels.len()
        );
        let last = levels.last().unwrap();
        assert!(
            last.iter().all(|&l| (l - expected).abs() < 0.02),
            "{last:?} vs {expected}"
        );
    }

    #[test]
    fn levels_in_real_time_are_about_10_hz() {
        let source = FileSource::new("test", vec![0.1; 16_000], 16_000).pace(Pace::RealTime);
        let started = Instant::now();
        let (_, events) = record(&source, Duration::from_millis(1000));
        let secs = started.elapsed().as_secs_f32();
        let n = levels(&events).len() as f32;
        // The spec allows 8 to 12 a second; allow scheduling slack at the low end.
        assert!(
            n <= 12.0 * secs + 1.0 && n >= 6.0,
            "{n} level events in {secs} s"
        );
    }

    #[test]
    fn lost_device_keeps_the_audio() {
        let mic = FakeMic {
            seconds: 0.5,
            lose_at_end: true,
            released: Arc::default(),
        };
        let (rec, events) = record(&mic, Duration::from_millis(200));
        assert!(rec.mic_lost);
        assert_eq!(rec.samples.len(), 8000);
        assert_eq!(
            events.iter().filter(|e| **e == CaptureEvent::Lost).count(),
            1
        );
    }

    #[test]
    fn a_stalled_device_counts_as_lost() {
        // A device that goes quiet without an error, as an unplugged USB mic behind PipeWire can.
        let source = FileSource::new("test", vec![0.1; 1600], 16_000)
            .at_end(AtEnd::Stop)
            .pace(Pace::Fast);
        let mut o = options();
        o.stall = Duration::from_millis(100);
        let (rec, events) = record_with(&source, &o, Duration::from_millis(400));
        assert!(rec.mic_lost);
        assert_eq!(
            events.iter().filter(|e| **e == CaptureEvent::Lost).count(),
            1
        );
        assert_eq!(rec.samples.len(), 1600);
    }

    #[test]
    fn a_device_that_keeps_delivering_is_not_stalled() {
        let source = FileSource::new("test", vec![], 16_000).at_end(AtEnd::Silence);
        let mut o = options();
        o.stall = Duration::from_millis(100);
        let (rec, events) = record_with(&source, &o, Duration::from_millis(400));
        assert!(!rec.mic_lost);
        assert!(!events.contains(&CaptureEvent::Lost));
    }

    #[test]
    fn memory_is_capped_at_the_limit_plus_margin() {
        let n = (LIMIT_MARGIN.as_secs() as usize + 2) * 16_000;
        let source = FileSource::new("test", vec![0.0; n], 16_000)
            .at_end(AtEnd::Silence)
            .pace(Pace::Fast);
        let (tx, rx) = mpsc::channel();
        let mut o = CaptureOptions::new(Duration::ZERO);
        o.max_ahead = Duration::MAX;
        let capture = start(&source, &DeviceChoice::System, &o, move |e| {
            let _ = tx.send(e);
        })
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !rx.try_iter().any(|e| e == CaptureEvent::Full) {
            assert!(Instant::now() < deadline, "no Full event");
            std::thread::sleep(Duration::from_millis(20));
        }
        let rec = capture.finish().unwrap();
        assert!(rec.full);
        assert_eq!(rec.samples.len(), LIMIT_MARGIN.as_secs() as usize * 16_000);
    }

    #[test]
    fn a_failure_releases_the_device_and_reports() {
        let released = Arc::new(AtomicBool::new(false));
        let mic = FakeMic {
            seconds: 1.0,
            lose_at_end: false,
            released: Arc::clone(&released),
        };
        let mut o = options();
        o.fail_after = Some(4800);
        let (tx, rx) = mpsc::channel();
        let capture = start(&mic, &DeviceChoice::System, &o, move |e| {
            let _ = tx.send(e);
        })
        .unwrap();
        let event = rx.iter().find(|e| matches!(e, CaptureEvent::Failed(_)));
        assert!(event.is_some());
        // Released before the session even calls finish.
        assert!(released.load(Ordering::SeqCst));
        assert!(matches!(capture.finish(), Err(AudioError::Open { .. })));
    }

    #[test]
    fn cancel_releases_the_device() {
        let released = Arc::new(AtomicBool::new(false));
        let mic = FakeMic {
            seconds: 0.2,
            lose_at_end: false,
            released: Arc::clone(&released),
        };
        let capture = start(&mic, &DeviceChoice::System, &options(), |_| {}).unwrap();
        drop(capture);
        assert!(released.load(Ordering::SeqCst));
    }

    #[test]
    fn nothing_heard_means_no_events() {
        let mic = FakeMic {
            seconds: 0.0,
            lose_at_end: false,
            released: Arc::default(),
        };
        let (rec, events) = record(&mic, Duration::from_millis(50));
        assert!(rec.samples.is_empty());
        assert!(events.is_empty());
    }

    #[test]
    fn wav_file_at_44k_stereo() {
        let dir = std::env::temp_dir().join(format!("eng-wav-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("tone.wav");
        let spec = hound::WavSpec {
            channels: 2,
            sample_rate: 44_100,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut w = hound::WavWriter::create(&path, spec).unwrap();
        for i in 0..44_100 / 2 {
            let x = (0.5 * (TAU * 440.0 * i as f32 / 44_100.0).sin() * 32767.0) as i16;
            w.write_sample(x).unwrap();
            w.write_sample(-x).unwrap(); // the channels cancel out
        }
        w.finalize().unwrap();
        let source = FileSource::from_wav(&path)
            .unwrap()
            .at_end(AtEnd::Stop)
            .pace(Pace::Fast);
        let (rec, _) = record(&source, Duration::from_millis(200));
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(rec.samples.len(), 8000);
        assert!(rec.samples.iter().all(|&s| s.abs() <= 1));
    }

    #[test]
    fn named_device_falls_back() {
        let source = FileSource::new("test", vec![0.1; 1600], 16_000)
            .at_end(AtEnd::Stop)
            .pace(Pace::Fast);
        let capture = start(
            &source,
            &DeviceChoice::Named("USB mic".into()),
            &options(),
            |_| {},
        )
        .unwrap();
        assert!(capture.info().fallback);
        let rec = capture.finish().unwrap();
        assert!(rec.info.fallback);
        let capture = start(
            &source,
            &DeviceChoice::Named("test".into()),
            &options(),
            |_| {},
        )
        .unwrap();
        assert!(!capture.info().fallback);
    }

    #[test]
    fn recorded_ms_grows_in_real_time() {
        let source = FileSource::new("test", vec![], 16_000).at_end(AtEnd::Silence);
        let started = Instant::now();
        let capture = start(&source, &DeviceChoice::System, &options(), |_| {}).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        let early = capture.recorded_ms();
        std::thread::sleep(Duration::from_millis(300));
        let later = capture.recorded_ms();
        let elapsed = started.elapsed().as_millis() as u64;
        // Never ahead of the clock (plus one resampler chunk), and moving.
        assert!(later > early, "{early} then {later}");
        assert!(
            later <= elapsed + 100,
            "recorded {later} ms in {elapsed} ms"
        );
        let rec = capture.finish().unwrap();
        assert!(rec.duration_ms() >= later);
    }

    /// Finishes on another thread; `None` when it takes longer than `limit` (it hangs).
    /// Finishes `capture`, up to `HANG`.
    fn finish_hang(capture: Capture) -> Result<Recording, AudioError> {
        crate::hang::within("the finish", move || capture.finish())
    }

    /// Runs `stop` (a finish or a cancel of a capture from `source`) on another thread and returns what it
    /// returns, failing if `source` sends more than four ring buffers of audio meanwhile. After a stop the worker
    /// drains at most the one ring buffer it holds, and how long that takes depends on the machine (seconds
    /// under heavy load). A worker that missed the stop would keep draining a source faster than itself for
    /// ever, so the test counts the audio it takes, not the time. A stop still running after a minute fails too:
    /// it is stuck, not slow.
    fn stops_without_draining_on<T: Send + 'static>(
        source: &FileSource,
        stop: impl FnOnce() -> T + Send + 'static,
    ) -> T {
        let (tx, rx) = mpsc::channel();
        let before = Arc::new(AtomicU64::new(u64::MAX));
        let at_stop = Arc::clone(&before);
        let probe = source.clone();
        std::thread::spawn(move || {
            at_stop.store(probe.sent() as u64, Ordering::Release);
            let _ = tx.send(stop());
        });
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            assert!(Instant::now() < deadline, "the stop never returned");
            match rx.recv_timeout(Duration::from_millis(10)) {
                Ok(done) => return done,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let before = before.load(Ordering::Acquire);
                    let since = (source.sent() as u64).saturating_sub(before);
                    assert!(
                        since <= 4 * RING as u64,
                        "the source sent {since} samples after the stop; the worker missed it"
                    );
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => panic!("the stop panicked"),
            }
        }
    }

    #[test]
    fn a_late_first_audio_is_not_a_stall() {
        // A Bluetooth headset switching profile, or a source waking from suspend: the stall watch starts with
        // the first audio.
        let source =
            FileSource::new("test", vec![], 16_000).first_audio_after(Duration::from_millis(300));
        let mut o = options();
        o.stall = Duration::from_millis(100);
        let (rec, events) = record_with(&source, &o, Duration::from_millis(600));
        assert!(!rec.mic_lost);
        assert!(!events.contains(&CaptureEvent::Lost), "{events:?}");
        assert!(events.contains(&CaptureEvent::Audio));
        assert!(rec.samples.len() > 1600, "{}", rec.samples.len());
    }

    #[test]
    fn a_stall_after_the_first_audio_still_counts() {
        let source = FileSource::new("test", vec![0.1; 1600], 16_000)
            .at_end(AtEnd::Stop)
            .first_audio_after(Duration::from_millis(300));
        let mut o = options();
        o.stall = Duration::from_millis(100);
        let (rec, events) = record_with(&source, &o, Duration::from_millis(800));
        assert!(rec.mic_lost);
        assert_eq!(
            events.iter().filter(|e| **e == CaptureEvent::Lost).count(),
            1
        );
    }

    #[test]
    fn no_first_audio_fails_and_releases_the_device() {
        let source =
            FileSource::new("test", vec![], 16_000).first_audio_after(Duration::from_secs(30));
        let mut o = options();
        o.first_audio = Duration::from_millis(200);
        let (tx, rx) = mpsc::channel();
        let capture = start(&source, &DeviceChoice::System, &o, move |e| {
            let _ = tx.send(e);
        })
        .unwrap();
        let failed = rx.recv_timeout(crate::hang::HANG).expect("an event");
        assert_eq!(failed, CaptureEvent::Failed(Failure::NoAudio));
        assert!(Failure::NoAudio.detail("USB mic").contains("sent no audio"));
        let finished = finish_hang(capture);
        assert!(matches!(finished, Err(AudioError::Open { .. })));
    }

    #[test]
    fn audio_much_faster_than_real_time_fails() {
        // ALSA's null device: zeros as fast as they are taken.
        let source = FileSource::new("null", vec![], 48_000).pace(Pace::Flood);
        let (tx, rx) = mpsc::channel();
        let capture = start(&source, &DeviceChoice::System, &options(), move |e| {
            let _ = tx.send(e);
        })
        .unwrap();
        let failed = crate::hang::within("the capture", move || {
            rx.iter()
                .find(|e| matches!(e, CaptureEvent::Failed(_) | CaptureEvent::Full))
        });
        assert_eq!(failed, Some(CaptureEvent::Failed(Failure::TooFast)));
        assert!(Failure::TooFast.detail("null").starts_with("null"));
        let finished = finish_hang(capture);
        assert!(matches!(finished, Err(AudioError::Open { .. })));
    }

    #[test]
    fn running_ahead_later_on_stops_the_recording_and_keeps_its_audio() {
        // Past the first seconds, a device whose clock runs fast (rather than `null`) never loses a dictation.
        let source = FileSource::new("drifting", vec![], 48_000).pace(Pace::Flood);
        let mut o = options();
        o.pace_window = Duration::ZERO;
        let (tx, rx) = mpsc::channel();
        let capture = start(&source, &DeviceChoice::System, &o, move |e| {
            let _ = tx.send(e);
        })
        .unwrap();
        let ended = rx
            .iter()
            .find(|e| matches!(e, CaptureEvent::Failed(_) | CaptureEvent::Full));
        assert_eq!(ended, Some(CaptureEvent::Full));
        let rec = stops_without_draining_on(&source, move || capture.finish()).unwrap();
        assert!(rec.full && !rec.samples.is_empty());
    }

    #[test]
    fn finish_returns_while_audio_arrives_faster_than_it_drains() {
        let source = FileSource::new("null", vec![], 48_000).pace(Pace::Flood);
        let mut o = options();
        o.max_ahead = Duration::MAX;
        let capture = start(&source, &DeviceChoice::System, &o, |_| {}).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        let rec = stops_without_draining_on(&source, move || capture.finish()).unwrap();
        assert!(!rec.samples.is_empty());
        // A cancel, the same with the audio dropped.
        let capture = start(&source, &DeviceChoice::System, &o, |_| {}).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        stops_without_draining_on(&source, move || drop(capture));
    }

    #[test]
    fn file_lost_at_end() {
        let source = FileSource::new("test", vec![0.0; 3200], 16_000)
            .at_end(AtEnd::Lost)
            .pace(Pace::Fast);
        let (rec, events) = record(&source, Duration::from_millis(100));
        assert!(rec.mic_lost);
        assert!(events.contains(&CaptureEvent::Lost));
        assert_eq!(rec.samples.len(), 3200);
    }

    #[test]
    fn file_end_waits_for_its_gate() {
        // `until`: after the samples, silence until the gate exists; then the end (here: lost).
        let dir = tempfile::tempdir().unwrap();
        let gate = dir.path().join("lost");
        let source = FileSource::new("test", vec![0.0; 3200], 16_000)
            .at_end(AtEnd::Lost)
            .end_until(Some(gate.clone()))
            .pace(Pace::Fast);
        let (rec, events) = record(&source, Duration::from_millis(100));
        assert!(!rec.mic_lost, "held while the gate is shut");
        assert!(!events.contains(&CaptureEvent::Lost));
        assert!(rec.samples.len() >= 3200);
        std::fs::write(&gate, "").unwrap();
        let (rec, events) = record(&source, Duration::from_millis(100));
        assert!(rec.mic_lost, "lost once it is open");
        assert!(events.contains(&CaptureEvent::Lost));
    }

    #[test]
    fn a_hold_keeps_the_meter_still_without_a_stall() {
        // `holds`: at 300 ms the file pauses until its gate exists. The capture must see no stall however long it
        // lasts, the meter no new level, and after it the audio goes on where it paused.
        let dir = tempfile::tempdir().unwrap();
        let gate = dir.path().join("speak");
        let tone = |amp: f32, n: usize| {
            (0..n).map(move |i| (i as f32 * 440.0 * TAU / 16_000.0).sin() * amp)
        };
        let samples: Vec<f32> = tone(0.5, 8000).chain(tone(0.05, 8000)).collect();
        // timing: where in the file the hold is, not a limit
        let hold_at = Duration::from_millis(300);
        let source = FileSource::new("test", samples, 16_000).holds(vec![(hold_at, gate.clone())]);
        let mut o = options();
        // timing: the stall time, which this test is about
        o.stall = Duration::from_millis(200);
        let (tx, rx) = mpsc::channel();
        let capture = start(&source, &DeviceChoice::System, &o, move |e| {
            let _ = tx.send(e);
        })
        .unwrap();
        let marker = crate::audio::test_source::held_marker(&gate);
        assert!(
            crate::hang::wait(|| marker.exists()),
            "the hold was never reached"
        );
        // timing: three stall times, which this test is about: unheld, they would bring Lost and 6 more levels
        std::thread::sleep(o.stall * 3);
        let held: Vec<CaptureEvent> = rx.try_iter().collect();
        assert!(
            !held.contains(&CaptureEvent::Lost),
            "a hold is no stall: {held:?}"
        );
        // The 300 ms before the hold make at most 3 levels; none come while it lasts.
        assert!(
            levels(&held).len() <= 3,
            "the meter moved during the hold: {held:?}"
        );
        std::fs::write(&gate, "").unwrap();
        let mut after = Vec::new();
        assert!(
            crate::hang::wait(|| {
                after.extend(rx.try_iter());
                !levels(&after).is_empty()
            }),
            "the audio did not go on after the hold"
        );
        let recording = capture.finish().unwrap();
        assert!(!recording.mic_lost);
    }
}
