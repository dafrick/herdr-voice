//! The capture worker: drains the ring buffer, resamples to 16 kHz, publishes levels and keeps the recording.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread::JoinHandle;
use std::time::Duration;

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

/// What capture reports while it runs, from the capture worker thread.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum CaptureEvent {
    /// The first audio arrived: the session can move from `starting` to `recording`. Sent once.
    Audio,
    /// The input levels of the last eight 100 ms windows, oldest first (`event.level`), 10 times a second.
    Level([f32; LEVELS]),
    /// The device went away. Capture keeps what it has; finish the session as usual with note `mic_lost`. Sent once.
    Lost,
}

/// A finished recording: 16 kHz mono 16-bit samples, in memory only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recording {
    /// The samples at [`SAMPLE_RATE`].
    pub samples: Vec<i16>,
    /// What was recorded from.
    pub info: InputInfo,
    /// Whether the device went away during the recording.
    pub mic_lost: bool,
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
    guard: Option<Box<dyn Send>>,
    stop: Arc<std::sync::atomic::AtomicBool>,
    recorded: Arc<AtomicU64>,
    worker: Option<JoinHandle<Result<Worker, String>>>,
}

/// Opens `choice` on `source` and starts capturing. `on_event` runs on the capture worker thread; keep it short
/// (send to a channel).
pub fn start(
    source: &dyn AudioSource,
    choice: &DeviceChoice,
    on_event: impl FnMut(CaptureEvent) + Send + 'static,
) -> Result<Capture, AudioError> {
    let (producer, consumer) = HeapRb::<f32>::new(RING).split();
    let shared = Arc::new(SinkShared::default());
    let opened = source.open(choice, FrameSink::new(producer, Arc::clone(&shared)))?;
    let resampler =
        StreamResampler::new(opened.info.sample_rate).map_err(|message| AudioError::Open {
            device: opened.info.device.clone(),
            message,
        })?;
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let recorded = Arc::new(AtomicU64::new(0));
    let worker = Worker {
        consumer,
        shared,
        resampler: Some(resampler),
        meter: LevelMeter::default(),
        samples: Vec::new(),
        scratch: Vec::new(),
        heard: false,
        lost_sent: false,
        recorded: Arc::clone(&recorded),
        on_event: Box::new(on_event),
    };
    let stop_flag = Arc::clone(&stop);
    let handle = std::thread::Builder::new()
        .name("earful-capture".into())
        .spawn(move || worker.run(&stop_flag))
        .map_err(|e| AudioError::Open {
            device: opened.info.device.clone(),
            message: e.to_string(),
        })?;
    Ok(Capture {
        info: opened.info,
        guard: Some(opened.guard),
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
        let worker = self.stop_worker();
        let device = self.info.device.clone();
        let worker = worker.map_err(|message| AudioError::Open { device, message })?;
        let mic_lost = worker.shared.lost.load(Ordering::Acquire);
        Ok(Recording {
            samples: worker.samples,
            info: self.info.clone(),
            mic_lost,
        })
    }

    /// Releases the device first, so no more audio arrives, then lets the worker drain and stop.
    fn stop_worker(&mut self) -> Result<Worker, String> {
        drop(self.guard.take());
        self.stop.store(true, Ordering::Release);
        match self.worker.take() {
            Some(h) => h
                .join()
                .unwrap_or_else(|_| Err("the capture worker panicked".into())),
            None => Err("capture already stopped".into()),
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
    consumer: ringbuf::HeapCons<f32>,
    shared: Arc<SinkShared>,
    resampler: Option<StreamResampler>,
    meter: LevelMeter,
    samples: Vec<i16>,
    scratch: Vec<f32>,
    heard: bool,
    lost_sent: bool,
    recorded: Arc<AtomicU64>,
    on_event: Box<dyn FnMut(CaptureEvent) + Send>,
}

impl Worker {
    fn run(mut self, stop: &std::sync::atomic::AtomicBool) -> Result<Self, String> {
        let mut buf = vec![0.0f32; 4096];
        loop {
            // Read the flag before draining, so a stop after the guard was dropped still drains everything.
            let stopping = stop.load(Ordering::Acquire);
            loop {
                let n = self.consumer.pop_slice(&mut buf);
                if n == 0 {
                    break;
                }
                if !self.heard {
                    self.heard = true;
                    (self.on_event)(CaptureEvent::Audio);
                }
                self.process(&buf[..n])?;
            }
            if !self.lost_sent && self.shared.lost.load(Ordering::Acquire) {
                self.lost_sent = true;
                (self.on_event)(CaptureEvent::Lost);
            }
            if stopping {
                break;
            }
            std::thread::sleep(POLL);
        }
        if let Some(r) = self.resampler.take() {
            let mut tail = std::mem::take(&mut self.scratch);
            tail.clear();
            r.finish(&mut tail)?;
            self.keep(&tail);
        }
        Ok(self)
    }

    fn process(&mut self, input: &[f32]) -> Result<(), String> {
        let mut out = std::mem::take(&mut self.scratch);
        out.clear();
        if let Some(r) = &mut self.resampler {
            r.push(input, &mut out)?;
        }
        let on_event = &mut self.on_event;
        self.meter
            .push(&out, |levels| on_event(CaptureEvent::Level(levels)));
        self.keep(&out);
        self.scratch = out;
        Ok(())
    }

    fn keep(&mut self, samples: &[f32]) {
        self.samples
            .extend(samples.iter().map(|&s| convert::to_i16(s)));
        self.recorded
            .store(self.samples.len() as u64, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::level::level;
    use crate::audio::{AtEnd, FileSource, OpenInput, Pace};
    use earful_proto::types::Device;
    use std::f32::consts::TAU;
    use std::sync::atomic::AtomicBool;
    use std::sync::mpsc;

    /// A fake microphone: interleaved i16 stereo at 48 kHz, pushed through the same path as the cpal callback,
    /// in blocks the size ALSA uses.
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

    fn record(source: &dyn AudioSource, wait: Duration) -> (Recording, Vec<CaptureEvent>) {
        let (tx, rx) = mpsc::channel();
        let capture = start(source, &DeviceChoice::System, move |e| {
            let _ = tx.send(e);
        })
        .unwrap();
        std::thread::sleep(wait);
        let recording = capture.finish().unwrap();
        (recording, rx.try_iter().collect())
    }

    #[test]
    fn fake_mic_is_resampled_and_metered() {
        let released = Arc::new(AtomicBool::new(false));
        let mic = FakeMic {
            seconds: 1.0,
            lose_at_end: false,
            released: Arc::clone(&released),
        };
        let (rec, events) = record(&mic, Duration::from_millis(300));
        assert!(released.load(Ordering::SeqCst), "the device is released");
        assert_eq!(rec.samples.len(), 16_000);
        assert_eq!(rec.duration_ms(), 1000);
        assert!(!rec.mic_lost);
        assert_eq!(rec.info.device, "fake");

        // The 500 Hz sine survives at 16 kHz.
        let f = rec.to_f32();
        let rms = crate::audio::level::rms(&f[800..15_200]);
        assert!(
            (rms - 0.25 * std::f32::consts::FRAC_1_SQRT_2).abs() < 0.01,
            "rms {rms}"
        );

        assert_eq!(events.first(), Some(&CaptureEvent::Audio));
        let levels: Vec<[f32; LEVELS]> = events
            .iter()
            .filter_map(|e| {
                if let CaptureEvent::Level(l) = e {
                    Some(*l)
                } else {
                    None
                }
            })
            .collect();
        // One series per 100 ms of audio; the resampler's last chunk is only flushed at the stop, unmetered.
        assert!(
            (9..=10).contains(&levels.len()),
            "{} level series",
            levels.len()
        );
        let expected = level(0.25 * std::f32::consts::FRAC_1_SQRT_2);
        let last = levels.last().unwrap();
        assert!(
            last.iter().skip(1).all(|&l| (l - expected).abs() < 0.02),
            "{last:?} vs {expected}"
        );
        // The first series starts with seven empty windows.
        assert_eq!(&levels[0][..7], &[0.0; 7]);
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
    fn cancel_releases_the_device() {
        let released = Arc::new(AtomicBool::new(false));
        let mic = FakeMic {
            seconds: 0.2,
            lose_at_end: false,
            released: Arc::clone(&released),
        };
        let capture = start(&mic, &DeviceChoice::System, |_| {}).unwrap();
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
        let capture = start(&source, &DeviceChoice::Named("USB mic".into()), |_| {}).unwrap();
        assert!(capture.info().fallback);
        let rec = capture.finish().unwrap();
        assert!(rec.info.fallback);
        let capture = start(&source, &DeviceChoice::Named("test".into()), |_| {}).unwrap();
        assert!(!capture.info().fallback);
    }

    #[test]
    fn real_time_pace_and_recorded_ms() {
        let source = FileSource::new("test", vec![0.0; 1600], 16_000).at_end(AtEnd::Silence);
        let capture = start(&source, &DeviceChoice::System, |_| {}).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        let ms = capture.recorded_ms();
        assert!((200..=400).contains(&ms), "recorded {ms} ms in 300 ms");
        let rec = capture.finish().unwrap();
        assert!(rec.duration_ms() >= ms);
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
}
