//! The real microphone through cpal (ALSA on Linux; PipeWire and PulseAudio through their ALSA plugins).

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{ErrorKind, SampleFormat, SizedSample, StreamConfig};
use earful_proto::types::Device;

use super::{AudioError, AudioSource, DeviceChoice, FrameSink, InputInfo, OpenInput};
use crate::sink::text::label;

/// cpal's `timeout` for the input stream. On the ALSA host it is the capture worker's `poll()` timeout, not a
/// deadline on opening the device: `snd_pcm_open` itself is not bounded by it.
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

/// The longest device name kept; longer ones are cut. The `device` setting's own limit, so every name the list
/// shows can be saved, and a name saved before names were cut still matches.
const MAX_DEVICE_NAME_CHARS: usize = crate::config::MAX_DEVICE_CHARS;

/// A device's name as Earful shows and stores it. It comes from the kernel (for USB, the device's own product
/// string) or ALSA's configuration, so it may hold anything: control characters are dropped, so it cannot carry
/// a terminal escape sequence into `earful devices list`, errors or logs (harden-dependency-use design 6).
fn clean_name(name: &str) -> String {
    label(name, MAX_DEVICE_NAME_CHARS)
}

fn device_name(d: &cpal::Device) -> Option<String> {
    d.description().ok().map(|desc| clean_name(desc.name()))
}

/// Whether a device with this ALSA name (cpal's `driver`) can record anything.
fn records(driver: Option<&str>) -> bool {
    !driver.is_some_and(|d| PSEUDO_DEVICES.contains(&d))
}

/// The name of a device that can record, or `None` for a pseudo-device or one without a description.
fn usable_name(d: &cpal::Device) -> Option<String> {
    let desc = d.description().ok()?;
    records(desc.driver()).then(|| clean_name(desc.name()))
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
            Some((clean_name(desc.name()), desc.driver().map(str::to_owned)))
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
                    // The saved name cleaned the same way, so one saved with characters now dropped still matches.
                    let wanted = clean_name(name);
                    it.find(|d| usable_name(d).as_deref() == Some(wanted.as_str()))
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
    fn device_names_lose_control_characters_and_are_capped() {
        // A USB microphone's product string is the device's own: it can say anything.
        assert_eq!(
            clean_name("Evil\u{1b}]0;owned\u{7} Mic\n"),
            "Evil]0;owned Mic"
        );
        assert_eq!(
            clean_name(&"x".repeat(500)).chars().count(),
            MAX_DEVICE_NAME_CHARS
        );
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
