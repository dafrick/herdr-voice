//! A dictation's own timings, with the test-mode microphone and a scripted transcriber that holds "transcribing"
//! on a gate file nobody creates, so only a cancel ends it. State changes are read from `dictation.status`: a
//! state event within the interval of the one before is held back by design (as `start_to_recording_ms` found),
//! so the event would measure the interval, not the service.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use earful::events::STATE_INTERVAL;
use earful::runtime::ConnectionInfo;
use serde_json::{Value, json};

use crate::measure::{HANG, SAMPLES, ms_since, now, until_event, until_status};
use crate::metric::{self, median};
use crate::svc_common::{TestEnv, Ws, call, connect_hello, recv};

/// Level events counted for one rate sample, about two seconds of them.
const RATE_EVENTS: usize = 20;

/// Rate samples a run takes.
const RATE_SAMPLES: usize = 3;

/// After Stop, how long no level event must come before the levels count as stopped: four state intervals, so a
/// stop up to four times its budget late is still seen.
const QUIET: Duration = Duration::from_millis(STATE_INTERVAL.as_millis() as u64 * 4); // timing: the quiet window after the last level

/// A service whose every transcription holds until cancelled, and a client subscribed to `topics`.
async fn held(name: &str, topics: Value) -> (TestEnv, Ws) {
    let (env, info) = held_service(name);
    (env, subscribed(&info, topics).await)
}

fn held_service(name: &str) -> (TestEnv, ConnectionInfo) {
    let mut env = TestEnv::new(name);
    let script = env.root.join("perf-script.json");
    let transcripts = json!([{"result": "text", "text": "held", "until": "never-created"}]);
    let devices = json!([
        {"name": "Built-in Microphone", "default": true},
        {"name": "USB Headset", "level": 0.6}
    ]);
    let body = json!({"version": 1, "transcripts": transcripts, "devices": devices});
    std::fs::write(&script, body.to_string()).unwrap();
    let info = env.serve_with(&["--test-script", script.to_str().unwrap()]);
    (env, info)
}

async fn subscribed(info: &ConnectionInfo, topics: Value) -> Ws {
    let mut ws = connect_hello(info).await;
    let reply = call(&mut ws, 1, "events.subscribe", json!({"topics": topics})).await;
    assert!(reply.get("result").is_some(), "{reply}");
    ws
}

/// When each level event arrived on a connection of its own, which only reads, so none is lost while another
/// connection waits for replies.
fn level_arrivals(mut ws: Ws) -> Arc<Mutex<Vec<Instant>>> {
    let arrivals = Arc::new(Mutex::new(Vec::new()));
    let log = arrivals.clone();
    tokio::spawn(async move {
        while let Some(msg) = recv(&mut ws, HANG).await {
            if msg["method"] == "event.level" {
                log.lock().unwrap().push(now());
            }
        }
    });
    arrivals
}

/// The last arrival, once one at or after `from` is there; panics after the hang ceiling.
async fn arrived_since(arrivals: &Mutex<Vec<Instant>>, from: Instant) {
    let found = async {
        while !arrivals.lock().unwrap().last().is_some_and(|t| *t >= from) {
            tokio::task::yield_now().await;
        }
    };
    tokio::time::timeout(HANG, found)
        .await
        .expect("no level event");
}

/// The result of a call; panics on an error.
async fn ok(ws: &mut Ws, id: &mut u64, method: &str, params: Value) -> Value {
    *id += 1;
    let reply = call(ws, *id, method, params).await;
    reply
        .get("result")
        .cloned()
        .unwrap_or_else(|| panic!("{method} failed: {reply}"))
}

fn state_is(s: &Value, want: &str) -> bool {
    s["sessions"][0]["state"] == want
}

/// Starts a dictation and waits until it records; returns its id.
async fn recording(ws: &mut Ws, id: &mut u64) -> String {
    let started = ok(ws, id, "dictation.start", json!({"sink": "return"})).await;
    let session = started["id"].as_str().expect("a dictation id").to_owned();
    until_status(ws, id, |s| state_is(s, "recording")).await;
    session
}

/// Cancels `session` and waits until it has ended as cancelled.
async fn cancel(ws: &mut Ws, id: &mut u64, session: &str) {
    ok(ws, id, "dictation.cancel", json!({"id": session})).await;
    until_status(ws, id, |s| ended_cancelled(s, session)).await;
}

/// Whether `status` says `session` has ended as cancelled: no session left, and the last outcome is its own.
fn ended_cancelled(status: &Value, session: &str) -> bool {
    status["sessions"] == json!([])
        && status["last_outcome"]["id"] == session
        && status["last_outcome"]["code"] == "cancelled"
}

/// A pure check, so it runs in `just check`: an earlier session's cancel does not count for this one.
#[test]
fn only_this_sessions_cancel_counts() {
    let ended =
        |id: &str, code: &str| json!({"sessions": [], "last_outcome": {"id": id, "code": code}});
    assert!(ended_cancelled(&ended("d-2", "cancelled"), "d-2"));
    assert!(!ended_cancelled(&ended("d-1", "cancelled"), "d-2"));
    assert!(!ended_cancelled(&ended("d-2", "returned"), "d-2"));
    let running =
        json!({"sessions": [{"id": "d-2"}], "last_outcome": {"id": "d-2", "code": "cancelled"}});
    assert!(!ended_cancelled(&running, "d-2"));
}

