//! Audio sources for tests and test mode (ADR 0018): a WAV file or silence instead of the microphone.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use earful_proto::types::Device;

use super::{AudioError, AudioSource, DeviceChoice, FrameSink, InputInfo, OpenInput};

/// How fast a test source delivers its audio.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pace {
    /// In real time, 10 ms at a time, as a microphone would (test mode).
    RealTime,
    /// As fast as the capture worker takes it (unit tests).
    Fast,
}

/// What a file source does after the last sample.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AtEnd {
    /// Keep delivering silence in real time, as a microphone in a quiet room does.
    Silence,
    /// Deliver nothing more, as a device that goes quiet without an error; capture reports it lost after its
    /// stall time.
    Stop,
    /// Report the device as lost, as an unplugged microphone does (note `mic_lost`).
    Lost,
}

/// Audio from samples in memory, usually read from a WAV file.
#[derive(Debug, Clone)]
pub struct FileSource {
    name: String,
    samples: Arc<[f32]>,
    sample_rate: u32,
    at_end: AtEnd,
    pace: Pace,
}

impl FileSource {
    /// A source for mono `samples` at `sample_rate`.
    pub fn new(name: impl Into<String>, samples: Vec<f32>, sample_rate: u32) -> Self {
        Self {
            name: name.into(),
            samples: samples.into(),
            sample_rate,
            at_end: AtEnd::Silence,
            pace: Pace::RealTime,
        }
    }

    /// Reads a WAV file (any integer or float format, any channel count; mixed down to mono).
    pub fn from_wav(path: &Path) -> Result<Self, String> {
        let (samples, rate) = read_wav(path)?;
        Ok(Self::new(format!("file:{}", path.display()), samples, rate))
    }

    /// Sets what happens after the last sample (default: silence).
    pub fn at_end(mut self, at_end: AtEnd) -> Self {
        self.at_end = at_end;
        self
    }

    /// Sets the pace (default: real time).
    pub fn pace(mut self, pace: Pace) -> Self {
        self.pace = pace;
        self
    }
}

/// Reads a WAV file as mono f32 and its sample rate.
pub fn read_wav(path: &Path) -> Result<(Vec<f32>, u32), String> {
    let mut reader =
        hound::WavReader::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let spec = reader.spec();
    let channels = usize::from(spec.channels);
    let mut mono = Vec::new();
    let push = |b: &[f32]| mono.extend_from_slice(b);
    let err = |e: hound::Error| format!("{}: {e}", path.display());
    match (spec.sample_format, spec.bits_per_sample) {
        (hound::SampleFormat::Float, 32) => {
            let s: Vec<f32> = reader
                .samples::<f32>()
                .collect::<Result<_, _>>()
                .map_err(err)?;
            super::convert::downmix(&s, channels, push);
        }
        (hound::SampleFormat::Int, 8) => {
            let s: Vec<i8> = reader
                .samples::<i8>()
                .collect::<Result<_, _>>()
                .map_err(err)?;
            super::convert::downmix(&s, channels, push);
        }
        (hound::SampleFormat::Int, 16) => {
            let s: Vec<i16> = reader
                .samples::<i16>()
                .collect::<Result<_, _>>()
                .map_err(err)?;
            super::convert::downmix(&s, channels, push);
        }
        (hound::SampleFormat::Int, bits @ (24 | 32)) => {
            // hound gives 24-bit samples in the low bits of an i32; shift them up to full scale.
            let shift = 32 - u32::from(bits);
            let s: Vec<i32> = reader
                .samples::<i32>()
                .map(|r| r.map(|x| x << shift))
                .collect::<Result<_, _>>()
                .map_err(err)?;
            super::convert::downmix(&s, channels, push);
        }
        (format, bits) => {
            return Err(format!(
                "{}: unsupported WAV format {format:?} {bits}-bit",
                path.display()
            ));
        }
    }
    Ok((mono, spec.sample_rate))
}

/// Silence in real time, as a microphone in a quiet room.
#[derive(Debug, Clone)]
pub struct SilenceSource(FileSource);

impl SilenceSource {
    /// Silence at 16 kHz.
    pub fn new() -> Self {
        Self(FileSource::new("silence", Vec::new(), super::SAMPLE_RATE))
    }
}

