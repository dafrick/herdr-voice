//! The device test behind `devices.monitor` (herdr-app-ui spec "Guided first dictation", "Choosing a microphone"):
//! opens input devices side by side and reports each one's level ten times a second, so a person can see which
//! microphone hears them. Samples go only into a level meter and are dropped at once; nothing is recorded, kept or
//! written (ADR 0013). The test ends when it is stopped (dropped) or after its time limit, closing every device.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use earful_proto::types::{DeviceLevel, DeviceLevels};
use ringbuf::HeapRb;
use ringbuf::traits::{Consumer, Split};

use super::level::{LEVELS, LevelMeter};
use super::{AudioError, AudioSource, DeviceChoice, FrameSink, SinkShared};

/// Ring buffer per device, in samples: about 0.7 s at 96 kHz, while the test drains it every 20 ms.
const RING: usize = 1 << 16;
/// How often the test drains the devices.
const POLL: Duration = Duration::from_millis(20);
/// How often it reports the levels.
pub const INTERVAL: Duration = Duration::from_millis(100);

/// A running device test; dropping it stops the test and closes its devices.
pub struct DeviceTest {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl std::fmt::Debug for DeviceTest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceTest").finish_non_exhaustive()
    }
}

/// One device under test.
struct Probe {
    name: String,
    /// The open input; dropping it closes the device.
    guard: Option<Box<dyn Send>>,
    consumer: Option<ringbuf::HeapCons<f32>>,
    shared: Arc<SinkShared>,
    meter: LevelMeter,
    detail: Option<String>,
    /// The device is closed: its levels are 0 from then on.
    closed: bool,
}

impl Probe {
    fn open(source: &dyn AudioSource, name: &str, listed: Option<&[String]>) -> Probe {
        let (producer, consumer) = HeapRb::<f32>::new(RING).split();
        let shared = Arc::new(SinkShared::default());
        let failed = |detail: String| Probe {
            name: name.to_owned(),
            guard: None,
            consumer: None,
            shared: Arc::default(),
            meter: LevelMeter::default(),
            detail: Some(detail),
            closed: true,
        };
        // A name the source does not list is never opened: a source would fall back to the default microphone.
        if listed.is_some_and(|l| !l.iter().any(|n| n == name)) {
            return failed("not found".into());
        }
        match source.open(
            &DeviceChoice::Named(name.to_owned()),
            FrameSink::new(producer, Arc::clone(&shared)),
        ) {
            // The source fell back to the default: the device asked for is not there.
            Ok(opened) if opened.info.fallback => failed("not found".into()),
            Ok(opened) => Probe {
                name: name.to_owned(),
                guard: Some(opened.guard),
                consumer: Some(consumer),
                shared,
                meter: LevelMeter::at_rate(opened.info.sample_rate),
                detail: None,
                closed: false,
            },
            Err(AudioError::NoDevice) => failed("not found".into()),
            Err(AudioError::Open { message, .. }) => failed(message),
        }
    }

    /// Feeds what arrived to the meter and drops it.
    fn drain(&mut self, buf: &mut [f32]) {
        let Some(consumer) = self.consumer.as_mut() else {
            return;
        };
        loop {
            let n = consumer.pop_slice(buf);
            if n == 0 {
                break;
            }
            self.meter.push(&buf[..n], |_| {});
        }
        if self.shared.lost.load(Ordering::Acquire) {
            self.close();
            self.detail = Some("the device went away".into());
        }
    }

    fn close(&mut self) {
        drop(self.guard.take());
        self.consumer = None;
        self.closed = true;
    }

    fn level(&self) -> DeviceLevel {
        DeviceLevel {
            name: self.name.clone(),
            levels: if self.detail.is_some() || self.closed {
                [0.0; LEVELS]
            } else {
                self.meter.series()
            },
            detail: self.detail.clone(),
        }
    }
}

impl DeviceTest {
    /// Opens `names` on `source` on a thread of its own and calls `emit` with their levels every
    /// [`INTERVAL`], until the test is dropped or `limit` has passed. The last call has `ended` set, after every
    /// device is closed, and all levels 0. With `listed`, a name not in it is reported as not found and never
    /// opened. Every call carries `test_id`.
    pub fn start(
        source: Arc<dyn AudioSource>,
        test_id: String,
        names: Vec<String>,
        listed: Option<Vec<String>>,
        limit: Duration,
        mut emit: impl FnMut(DeviceLevels) + Send + 'static,
    ) -> std::io::Result<DeviceTest> {
        let stop = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&stop);
        let thread = std::thread::Builder::new()
            .name("earful-device-test".into())
            .spawn(move || {
                let deadline = Instant::now() + limit;
                let mut probes: Vec<Probe> = Vec::new();
                for name in &names {
                    if flag.load(Ordering::Acquire) {
                        break;
                    }
                    probes.push(Probe::open(&*source, name, listed.as_deref()));
                }
                let mut buf = vec![0.0f32; 4096];
                let mut next = Instant::now() + INTERVAL;
                while !flag.load(Ordering::Acquire) && Instant::now() < deadline {
                    for p in &mut probes {
                        p.drain(&mut buf);
                    }
                    if Instant::now() >= next {
                        next += INTERVAL;
                        emit(DeviceLevels {
                            test_id: test_id.clone(),
                            devices: probes.iter().map(Probe::level).collect(),
                            ended: false,
                        });
                    }
                    std::thread::sleep(POLL);
                }
                for p in &mut probes {
                    p.close();
                }
                emit(DeviceLevels {
                    test_id,
                    devices: probes.iter().map(Probe::level).collect(),
                    ended: true,
                });
            })?;
        Ok(DeviceTest {
            stop,
            thread: Some(thread),
        })
    }
}

