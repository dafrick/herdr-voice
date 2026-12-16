//! Device tests (`devices.monitor`, add-voice-dictation design 17) end to end over the WebSocket, with the server
//! in process and a test-mode microphone that counts how many devices are open, so a test can see when the
//! devices close and that none is ever opened twice.
// Empty without the `test-mode` feature (its scripted devices); `just earful-test` enables it.
#![cfg(feature = "test-mode")]

#[expect(
    dead_code,
    reason = "the shared helpers serve several test binaries; this one uses some"
)]
mod common;

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use common::*;
use earful::audio::{AudioError, AudioSource, DeviceChoice, FrameSink, OpenInput};
use earful::runtime::ConnectionInfo;
use earful::server::{Options, Server};
use earful::transcribe::Script;
use earful_proto::types::Device;
use serde_json::{Value, json};

const SECOND: Duration = Duration::from_secs(1);

/// How many devices are open now, the most ever open at once, and how many opens there were.
#[derive(Default)]
struct Counts {
    open: AtomicUsize,
    most: AtomicUsize,
    opened: AtomicUsize,
}

/// A source that counts its open devices.
struct Counted {
    inner: Box<dyn AudioSource>,
    counts: Arc<Counts>,
}

struct Closes(
    Arc<Counts>,
    #[expect(dead_code, reason = "held only to keep the input running")] Box<dyn Send>,
);

impl Drop for Closes {
    fn drop(&mut self) {
        self.0.open.fetch_sub(1, Ordering::SeqCst);
    }
}

impl AudioSource for Counted {
    fn devices(&self) -> Result<Vec<Device>, AudioError> {
        self.inner.devices()
    }

    fn open(&self, choice: &DeviceChoice, sink: FrameSink) -> Result<OpenInput, AudioError> {
        let opened = self.inner.open(choice, sink)?;
        self.counts.opened.fetch_add(1, Ordering::SeqCst);
        let now = self.counts.open.fetch_add(1, Ordering::SeqCst) + 1;
        self.counts.most.fetch_max(now, Ordering::SeqCst);
        Ok(OpenInput {
            info: opened.info,
            guard: Box::new(Closes(Arc::clone(&self.counts), opened.guard)),
        })
    }
}