impl Default for SilenceSource {
    fn default() -> Self {
        Self::new()
    }
}

impl AudioSource for SilenceSource {
    fn devices(&self) -> Result<Vec<Device>, AudioError> {
        self.0.devices()
    }

    fn open(&self, choice: &DeviceChoice, sink: FrameSink) -> Result<OpenInput, AudioError> {
        self.0.open(choice, sink)
    }
}

/// A machine without any input device: opening fails as `error_no_mic`.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoDeviceSource;

impl AudioSource for NoDeviceSource {
    fn devices(&self) -> Result<Vec<Device>, AudioError> {
        Ok(Vec::new())
    }

    fn open(&self, _choice: &DeviceChoice, _sink: FrameSink) -> Result<OpenInput, AudioError> {
        Err(AudioError::NoDevice)
    }
}

/// An input device that exists but cannot be opened (busy, no permission): opening fails as `error_mic`.
#[derive(Debug, Clone)]
pub struct UnavailableSource {
    name: String,
}

impl UnavailableSource {
    /// A device called `name` that fails to open.
    pub fn new(name: impl Into<String>) -> Self {
        Self { name: name.into() }
    }
}

impl AudioSource for UnavailableSource {
    fn devices(&self) -> Result<Vec<Device>, AudioError> {
        Ok(vec![Device {
            name: self.name.clone(),
            default: true,
        }])
    }

    fn open(&self, _choice: &DeviceChoice, _sink: FrameSink) -> Result<OpenInput, AudioError> {
        Err(AudioError::Open {
            device: self.name.clone(),
            message: "the device is busy".into(),
        })
    }
}

struct StopOnDrop {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Drop for StopOnDrop {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl AudioSource for FileSource {
    fn devices(&self) -> Result<Vec<Device>, AudioError> {
        Ok(vec![Device {
            name: self.name.clone(),
            default: true,
        }])
    }

    fn open(&self, choice: &DeviceChoice, mut sink: FrameSink) -> Result<OpenInput, AudioError> {
        let fallback = matches!(choice, DeviceChoice::Named(n) if *n != self.name);
        let info = InputInfo {
            device: self.name.clone(),
            fallback,
            sample_rate: self.sample_rate,
        };
        let stop = Arc::new(AtomicBool::new(false));
        let me = self.clone();
        let stop_flag = Arc::clone(&stop);
        let thread = std::thread::Builder::new()
            .name("earful-test-audio".into())
            .spawn(move || me.feed(&mut sink, &stop_flag))
            .map_err(|e| AudioError::Open {
                device: self.name.clone(),
                message: e.to_string(),
            })?;
        Ok(OpenInput {
            info,
            guard: Box::new(StopOnDrop {
                stop,
                thread: Some(thread),
            }),
        })
    }
}

impl FileSource {
    fn feed(&self, sink: &mut FrameSink, stop: &AtomicBool) {
        let block = (self.sample_rate as usize / 100).max(1); // 10 ms
        let started = Instant::now();
        let mut sent = 0usize;
        let silence = vec![0.0f32; block];
        while !stop.load(Ordering::Acquire) {
            let chunk: &[f32] = if sent < self.samples.len() {
                &self.samples[sent..(sent + block).min(self.samples.len())]
            } else {
                match self.at_end {
                    AtEnd::Silence => &silence,
                    AtEnd::Stop => return,
                    AtEnd::Lost => {
                        sink.lost();
                        return;
                    }
                }
            };
            match self.pace {
                Pace::RealTime => {
                    sink.push(chunk);
                    sent += chunk.len();
                    let due = started
                        + Duration::from_secs_f64(sent as f64 / f64::from(self.sample_rate));
                    std::thread::sleep(due.saturating_duration_since(Instant::now()));
                }
                Pace::Fast => {
                    // Push all of it, waiting while the ring buffer is full rather than dropping samples.
                    let mut rest = chunk;
                    while !rest.is_empty() && !stop.load(Ordering::Acquire) {
                        let n = sink.push_some(rest);
                        rest = &rest[n..];
                        if !rest.is_empty() {
                            std::thread::sleep(Duration::from_millis(1));
                        }
                    }
                    sent += chunk.len();
                    if self.at_end == AtEnd::Silence && sent > self.samples.len() {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                }
            }
        }
    }
}