/// Events a second over [`RATE_EVENTS`] events called `method`, from the first to the last.
async fn rate(ws: &mut Ws, method: &str) -> f64 {
    until_event(ws, method, |_| true).await;
    let first = now();
    for _ in 1..RATE_EVENTS {
        until_event(ws, method, |_| true).await;
    }
    (RATE_EVENTS - 1) as f64 / (ms_since(first) / 1000.0)
}

/// Stop (`dictation.finish`) until the session transcribes (spec: within 250 ms), and Stop to the last level
/// event after it (spec: levels stop within 250 ms), from the same dictations.
#[tokio::test(flavor = "multi_thread")]
async fn stop_to_transcribing_ms_and_level_stop_ms() {
    if !metric::enabled() {
        return;
    }
    let (_env, info) = held_service("perf-stop");
    let mut ws = subscribed(&info, json!([])).await;
    let arrivals = level_arrivals(subscribed(&info, json!(["level"])).await);
    let mut id = 10;
    let mut transcribing = Vec::new();
    let mut level_stop = Vec::new();
    for _ in 0..SAMPLES {
        let started = now();
        let session = recording(&mut ws, &mut id).await;
        // Levels flow before the stop, so the last one after it is a real stop, not a late start.
        arrived_since(&arrivals, started).await;
        let stopped = now();
        ok(&mut ws, &mut id, "dictation.finish", json!({"id": session})).await;
        until_status(&mut ws, &mut id, |s| state_is(s, "transcribing")).await;
        transcribing.push(ms_since(stopped));
        // Wait until no level has come for the quiet window; levels that never stop fail the run.
        loop {
            assert!(
                now().duration_since(stopped) < HANG,
                "the levels did not stop after Stop"
            );
            tokio::time::sleep(QUIET).await; // timing: the quiet window that says the levels stopped
            let last = *arrivals.lock().unwrap().last().unwrap();
            if now().duration_since(last) >= QUIET {
                level_stop.push(last.saturating_duration_since(stopped).as_secs_f64() * 1000.0);
                break;
            }
        }
        cancel(&mut ws, &mut id, &session).await;
    }
    metric::record("stop_to_transcribing_ms", median(transcribing));
    metric::record("level_stop_ms", median(level_stop));
}

/// Cancel until the session has ended as cancelled, while recording and while transcribing (spec: within 1 s).
#[tokio::test(flavor = "multi_thread")]
async fn cancel_ms_recording_and_transcribing() {
    if !metric::enabled() {
        return;
    }
    let (_env, mut ws) = held("perf-cancel", json!([])).await;
    let mut id = 10;
    let mut while_recording = Vec::new();
    let mut while_transcribing = Vec::new();
    for _ in 0..SAMPLES {
        let session = recording(&mut ws, &mut id).await;
        let cancelled = now();
        cancel(&mut ws, &mut id, &session).await;
        while_recording.push(ms_since(cancelled));

        let session = recording(&mut ws, &mut id).await;
        ok(&mut ws, &mut id, "dictation.finish", json!({"id": session})).await;
        until_status(&mut ws, &mut id, |s| state_is(s, "transcribing")).await;
        let cancelled = now();
        cancel(&mut ws, &mut id, &session).await;
        while_transcribing.push(ms_since(cancelled));
    }
    metric::record("cancel_ms.recording", median(while_recording));
    metric::record("cancel_ms.transcribing", median(while_transcribing));
}

/// Level events a second while recording (spec: about ten).
#[tokio::test(flavor = "multi_thread")]
async fn level_rate_hz() {
    if !metric::enabled() {
        return;
    }
    let (_env, mut ws) = held("perf-levels", json!(["level"])).await;
    let mut id = 10;
    let session = recording(&mut ws, &mut id).await;
    let mut samples = Vec::new();
    for _ in 0..RATE_SAMPLES {
        samples.push(rate(&mut ws, "event.level").await);
    }
    cancel(&mut ws, &mut id, &session).await;
    metric::record("level_rate_hz", median(samples));
}

/// Device-level events a second during a device test of two devices (spec: about ten).
#[tokio::test(flavor = "multi_thread")]
async fn device_level_rate_hz() {
    if !metric::enabled() {
        return;
    }
    let (_env, mut ws) = held("perf-devices", json!(["devices"])).await;
    let mut id = 10;
    ok(&mut ws, &mut id, "devices.monitor", json!({})).await;
    let mut samples = Vec::new();
    for _ in 0..RATE_SAMPLES {
        samples.push(rate(&mut ws, "event.devices").await);
    }
    ok(&mut ws, &mut id, "devices.unmonitor", json!({})).await;
    metric::record("device_level_rate_hz", median(samples));
}
