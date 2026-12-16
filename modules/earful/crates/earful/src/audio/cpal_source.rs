//! The real microphone through cpal (ALSA on Linux; PipeWire and PulseAudio through their ALSA plugins).

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{ErrorKind, SampleFormat, SizedSample, StreamConfig};
use earful_proto::types::Device;

use super::{AudioError, AudioSource, DeviceChoice, FrameSink, InputInfo, OpenInput};

/// How long cpal may take to set up a stream.
const OPEN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

/// The system's audio inputs through cpal's default host.
#[derive(Debug, Default, Clone, Copy)]
pub struct CpalSource;

impl CpalSource {
    /// The default host's inputs.
    pub fn new() -> Self {
        Self
    }
}

fn device_name(d: &cpal::Device) -> Option<String> {
    d.description().ok().map(|desc| desc.name().to_owned())
}

impl AudioSource for CpalSource {
    fn devices(&self) -> Result<Vec<Device>, AudioError> {
        let host = cpal::default_host();
        let default = host.default_input_device().and_then(|d| device_name(&d));
        let devices = host.input_devices().map_err(|e| AudioError::Open {
            device: "system".into(),
            message: e.to_string(),
        })?;
        let mut seen = Vec::new();
        for d in devices {
            if let Some(name) = device_name(&d)
                && !seen.iter().any(|s: &Device| s.name == name)
            {
                let is_default = default.as_deref() == Some(name.as_str());
                seen.push(Device {
                    name,
                    default: is_default,
                });
            }
        }
        Ok(seen)
    }

    fn open(&self, choice: &DeviceChoice, sink: FrameSink) -> Result<OpenInput, AudioError> {
        let host = cpal::default_host();
        let (device, fallback) = match choice {
            DeviceChoice::System => (host.default_input_device(), false),
            DeviceChoice::Named(name) => {
                let named = host.input_devices().ok().and_then(|mut it| {
                    it.find(|d| device_name(d).as_deref() == Some(name.as_str()))
                });
                match named {
                    Some(d) => (Some(d), false),
                    None => (host.default_input_device(), true),
                }
            }
        };
        let device = device.ok_or(AudioError::NoDevice)?;
        let name = device_name(&device).unwrap_or_else(|| "default".into());
        let open_err = |message: String| AudioError::Open {
            device: name.clone(),
            message,
        };
        let supported = device
            .default_input_config()
            .map_err(|e| open_err(e.to_string()))?;
        let format = supported.sample_format();
        let config: StreamConfig = supported.config();
        let stream = match format {
            SampleFormat::F32 => build::<f32>(&device, &config, sink),
            SampleFormat::I16 => build::<i16>(&device, &config, sink),
            SampleFormat::I32 => build::<i32>(&device, &config, sink),
            SampleFormat::U16 => build::<u16>(&device, &config, sink),
            SampleFormat::I8 => build::<i8>(&device, &config, sink),
            SampleFormat::U8 => build::<u8>(&device, &config, sink),
            SampleFormat::F64 => build::<f64>(&device, &config, sink),
            other => return Err(open_err(format!("unsupported sample format {other}"))),
        }
        .map_err(|e| open_err(e.to_string()))?;
        stream.play().map_err(|e| open_err(e.to_string()))?;
        let info = InputInfo {
            device: name,
            fallback,
            sample_rate: config.sample_rate,
        };
        Ok(OpenInput {
            info,
            guard: Box::new(stream),
        })
    }
}

fn build<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    mut sink: FrameSink,
) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample + Send + 'static,
    f32: cpal::FromSample<T>,
{
    let channels = usize::from(config.channels);
    let reporter = sink.reporter();
    device.build_input_stream::<T, _, _>(
        *config,
        move |data: &[T], _| sink.push_interleaved(data, channels),
        move |err| match err.kind() {
            // Only these end the stream. A device behind PipeWire or PulseAudio that is unplugged may instead go
            // quiet without an error; the capture worker's stall watchdog catches that.
            ErrorKind::DeviceNotAvailable | ErrorKind::StreamInvalidated => reporter.lost(),
            // Xruns, backend hiccups and route changes: cpal keeps the stream running (ALSA host). Counted only;
            // nothing is logged from the audio thread.
            _ => reporter.glitch(),
        },
        Some(OPEN_TIMEOUT),
    )
}
