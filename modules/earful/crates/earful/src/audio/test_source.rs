//! Audio sources for tests and test mode (ADR 0021): a WAV file or silence instead of the microphone.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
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
    /// As fast as the capture worker takes it, silence included and forever, as ALSA's `null` device does.
    Flood,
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
    repeat: bool,
    first_audio_after: Duration,
    /// A gate: after the last sample, silence until this file exists, then `at_end` (test scripts' `audio.until`).
    end_until: Option<std::path::PathBuf>,
    /// Pauses, by the sample they start at, each until its gate exists (test scripts' `audio.holds`); sorted.
    holds: Arc<[(usize, std::path::PathBuf)]>,
    /// Samples sent to the capture so far, shared by its clones.
    sent: Arc<AtomicUsize>,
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
            repeat: false,
            first_audio_after: Duration::ZERO,
            end_until: None,
            holds: Arc::new([]),
            sent: Arc::default(),
        }
    }

    /// How many samples it has sent to the capture so far.
    #[cfg(test)]
    pub(crate) fn sent(&self) -> usize {
        self.sent.load(Ordering::Relaxed)
    }

    /// Plays the samples over and over instead of ending (a steady tone).
    fn repeating(mut self) -> Self {
        self.repeat = true;
        self
    }

    /// Reads a WAV file (any integer or float format, any channel count; mixed down to mono).
    pub fn from_wav(path: &Path) -> Result<Self, String> {
        let (samples, rate) = read_wav(path)?;
        Ok(Self::new(format!("file:{}", path.display()), samples, rate))
    }

    /// Gives the device a name (`devices.list`, `Session.device`) other than its file's.
    pub fn named(mut self, name: impl Into<String>) -> Self {
        self.name = name.into();
        self
    }

    /// Sets what happens after the last sample (default: silence).
    pub fn at_end(mut self, at_end: AtEnd) -> Self {
        self.at_end = at_end;
        self
    }

    /// Holds the end (`at_end`) until `gate` exists, with silence meanwhile (at most [`crate::transcribe::script::GATE_MAX`]).
    pub fn end_until(mut self, gate: Option<std::path::PathBuf>) -> Self {
        self.end_until = gate;
        self
    }

    /// Pauses the audio `at` into the file until each gate exists (at most [`crate::transcribe::script::GATE_MAX`]),
    /// so the level meter holds still for a screenshot: see [`FileSource::hold`].
    pub fn holds(mut self, holds: Vec<(Duration, std::path::PathBuf)>) -> Self {
        let rate = f64::from(self.sample_rate);
        let mut at: Vec<(usize, std::path::PathBuf)> = holds
            .into_iter()
            .map(|(t, gate)| ((t.as_secs_f64() * rate).round() as usize, gate))
            .collect();
        at.sort_by_key(|(n, _)| *n);
        self.holds = at.into();
        self
    }

    /// Sets the pace (default: real time).
    pub fn pace(mut self, pace: Pace) -> Self {
        self.pace = pace;
        self
    }

    /// Opens at once but sends its first audio only after `delay`, as a Bluetooth headset switching profile or a
    /// sound server waking from suspend does (default: at once).
    pub fn first_audio_after(mut self, delay: Duration) -> Self {
        self.first_audio_after = delay;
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

    /// Sends its first audio only after `delay` ([`FileSource::first_audio_after`]).
    pub fn first_audio_after(self, delay: Duration) -> Self {
        Self(self.0.first_audio_after(delay))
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

/// A microphone that takes `delay` to open, as a slow device or a busy sound server does: the dictation stays
/// `starting` that long.
pub struct SlowSource {
    inner: Box<dyn AudioSource>,
    delay: Duration,
    gate: Option<std::path::PathBuf>,
}

impl SlowSource {
    /// `inner`, opening only after `delay`.
    pub fn new(inner: Box<dyn AudioSource>, delay: Duration) -> Self {
        Self {
            inner,
            delay,
            gate: None,
        }
    }

    /// Also waits, after the delay, until `gate` exists (test scripts' `open_until`).
    pub fn gated(mut self, gate: Option<std::path::PathBuf>) -> Self {
        self.gate = gate;
        self
    }
}

impl AudioSource for SlowSource {
    fn devices(&self) -> Result<Vec<Device>, AudioError> {
        self.inner.devices()
    }

    fn open(&self, choice: &DeviceChoice, sink: FrameSink) -> Result<OpenInput, AudioError> {
        std::thread::sleep(self.delay);
        if let Some(gate) = &self.gate {
            crate::transcribe::script::wait_for_gate(gate, || false);
        }
        self.inner.open(choice, sink)
    }
}

/// One input device of a test script: a steady tone at a level of the meter's scale (0 is silence).
#[derive(Debug, Clone, PartialEq)]
pub struct ScriptedDevice {
    /// Its name, as `devices.list` shows it.
    pub name: String,
    /// Whether it is the system's default input.
    pub default: bool,
    /// Its level, 0 to 1 on the scale of `event.level`.
    pub level: f32,
}

impl ScriptedDevice {
    /// One second of a 440 Hz tone whose 100 ms level is `level` (44 whole cycles per window, so every window
    /// has the same RMS).
    fn tone(&self) -> Vec<f32> {
        if self.level <= 0.0 {
            return vec![0.0; super::SAMPLE_RATE as usize];
        }
        // level = (dBFS + 60) / 60, so RMS = 10^(3 (level - 1)); a sine's peak is RMS · √2.
        let rms = 10f32.powf(3.0 * (self.level.min(1.0) - 1.0));
        let peak = (rms * std::f32::consts::SQRT_2).min(1.0);
        (0..super::SAMPLE_RATE)
            .map(|i| {
                (i as f32 * 440.0 * std::f32::consts::TAU / super::SAMPLE_RATE as f32).sin() * peak
            })
            .collect()
    }
}

/// Several input devices, each a steady tone (test scripts' `devices`): a dictation records from the one the
/// config names, or the default, and a device test hears each at its own level.
#[derive(Debug, Clone)]
pub struct ScriptedDevices {
    devices: Vec<ScriptedDevice>,
    first_audio_after: Duration,
}

impl ScriptedDevices {
    /// The devices; the first marked `default` is the default, else the first.
    pub fn new(devices: Vec<ScriptedDevice>) -> Self {
        Self {
            devices,
            first_audio_after: Duration::ZERO,
        }
    }

    /// Each device sends its first audio only after `delay` ([`FileSource::first_audio_after`]).
    pub fn first_audio_after(mut self, delay: Duration) -> Self {
        self.first_audio_after = delay;
        self
    }

    fn default_index(&self) -> Option<usize> {
        self.devices
            .iter()
            .position(|d| d.default)
            .or((!self.devices.is_empty()).then_some(0))
    }
}

impl AudioSource for ScriptedDevices {
    fn devices(&self) -> Result<Vec<Device>, AudioError> {
        let default = self.default_index();
        Ok(self
            .devices
            .iter()
            .enumerate()
            .map(|(i, d)| Device {
                name: d.name.clone(),
                default: Some(i) == default,
            })
            .collect())
    }

    fn open(&self, choice: &DeviceChoice, sink: FrameSink) -> Result<OpenInput, AudioError> {
        let named = match choice {
            DeviceChoice::Named(name) => self.devices.iter().position(|d| d.name == *name),
            DeviceChoice::System => None,
        };
        let device = &self.devices[named.or(self.default_index()).ok_or(AudioError::NoDevice)?];
        // The file source marks a fallback when the name asked for is not its own.
        FileSource::new(device.name.clone(), device.tone(), super::SAMPLE_RATE)
            .repeating()
            .first_audio_after(self.first_audio_after)
            .open(choice, sink)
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

/// The file a source creates when it reaches a hold whose gate is `gate`: `<gate>.held`.
pub fn held_marker(gate: &std::path::Path) -> std::path::PathBuf {
    let mut name = gate.as_os_str().to_owned();
    name.push(".held");
    name.into()
}

/// How often a held source sends one sample: well within the capture's stall time, and so seldom that no 100 ms
/// level window fills while a test takes its screenshot.
pub const HOLD_TRICKLE: Duration = Duration::from_millis(100);

impl FileSource {
    /// A hold: creates [`held_marker`], then, until `gate` exists (at most [`crate::transcribe::script::GATE_MAX`])
    /// or the source stops, sends the file's next sample every [`HOLD_TRICKLE`] instead of real-time audio. The
    /// capture sees a live device, so it reports no stall, but no new level window fills, so the meter holds still;
    /// and the audio is the file's own, in order, so what follows is the same however long the hold lasts.
    /// Returns how long it held.
    fn hold(
        &self,
        sink: &mut FrameSink,
        stop: &AtomicBool,
        gate: &std::path::Path,
        sent: &mut usize,
    ) -> Duration {
        let start = Instant::now();
        let deadline = start + crate::transcribe::script::GATE_MAX;
        if let Err(e) = std::fs::write(held_marker(gate), b"") {
            eprintln!(
                "earful: test mode: cannot mark the hold at {}: {e}",
                gate.display()
            );
        }
        let mut next = start;
        while !gate.exists() && Instant::now() < deadline && !stop.load(Ordering::Acquire) {
            if Instant::now() >= next {
                let sample = self.samples.get(*sent).copied().unwrap_or(0.0);
                sink.push(&[sample]);
                *sent += 1;
                self.sent.fetch_add(1, Ordering::Relaxed);
                next += HOLD_TRICKLE;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        start.elapsed()
    }

    fn feed(&self, sink: &mut FrameSink, stop: &AtomicBool) {
        let block = (self.sample_rate as usize / 100).max(1); // 10 ms
        let mut sent = 0usize;
        let silence = vec![0.0f32; block];
        let first = Instant::now() + self.first_audio_after;
        while Instant::now() < first {
            if stop.load(Ordering::Acquire) {
                return;
            }
            std::thread::sleep(
                Duration::from_millis(5).min(first.saturating_duration_since(Instant::now())),
            );
        }
        let started = Instant::now();
        // Time spent in holds, which the real-time pace leaves out.
        let mut paused = Duration::ZERO;
        let mut holds = self.holds.iter().peekable();
        let gate_deadline = Instant::now() + crate::transcribe::script::GATE_MAX;
        let gate_shut = || {
            self.end_until
                .as_ref()
                .is_some_and(|g| !g.exists() && Instant::now() < gate_deadline)
        };
        while !stop.load(Ordering::Acquire) {
            if let Some((at, gate)) = holds.peek()
                && sent >= *at
            {
                paused += self.hold(sink, stop, gate, &mut sent);
                holds.next();
                continue;
            }
            // A chunk ends where the next hold starts, so the hold starts at its very sample.
            let end = holds
                .peek()
                .map_or(usize::MAX, |(at, _)| *at)
                .min(sent + block);
            let chunk: &[f32] = if self.repeat && !self.samples.is_empty() {
                let at = sent % self.samples.len();
                &self.samples[at..(at + block).min(self.samples.len())]
            } else if sent < self.samples.len() {
                &self.samples[sent..end.min(self.samples.len())]
            } else if gate_shut() {
                // The end waits for its gate: silence meanwhile, never faster than real time.
                if self.pace != Pace::RealTime {
                    std::thread::sleep(Duration::from_millis(10));
                }
                &silence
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
                    self.sent.fetch_add(chunk.len(), Ordering::Relaxed);
                    let due = started
                        + paused
                        + Duration::from_secs_f64(sent as f64 / f64::from(self.sample_rate));
                    std::thread::sleep(due.saturating_duration_since(Instant::now()));
                }
                Pace::Fast | Pace::Flood => {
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
                    self.sent.fetch_add(chunk.len(), Ordering::Relaxed);
                    if self.pace == Pace::Fast
                        && self.at_end == AtEnd::Silence
                        && sent > self.samples.len()
                    {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                }
            }
        }
    }
}
