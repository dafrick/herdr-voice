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
pub const HANG: Duration = Duration::from_secs(60); // timing: the measurements' hang ceiling

/// Samples per metric in one run; the run records their median.
pub const SAMPLES: usize = 10;

/// Milliseconds since `start`.
pub fn ms_since(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0 // timing: what a measurement measures
}

/// Now, for a measurement's start. Only a measurement reads the clock: a pure check, which runs on every push,
/// panics here, so one that reaches the clock through a helper fails every time instead of now and then.
pub fn now() -> Instant {
    assert!(
        clock_allowed(std::env::var_os("EARFUL_PERF").as_deref()),
        "only a measurement reads the clock (EARFUL_PERF=1); give a pure check fixed times"
    );
    Instant::now() // timing: what a measurement measures
}

/// Whether `EARFUL_PERF`'s value turns the measurements, and so the clock, on.
fn clock_allowed(value: Option<&std::ffi::OsStr>) -> bool {
    value.is_some_and(|v| v == "1")
}

/// Waits for `child` to exit; kills it and panics after `limit`, a hang ceiling.
pub fn wait_within(
    mut child: std::process::Child,
    what: &str,
    limit: Duration,
) -> std::process::Output {
    let pid = child.id();
    let (tx, rx) = std::sync::mpsc::channel();
    let stdout = child.stdout.take();
    std::thread::spawn(move || {
        let mut out = Vec::new();
        if let Some(mut s) = stdout {
            let _ = std::io::Read::read_to_end(&mut s, &mut out);
        }
        let _ = tx.send(child.wait().map(|status| std::process::Output {
            status,
            stdout: out,
            stderr: Vec::new(),
        }));
    });
    let got = rx.recv_timeout(limit); // timing: the hang ceiling the caller gives
    match got {
        Ok(output) => output.unwrap(),
        Err(_) => {
            let _ = std::process::Command::new("kill")
                .args(["-KILL", &pid.to_string()])
                .status();
            panic!("{what} did not end");
        }
    }
}

/// Runs `f` on a thread of its own and returns its value; panics, naming `what`, when it takes longer than `limit`
/// (the hang ceiling, [`HANG`], but for its own test), or when it panics.
pub fn within<T: Send + 'static>(
    limit: Duration,
    what: &str,
    f: impl FnOnce() -> T + Send + 'static,
) -> T {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(f());
    });
    let got = rx.recv_timeout(limit); // timing: the hang ceiling the caller gives
    match got {
        Ok(value) => value,
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => panic!("{what} did not end"),
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => panic!("{what} failed"),
    }
}

