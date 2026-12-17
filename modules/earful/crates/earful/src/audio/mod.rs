//! The `capture` stage (ADR 0015, design 4): an [`AudioSource`] delivers mono samples at the device rate into a
//! lock-free ring buffer; a capture worker thread resamples them to 16 kHz, computes the input levels and keeps the
//! recording in memory as 16-bit samples. Audio is never written to disk (ADR 0013).
//!
//! ```text
//! device callback ──ring buffer──► capture worker ──► Recording (16 kHz i16)
//!   (convert, downmix)               (resample, levels) └─► CaptureEvent::{Audio, Level, Lost}
//! ```

mod capture;
pub mod convert;
mod cpal_source;
pub mod level;
mod monitor;
pub mod resample;
#[cfg(any(test, feature = "test-mode"))]
mod test_source;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use earful_proto::types::Device;
use ringbuf::HeapProd;
use ringbuf::traits::Producer;

pub use capture::{Capture, CaptureEvent, CaptureOptions, FIRST_AUDIO, Failure, Recording, start};
pub use cpal_source::CpalSource;
pub use level::{LEVELS, LevelMeter};
pub use monitor::DeviceTest;
#[cfg(any(test, feature = "test-mode"))]
pub use test_source::{
    AtEnd, FileSource, NoDeviceSource, Pace, ScriptedDevice, ScriptedDevices, SilenceSource,
    SlowSource, UnavailableSource, read_wav,
};

/// The sample rate of everything after capture: what Whisper takes.
pub const SAMPLE_RATE: u32 = 16_000;

/// Which input to record from, as the config's `device` names it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceChoice {
    /// The system's default input, resolved at every start (design 14).
    System,
    /// A device by name; the default is used when it is missing.
    Named(String),
}

impl DeviceChoice {
    /// Reads the config's `device` value: `system` or a device name.
    pub fn from_config(device: &str) -> Self {
        if device == "system" {
            Self::System
        } else {
            Self::Named(device.to_owned())
        }
    }
}

/// Why capture could not start. Maps to outcomes `error_no_mic` and `error_mic`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AudioError {
    /// There is no input device at all (`error_no_mic`).
    NoDevice,
    /// The device exists but cannot be opened or read (`error_mic`, with the device as detail).
    Open {
        /// The device name.
        device: String,
        /// What went wrong, for logs and the outcome's detail; never audio content.
        message: String,
    },
}

impl std::fmt::Display for AudioError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoDevice => f.write_str("no input device"),
            Self::Open { device, message } => write!(f, "cannot record from {device}: {message}"),
        }
    }
}

impl std::error::Error for AudioError {}

/// What a source opened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InputInfo {
    /// The device name, as `devices.list` shows it.
    pub device: String,
    /// Whether the named device was missing and the default was used instead (note `device_fallback`).
    pub fallback: bool,
    /// The rate of the samples the source delivers.
    pub sample_rate: u32,
}

/// An open input; dropping it stops the input and releases the device.
pub struct OpenInput {
    /// What was opened.
    pub info: InputInfo,
    /// Keeps the input running (the cpal stream, a file thread).
    pub guard: Box<dyn Send>,
}

/// A source of microphone audio: the real microphone ([`CpalSource`]) or, in tests and test mode, a WAV file or
/// silence.
pub trait AudioSource: Send + Sync {
    /// The input devices, with which one is the current default.
    fn devices(&self) -> Result<Vec<Device>, AudioError>;

    /// Opens the input and starts delivering mono samples into `sink`, from the source's own thread, until the
    /// returned guard is dropped.
    fn open(&self, choice: &DeviceChoice, sink: FrameSink) -> Result<OpenInput, AudioError>;
}

/// Where a source puts its samples: the producer side of the capture ring buffer. Safe to use on the audio
/// thread: it never blocks or allocates.
pub struct FrameSink {
    producer: HeapProd<f32>,
    shared: Arc<SinkShared>,
}

#[derive(Default)]
pub(crate) struct SinkShared {
    lost: AtomicBool,
    overruns: AtomicU64,
    glitches: AtomicU64,
}

impl FrameSink {
    pub(crate) fn new(producer: HeapProd<f32>, shared: Arc<SinkShared>) -> Self {
        Self { producer, shared }
    }

    /// Adds mono samples. Samples that do not fit (the worker fell behind by seconds) are dropped and counted.
    pub fn push(&mut self, samples: &[f32]) {
        let n = self.producer.push_slice(samples);
        if n < samples.len() {
            self.shared
                .overruns
                .fetch_add((samples.len() - n) as u64, Ordering::Relaxed);
        }
    }

    /// Adds as many samples as fit and returns how many; for sources that can wait (test sources).
    #[cfg(any(test, feature = "test-mode"))]
    pub(crate) fn push_some(&mut self, samples: &[f32]) -> usize {
        self.producer.push_slice(samples)
    }

    /// Adds interleaved samples of any format, mixed down to mono (what the device callback calls).
    pub fn push_interleaved<T>(&mut self, data: &[T], channels: usize)
    where
        T: cpal::Sample,
        f32: cpal::FromSample<T>,
    {
        convert::downmix(data, channels, |block| self.push(block));
    }

    /// Reports that the device went away; capture keeps what it has (note `mic_lost`).
    pub fn lost(&self) {
        self.reporter().lost();
    }

    /// A handle that reports stream errors from another callback (cpal's error callback).
    pub fn reporter(&self) -> StreamReporter {
        StreamReporter(Arc::clone(&self.shared))
    }
}

/// Reports stream errors from any thread, without blocking or allocating.
#[derive(Clone)]
pub struct StreamReporter(Arc<SinkShared>);

impl StreamReporter {
    /// Marks the device as lost; capture keeps what it has (note `mic_lost`).
    pub fn lost(&self) {
        self.0.lost.store(true, Ordering::Release);
    }

    /// Counts an error the stream survives (an xrun, a backend hiccup); the recording reports the count.
    pub fn glitch(&self) {
        self.0.glitches.fetch_add(1, Ordering::Relaxed);
    }
}