/// A service in process whose microphones are `script`'s, counted.
async fn service(name: &str, script: Value) -> (ConnectionInfo, Arc<Counts>, std::path::PathBuf) {
    let root = std::env::temp_dir().join(format!("dev-tests-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let script = Script::parse(&script.to_string(), Path::new(&root)).unwrap();
    let mut deps = earful::session::testmode::scripted(&script, None).unwrap();
    let counts = Arc::new(Counts::default());
    deps.audio = Arc::new(Counted {
        inner: script.audio_source().unwrap(),
        counts: Arc::clone(&counts),
    });
    let mut options = Options::new(earful::config::defaults());
    options.engine = deps;
    let server = Server::bind(options).await.unwrap();
    let info = server.connection_info();
    tokio::spawn(server.run(std::future::pending(), || {}));
    (info, counts, root)
}

fn two_mics(open_delay_ms: u64) -> Value {
    json!({"version": 1, "open_delay_ms": open_delay_ms,
        "devices": [{"name": "Built-in Microphone", "default": true}, {"name": "USB Headset", "level": 0.6}],
        "transcripts": [{"result": "text", "text": "heard"}]})
}

async fn subscribed(info: &ConnectionInfo) -> Ws {
    let mut ws = connect_hello(info).await;
    let reply = call(
        &mut ws,
        1,
        "events.subscribe",
        json!({"topics": ["devices", "state"]}),
    )
    .await;
    assert_eq!(reply["result"], json!({}), "{reply}");
    ws
}

async fn monitor(ws: &mut Ws, params: Value) -> String {
    let reply = call(ws, 2, "devices.monitor", params).await;
    reply["result"]["test_id"]
        .as_str()
        .unwrap_or_else(|| panic!("devices.monitor failed: {reply}"))
        .to_string()
}

/// The next `event.devices` that satisfies `pred`, or `None` after `limit`.
async fn devices_event(
    ws: &mut Ws,
    limit: Duration,
    pred: impl Fn(&Value) -> bool,
) -> Option<Value> {
    let deadline = Instant::now() + limit;
    loop {
        let msg = recv(ws, deadline.saturating_duration_since(Instant::now())).await?;
        if msg["method"] == "event.devices" && pred(&msg["params"]) {
            return Some(msg["params"].clone());
        }
    }
}

async fn until_closed(counts: &Counts, limit: Duration) {
    let deadline = Instant::now() + limit;
    while counts.open.load(Ordering::SeqCst) != 0 {
        assert!(
            Instant::now() < deadline,
            "{} devices still open",
            counts.open.load(Ordering::SeqCst)
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_the_socket_ends_the_test_and_closes_its_devices() {
    let (info, counts, _root) = service("close", two_mics(0)).await;
    let mut ws = subscribed(&info).await;
    let id = monitor(&mut ws, json!({})).await;
    devices_event(&mut ws, SECOND, |l| l["test_id"] == id.as_str())
        .await
        .expect("levels");
    assert_eq!(counts.open.load(Ordering::SeqCst), 2);
    drop(ws);
    until_closed(&counts, 2 * SECOND).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn another_connections_call_replaces_the_test() {
    let (info, counts, _root) = service("replace", two_mics(0)).await;
    let mut a = subscribed(&info).await;
    let mut b = subscribed(&info).await;
    let first = monitor(&mut a, json!({})).await;
    devices_event(&mut a, SECOND, |l| l["test_id"] == first.as_str())
        .await
        .expect("A's levels");
    let second = monitor(&mut b, json!({"devices": ["USB Headset"]})).await;
    let ended = devices_event(&mut a, SECOND, |l| l["ended"] == true)
        .await
        .expect("A's test ended");
    assert_eq!(ended["test_id"], first.as_str());
    let levels = devices_event(&mut b, SECOND, |_| true)
        .await
        .expect("B's levels");
    assert_eq!(levels["test_id"], second.as_str());
    assert_eq!(
        devices_event(&mut a, Duration::from_millis(300), |_| true).await,
        None,
        "A gets nothing of B's test"
    );
    assert_eq!(
        counts.most.load(Ordering::SeqCst),
        2,
        "never more than the two devices at once"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn concurrent_calls_never_open_a_device_twice() {
    let (info, counts, _root) = service("concurrent", two_mics(50)).await;
    let mut a = subscribed(&info).await;
    let mut b = subscribed(&info).await;
    for _ in 0..5 {
        let (x, y) = tokio::join!(monitor(&mut a, json!({})), monitor(&mut b, json!({})));
        assert_ne!(x, y);
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        counts.most.load(Ordering::SeqCst) <= 2,
        "at most one test's devices open: {}",
        counts.most.load(Ordering::SeqCst)
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unknown_device_is_reported_and_nothing_is_opened() {
    let (info, counts, _root) = service("unknown", two_mics(0)).await;
    let mut ws = subscribed(&info).await;
    let id = monitor(&mut ws, json!({"devices": ["Gone"]})).await;
    let levels = devices_event(&mut ws, SECOND, |l| l["test_id"] == id.as_str())
        .await
        .expect("levels");
    assert_eq!(levels["devices"][0]["detail"], "not found");
    assert_eq!(
        counts.opened.load(Ordering::SeqCst),
        0,
        "not even the default microphone"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dictation_that_starts_while_the_devices_open_ends_the_test() {
    // Each device takes 400 ms to open, so the dictation starts while the test is still opening them.
    let (info, counts, _root) = service("opening", two_mics(400)).await;
    let mut ws = subscribed(&info).await;
    let id = monitor(&mut ws, json!({})).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let reply = call(&mut ws, 3, "dictation.start", json!({"sink": "return"})).await;
    let session = reply["result"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("{reply}"))
        .to_string();
    let ended = devices_event(&mut ws, 3 * SECOND, |l| l["ended"] == true)
        .await
        .expect("the test ended");
    assert_eq!(ended["test_id"], id.as_str());
    // The dictation records, from one device, once the test's are closed.
    let deadline = Instant::now() + 5 * SECOND;
    loop {
        let msg = recv(&mut ws, deadline.saturating_duration_since(Instant::now()))
            .await
            .expect("a recording state");
        if msg["method"] == "event.state" && msg["params"]["sessions"][0]["state"] == "recording" {
            break;
        }
    }
    assert_eq!(
        counts.open.load(Ordering::SeqCst),
        1,
        "only the dictation's microphone"
    );
    assert_eq!(
        call(&mut ws, 4, "dictation.cancel", json!({"id": session})).await["result"],
        json!({})
    );
    until_closed(&counts, 2 * SECOND).await;
    let deadline = Instant::now() + 2 * SECOND;
    loop {
        let msg = recv(&mut ws, deadline.saturating_duration_since(Instant::now()))
            .await
            .expect("the dictation ends");
        if msg["method"] == "event.state" && msg["params"]["sessions"] == json!([]) {
            break;
        }
    }
    // Not left busy: a new test starts.
    monitor(&mut ws, json!({})).await;
}
