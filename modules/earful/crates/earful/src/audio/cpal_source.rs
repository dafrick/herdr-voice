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

/// ALSA pseudo-devices that open for capture but record nothing, by their ALSA name. `null` sends zeros as fast
/// as they are taken, so it would fill the recording limit in under a second.
const PSEUDO_DEVICES: &[&str] = &["null"];

fn device_name(d: &cpal::Device) -> Option<String> {
    d.description().ok().map(|desc| desc.name().to_owned())
}

/// Whether a device with this ALSA name (cpal's `driver`) can record anything.
fn records(driver: Option<&str>) -> bool {
    !driver.is_some_and(|d| PSEUDO_DEVICES.contains(&d))
}

/// The name of a device that can record, or `None` for a pseudo-device or one without a description.
fn usable_name(d: &cpal::Device) -> Option<String> {
    let desc = d.description().ok()?;
    records(desc.driver()).then(|| desc.name().to_owned())
}

/// The device list from `(name, driver)` pairs: each name once, without pseudo-devices, the default marked.
fn device_list(
    default: Option<&str>,
    devices: impl IntoIterator<Item = (String, Option<String>)>,
) -> Vec<Device> {
    let mut seen: Vec<Device> = Vec::new();
    for (name, driver) in devices {
        if records(driver.as_deref()) && !seen.iter().any(|s| s.name == name) {
            seen.push(Device {
                default: default == Some(name.as_str()),
                name,
            });
        }
    }
    seen
}

impl AudioSource for CpalSource {
    fn devices(&self) -> Result<Vec<Device>, AudioError> {
        let host = cpal::default_host();
        let default = host.default_input_device().and_then(|d| usable_name(&d));
        let devices = host.input_devices().map_err(|e| AudioError::Open {
            device: "system".into(),
            message: e.to_string(),
        })?;
        let described = devices.filter_map(|d| {
            let desc = d.description().ok()?;
            Some((desc.name().to_owned(), desc.driver().map(str::to_owned)))
        });
        Ok(device_list(default.as_deref(), described))
    }

    fn open(&self, choice: &DeviceChoice, sink: FrameSink) -> Result<OpenInput, AudioError> {
        let host = cpal::default_host();
        // A pseudo-device is never opened, even as the system's default (then there is no usable input).
        let default = || {
            host.default_input_device()
                .filter(|d| d.description().map_or(true, |desc| records(desc.driver())))
        };
        let (device, fallback) = match choice {
            DeviceChoice::System => (default(), false),
            DeviceChoice::Named(name) => {
                let named = host.input_devices().ok().and_then(|mut it| {
                    it.find(|d| usable_name(d).as_deref() == Some(name.as_str()))
                });
                match named {
                    Some(d) => (Some(d), false),
                    None => (default(), true),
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

#[cfg(test)]
mod tests {
    use super::*;

    fn pair(name: &str, driver: &str) -> (String, Option<String>) {
        (name.to_owned(), Some(driver.to_owned()))
    }

    #[test]
    fn the_device_list_leaves_out_null() {
        // What cpal's ALSA host lists on a PipeWire desktop, abridged.
        let default = "Default ALSA Output (currently PipeWire Media Server)";
        let list = device_list(
            Some(default),
            [
                pair(default, "default"),
                pair(
                    "Discard all samples (playback) or generate zero samples (capture)",
                    "null",
                ),
                pair("PipeWire Sound Server", "pipewire"),
                pair("HD-Audio Generic, ALC257 Analog", "hw:CARD=Generic,DEV=0"),
                pair("PipeWire Sound Server", "pipewire"),
                ("No driver".to_owned(), None),
            ],
        );
        let names: Vec<&str> = list.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(
            names,
            [
                default,
                "PipeWire Sound Server",
                "HD-Audio Generic, ALC257 Analog",
                "No driver"
            ]
        );
        assert!(list[0].default && list.iter().skip(1).all(|d| !d.default));
        assert!(!records(Some("null")));
        assert!(records(Some("default")) && records(None));
    }
}
