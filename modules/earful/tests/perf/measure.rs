//! The measurements. Timing is what they are for, so the few lines that read the clock carry a `timing:` marker;
//! every wait is bounded by the hang ceiling only.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use earful::events::{ClientConnection, STATE_INTERVAL};
use earful::server::{Options, Server, Traffic};
use earful_proto::types::Need;
use serde_json::{Value, json};

use crate::metric::{self, median};
use crate::svc_common::{TestEnv, Ws, call, connect_hello, recv};

/// How long any wait may last before the measurement counts as hung.
const HANG: Duration = Duration::from_secs(60); // timing: the measurements' hang ceiling

/// Samples per metric in one run; the run records their median.
const SAMPLES: usize = 10;

/// Milliseconds since `start`.
fn ms_since(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0 // timing: what a measurement measures
}

/// Now, for a measurement's start.
fn now() -> Instant {
    Instant::now() // timing: what a measurement measures
}

/// The next event called `method` for which `want` holds; panics after the hang ceiling.
async fn until_event(ws: &mut Ws, method: &str, want: impl Fn(&Value) -> bool) -> Value {
    loop {
        let msg = recv(ws, HANG)
            .await
            .unwrap_or_else(|| panic!("no {method} event"));
        if msg["method"] == method && want(&msg["params"]) {
            return msg["params"].clone();
        }
    }
}

/// When the service sent each state event, as [`Traffic`] hears of it once the event is written.
#[derive(Debug, Default)]
struct SentAt(Mutex<Vec<Instant>>);

impl Traffic for SentAt {
    fn request(&self, _: &ClientConnection, _: &str) {}
    fn event(&self, _: &ClientConnection, event: &str) {
        if event == "event.state" {
            self.0.lock().unwrap().push(now());
        }
    }
}

/// A state change to the moment the service has sent it (spec: within 250 ms), timed on the service's side so
/// the client's reading does not count.
#[tokio::test(flavor = "multi_thread")]
async fn state_publish_ms() {
    if !metric::enabled() {
        return;
    }
    let sent = Arc::new(SentAt::default());
    let mut options = Options::new(earful::config::defaults());
    options.traffic = Some(sent.clone());
    let server = Server::bind(options).await.unwrap();
    let info = server.connection_info();
    let hub = server.hub();
    tokio::spawn(server.run(std::future::pending(), || {}));
    let mut ws = connect_hello(&info).await;
    call(&mut ws, 2, "events.subscribe", json!({"topics": ["state"]})).await;
    let mut samples = Vec::new();
    for i in 0..SAMPLES {
        // A change within the interval of the last event is held back by design; measure only one that is due.
        tokio::time::sleep(STATE_INTERVAL * 2).await; // timing: lets the state interval pass between samples
        let changed = now();
        hub.update_state(|s| {
            s.needs = if i.is_multiple_of(2) {
                vec![Need::Model]
            } else {
                vec![]
            }
        });
        until_event(&mut ws, "event.state", |_| true).await;
        // The client has the event, so the write is done; Traffic hears of it right after.
        while sent.0.lock().unwrap().len() <= i {
            tokio::task::yield_now().await;
        }
        let at = sent.0.lock().unwrap()[i];
        samples.push(at.duration_since(changed).as_secs_f64() * 1000.0);
    }
    metric::record("state_publish_ms", median(samples));
}

/// `dictation.start` to the first state event that says `recording` (spec: within 500 ms), with the test-mode
/// microphone, through a service started as its own process.
#[tokio::test(flavor = "multi_thread")]
async fn start_to_recording_ms() {
    if !metric::enabled() {
        return;
    }
    let mut env = TestEnv::new("perf-start");
    let script = env.root.join("perf-script.json");
    std::fs::write(&script, json!({"version": 1}).to_string()).unwrap();
    let info = env.serve_with(&["--test-script", script.to_str().unwrap()]);
    let mut ws = connect_hello(&info).await;
    call(&mut ws, 2, "events.subscribe", json!({"topics": ["state"]})).await;
    let mut samples = Vec::new();
    for i in 0..SAMPLES {
        let id = 10 + i as u64 * 2;
        let started = now();
        let reply = call(&mut ws, id, "dictation.start", json!({"sink": "return"})).await;
        let session = reply["result"]["id"]
            .as_str()
            .expect("a dictation id")
            .to_owned();
        until_event(&mut ws, "event.state", |s| {
            s["sessions"][0]["state"] == "recording"
        })
        .await;
        samples.push(ms_since(started));
        call(&mut ws, id + 1, "dictation.cancel", json!({"id": session})).await;
        until_event(&mut ws, "event.state", |s| s["sessions"] == json!([])).await;
    }
    metric::record("start_to_recording_ms", median(samples));
}

/// A fixed integer loop: describes the machine, so a night on a slower one can be told apart (design 6, 11).
#[test]
fn cpu_calibration_ms() {
    if !metric::enabled() {
        return;
    }
    let mut samples = Vec::new();
    for _ in 0..5 {
        let started = now();
        let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
        for _ in 0..50_000_000u32 {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
        }
        std::hint::black_box(x);
        samples.push(ms_since(started));
    }
    metric::record("cpu_calibration_ms", median(samples));
}