impl Drop for DeviceTest {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::sync::atomic::AtomicUsize;

    use earful_proto::types::Device;

    use super::*;
    use crate::audio::{InputInfo, OpenInput};

    /// Two devices: "quiet" delivers silence, "loud" a full-scale square wave; anything else is missing.
    #[derive(Default)]
    struct Two {
        open: Arc<AtomicUsize>,
    }

    struct Close(Arc<AtomicUsize>, Arc<AtomicBool>);

    impl Drop for Close {
        fn drop(&mut self) {
            self.1.store(true, Ordering::Release);
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }

    impl AudioSource for Two {
        fn devices(&self) -> Result<Vec<Device>, AudioError> {
            Ok(vec![])
        }

        fn open(
            &self,
            choice: &DeviceChoice,
            mut sink: FrameSink,
        ) -> Result<OpenInput, AudioError> {
            let DeviceChoice::Named(name) = choice else {
                return Err(AudioError::NoDevice);
            };
            let value = match name.as_str() {
                "quiet" => 0.0,
                "loud" => 1.0,
                "busy" => {
                    return Err(AudioError::Open {
                        device: name.clone(),
                        message: "the device is busy".into(),
                    });
                }
                _ => return Err(AudioError::NoDevice),
            };
            self.open.fetch_add(1, Ordering::SeqCst);
            let stop = Arc::new(AtomicBool::new(false));
            let flag = Arc::clone(&stop);
            std::thread::spawn(move || {
                let block: Vec<f32> = (0..160)
                    .map(|i| if i % 2 == 0 { value } else { -value })
                    .collect();
                while !flag.load(Ordering::Acquire) {
                    sink.push(&block);
                    std::thread::sleep(Duration::from_millis(10));
                }
            });
            Ok(OpenInput {
                info: InputInfo {
                    device: name.clone(),
                    fallback: false,
                    sample_rate: 16_000,
                },
                guard: Box::new(Close(Arc::clone(&self.open), stop)),
            })
        }
    }

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn reports_each_device_until_dropped_then_closes_them() {
        let source = Arc::new(Two::default());
        let open = Arc::clone(&source.open);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let out = Arc::clone(&seen);
        let test = DeviceTest::start(
            source,
            "t-1".into(),
            names(&["quiet", "loud", "gone", "busy"]),
            None,
            Duration::from_secs(10),
            move |l| out.lock().unwrap().push(l),
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(550));
        assert_eq!(open.load(Ordering::SeqCst), 2, "the two devices are open");
        drop(test);
        assert_eq!(open.load(Ordering::SeqCst), 0, "every device is closed");
        let seen = seen.lock().unwrap();
        assert!(seen.len() >= 4, "about ten a second: {}", seen.len());
        let last = seen.last().unwrap();
        assert!(last.ended);
        assert!(seen.iter().all(|l| l.test_id == "t-1"));
        // Closed devices read 0 in the last event.
        assert!(last.devices.iter().all(|d| d.levels == [0.0; LEVELS]));
        assert!(seen[..seen.len() - 1].iter().all(|l| !l.ended));
        let before = &seen[seen.len() - 2].devices;
        let names: Vec<&str> = before.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names, ["quiet", "loud", "gone", "busy"]);
        assert_eq!(before[0].levels, [0.0; LEVELS]);
        assert_eq!(before[0].detail, None);
        assert!((before[1].levels[LEVELS - 1] - 1.0).abs() < 1e-3);
        assert_eq!(before[2].detail.as_deref(), Some("not found"));
        assert_eq!(before[3].detail.as_deref(), Some("the device is busy"));
    }

    #[test]
    fn ends_by_itself_at_its_limit() {
        let source = Arc::new(Two::default());
        let open = Arc::clone(&source.open);
        let (tx, rx) = std::sync::mpsc::channel();
        let _test = DeviceTest::start(
            source,
            "t-2".into(),
            names(&["loud"]),
            None,
            Duration::from_millis(250),
            move |l| {
                let _ = tx.send(l);
            },
        )
        .unwrap();
        let ended = loop {
            let l = rx.recv_timeout(Duration::from_secs(2)).expect("events");
            if l.ended {
                break l;
            }
        };
        assert_eq!(ended.devices.len(), 1);
        assert_eq!(open.load(Ordering::SeqCst), 0, "closed at the limit");
    }

    #[test]
    fn a_name_the_source_does_not_list_is_never_opened() {
        let source = Arc::new(Two::default());
        let open = Arc::clone(&source.open);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let out = Arc::clone(&seen);
        let test = DeviceTest::start(
            source,
            "t-3".into(),
            names(&["loud", "quiet"]),
            Some(names(&["quiet"])),
            Duration::from_secs(10),
            move |l| out.lock().unwrap().push(l),
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(250));
        assert_eq!(
            open.load(Ordering::SeqCst),
            1,
            "only the listed device is open"
        );
        drop(test);
        let seen = seen.lock().unwrap();
        assert_eq!(seen[0].devices[0].detail.as_deref(), Some("not found"));
        assert_eq!(seen[0].devices[1].detail, None);
    }
}