/// The next event called `method` for which `want` holds; panics after the hang ceiling.
pub async fn until_event(ws: &mut Ws, method: &str, want: impl Fn(&Value) -> bool) -> Value {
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

impl SentAt {
    /// The send times so far.
    fn all(&self) -> Vec<Instant> {
        self.0.lock().unwrap().clone()
    }

    /// The first send at or after `at`, once there is one; panics after the hang ceiling.
    async fn first_from(&self, at: Instant) -> Instant {
        let found = async {
            loop {
                if let Some(t) = self.all().into_iter().find(|t| *t >= at) {
                    return t;
                }
                tokio::task::yield_now().await;
            }
        };
        tokio::time::timeout(HANG, found)
            .await
            .expect("the service never recorded the send")
    }
}

/// An in-process service that records its state sends, and a client subscribed to state.
async fn state_service() -> (Arc<SentAt>, earful::events::Hub, Ws) {
    let sent = Arc::new(SentAt::default());
    let mut options = Options::new(earful::config::defaults());
    options.traffic = Some(sent.clone());
    let server = Server::bind(options).await.unwrap();
    let info = server.connection_info();
    let hub = server.hub();
    tokio::spawn(server.run(std::future::pending(), || {}));
    let mut ws = connect_hello(&info).await;
    call(&mut ws, 2, "events.subscribe", json!({"topics": ["state"]})).await;
    (sent, hub, ws)
}

fn needs(i: usize) -> Vec<Need> {
    if i.is_multiple_of(2) {
        vec![Need::Model]
    } else {
        vec![]
    }
}

/// Milliseconds from `due` to `at`, or 0 when `at` came first.
fn late_ms(at: Instant, due: Instant) -> f64 {
    at.saturating_duration_since(due).as_secs_f64() * 1000.0
}

/// A state change to the moment the service has sent it (spec: within 250 ms), timed on the service's side so
/// the client's reading does not count. Each change is due at once: the last event is an interval back. The
/// first of the samples is cold; the median absorbs it, so there is no warm-up.
#[tokio::test(flavor = "multi_thread")]
async fn state_publish_ms() {
    if !metric::enabled() {
        return;
    }
    let (sent, hub, mut ws) = state_service().await;
    let mut samples = Vec::new();
    for i in 0..SAMPLES {
        // A change within the interval of the last event is held back by design; measure only one that is due.
        tokio::time::sleep(STATE_INTERVAL * 2).await; // timing: lets the state interval pass between samples
        let changed = now();
        hub.update_state(|s| s.needs = needs(i));
        until_event(&mut ws, "event.state", |_| true).await;
        let at = sent.first_from(changed).await;
        samples.push(late_ms(at, changed));
    }
    metric::record("state_publish_ms", median(samples));
}

/// How late a burst's state events go out (spec: at most every 250 ms, each as soon as it is due). In a burst of
/// changes 20 ms apart, an event is due at its change or one interval after the previous event, whichever is
/// later; this is the lateness of the burst's first held-back event and of its last, the larger of the two.
#[tokio::test(flavor = "multi_thread")]
async fn state_burst_late_ms() {
    if !metric::enabled() {
        return;
    }
    // The client stays subscribed, so the service sends; the measure is its send times, not what the client reads.
    let (sent, hub, _ws) = state_service().await;
    let mut samples = Vec::new();
    for _ in 0..SAMPLES / 2 {
        tokio::time::sleep(STATE_INTERVAL * 2).await; // timing: lets the state interval pass between bursts
        let before = sent.all().len();
        let mut first_change = None;
        for i in 0..20 {
            // Times are taken before each change, so a send can never come before its due time's start.
            first_change.get_or_insert_with(now);
            hub.update_state(|s| s.needs = needs(i + 1));
            tokio::time::sleep(STATE_INTERVAL / 12).await; // timing: the burst's spacing, as svc:1196
        }
        let done = now();
        hub.update_state(|s| s.needs = vec![]);
        // No change follows, so once two intervals are quiet the last send is the final state's.
        tokio::time::sleep(STATE_INTERVAL * 2).await; // timing: lets the burst's last event go out
        sent.first_from(done).await;
        let burst = sent.all()[before..].to_vec();
        assert!(
            burst.len() >= 3,
            "a burst of 21 changes sent {} events",
            burst.len()
        );
        let first_change = first_change.unwrap();
        let n = burst.len();
        let held = late_ms(burst[1], first_change.max(burst[0] + STATE_INTERVAL));
        let end = late_ms(burst[n - 1], done.max(burst[n - 2] + STATE_INTERVAL));
        samples.push(held.max(end));
    }
    metric::record("state_burst_late_ms", median(samples));
}

/// The state of the first session, polled with `dictation.status` until `want` holds; panics after the hang
/// ceiling. Status replies are not held back by the state interval, as state events are.
pub async fn until_status(ws: &mut Ws, id: &mut u64, want: impl Fn(&Value) -> bool) {
    let polled = async {
        loop {
            *id += 1;
            let reply = call(ws, *id, "dictation.status", json!({})).await;
            if want(&reply["result"]) {
                return;
            }
        }
    };
    tokio::time::timeout(HANG, polled)
        .await
        .expect("the status never changed");
}

/// `dictation.start` until the session records (spec: within 500 ms), with the test-mode microphone, through a
/// service started as its own process. Read from `dictation.status`: the state event that says `recording`
/// follows the one that says `starting` and is held back by the state interval, so it would measure the
/// interval. A median at the interval says that happened again and fails the run.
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
    let mut id = 10;
    let mut samples = Vec::new();
    for _ in 0..SAMPLES {
        id += 1;
        let started = now();
        let reply = call(&mut ws, id, "dictation.start", json!({"sink": "return"})).await;
        let session = reply["result"]["id"]
            .as_str()
            .expect("a dictation id")
            .to_owned();
        until_status(&mut ws, &mut id, |s| {
            s["sessions"][0]["state"] == "recording"
        })
        .await;
        samples.push(ms_since(started));
        id += 1;
        call(&mut ws, id, "dictation.cancel", json!({"id": session})).await;
        until_status(&mut ws, &mut id, |s| s["sessions"] == json!([])).await;
    }
    let interval = STATE_INTERVAL.as_secs_f64() * 1000.0;
    assert!(
        !metric::clusters_at(&samples, interval),
        "start_to_recording_ms measures the state interval, not the start: {samples:?}"
    );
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

/// A pure check: the real clock is for measurements only (`EARFUL_PERF=1`), so a check that reaches it, however
/// deep, fails every time instead of now and then.
#[test]
fn only_a_measurement_reads_the_clock() {
    assert!(!clock_allowed(None));
    assert!(!clock_allowed(Some("0".as_ref())));
    assert!(clock_allowed(Some("1".as_ref())));
    if !clock_allowed(std::env::var_os("EARFUL_PERF").as_deref()) {
        let read = std::panic::catch_unwind(now).expect_err("a pure check reads the clock");
        let message = read
            .downcast_ref::<String>()
            .map(String::as_str)
            .or_else(|| read.downcast_ref::<&str>().copied())
            .unwrap_or_default();
        assert!(
            message.contains("only a measurement reads the clock"),
            "{message}"
        );
    }
}
