//! The service's own start and exit, and a model download's cancel.

use std::process::Stdio;

use earful::models::catalogue::{Catalogue, Entry};
use earful::models::download::Fetch;
use earful::server::{Options, Server};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::fixture_http::{self, Behaviour};
use crate::measure::{HANG, SAMPLES, ms_since, now, until_event, until_status, wait_within};
use crate::metric::{self, median};
use crate::svc_common::{TestEnv, call, connect_hello, wait_for};

/// `earful service connect` with no service running, until it has printed where the service accepts requests
/// (spec: within 2 s). Each sample has its own folders, so nothing is left from the one before.
#[test]
fn service_start_ms() {
    if !metric::enabled() {
        return;
    }
    let mut samples = Vec::new();
    for i in 0..SAMPLES {
        let env = TestEnv::new(&format!("perf-connect-{i}"));
        let started = now();
        let child = env
            .command(&["service", "connect", "--json"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let output = wait_within(child, "service connect", HANG);
        samples.push(ms_since(started));
        let value: Value =
            serde_json::from_slice(&output.stdout).expect("service connect prints JSON");
        assert_eq!(output.status.code(), Some(0), "{value}");
        assert!(value["url"].is_string(), "{value}");
        // Dropping the folders stops the service.
    }
    metric::record("service_start_ms", median(samples));
}

/// `service.stop` with `now` while a transcription runs, until the process has exited (spec: within 1 s).
#[tokio::test(flavor = "multi_thread")]
async fn exit_ms() {
    if !metric::enabled() {
        return;
    }
    let mut samples = Vec::new();
    for i in 0..SAMPLES {
        let env = TestEnv::new(&format!("perf-exit-{i}"));
        let script = env.root.join("perf-script.json");
        let held = json!([{"result": "text", "text": "held", "until": "never-created"}]);
        std::fs::write(
            &script,
            json!({"version": 1, "transcripts": held}).to_string(),
        )
        .unwrap();
        // The process is this test's own, so its exit is waited for, not polled.
        let child = env
            .command(&["serve", "--test-script", script.to_str().unwrap()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        let info = wait_for(|| env.connection().filter(|c| c.pid == pid))
            .expect("the service wrote no connection file");
        let mut ws = connect_hello(&info).await;
        let mut id = 10;
        let reply = call(&mut ws, id, "dictation.start", json!({"sink": "return"})).await;
        let session = reply["result"]["id"]
            .as_str()
            .expect("a dictation id")
            .to_owned();
        until_status(&mut ws, &mut id, |s| {
            s["sessions"][0]["state"] == "recording"
        })
        .await;
        id += 1;
        call(&mut ws, id, "dictation.finish", json!({"id": session})).await;
        until_status(&mut ws, &mut id, |s| {
            s["sessions"][0]["state"] == "transcribing"
        })
        .await;
        let stopped = now();
        id += 1;
        call(&mut ws, id, "service.stop", json!({"now": true})).await;
        let status = tokio::task::spawn_blocking(move || wait_within(child, "the service", HANG))
            .await
            .unwrap()
            .status;
        samples.push(ms_since(stopped));
        assert_eq!(status.code(), Some(0));
    }
    metric::record("exit_ms", median(samples));
}

fn entry(id: &str, base: &str, body: &[u8]) -> Entry {
    Entry {
        id: id.into(),
        file: format!("ggml-{id}.bin"),
        url: format!("{base}/ggml-{id}.bin"),
        sha256: Sha256::digest(body)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect(),
        size_bytes: body.len() as u64,
        english_only: false,
        cpu_only: false,
    }
}

/// `models.cancel` during a download whose server has sent its first bytes and then waits, until the install
/// reports `cancelled` (spec: within 1 s). The cancel must end the read at once, not when the next bytes come.
#[tokio::test(flavor = "multi_thread")]
async fn cancel_ms_download() {
    if !metric::enabled() {
        return;
    }
    let served: Vec<u8> = (0..64 * 1024).map(|i| (i * 7 % 251) as u8).collect();
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        chunk: 8 * 1024,
        chunk_delay: HANG,
        ..Behaviour::default()
    });
    let root = std::env::temp_dir().join(format!("perf-download-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let mut config = earful::config::defaults();
    config.model = "tiny".into();
    let mut options = Options::new(config);
    options.config_file = Some(root.join("config.toml"));
    options.models_dir = Some(root.join("models"));
    options.catalogue = Catalogue::new(vec![
        entry("tiny", &fixture.base, &[1]),
        entry("base", &fixture.base, &served),
    ]);
    options.fetch = Fetch {
        attempts: 1,
        allow_loopback_http: true,
        timeout: HANG,
        ..Fetch::default()
    };
    let server = Server::bind(options).await.unwrap();
    let info = server.connection_info();
    tokio::spawn(server.run(std::future::pending(), || {}));
    let mut ws = connect_hello(&info).await;
    call(
        &mut ws,
        1,
        "events.subscribe",
        json!({"topics": ["models"]}),
    )
    .await;
    let is_base = |m: &Value, state: &str| m["id"] == "base" && m["state"] == state;
    let mut samples = Vec::new();
    for i in 0..SAMPLES as u64 {
        let seen = fixture.seen().len();
        call(&mut ws, 10 + i * 2, "models.install", json!({"id": "base"})).await;
        until_event(&mut ws, "event.models", |m| is_base(m, "downloading")).await;
        // The server has the request, so the read that waits is under way.
        wait_for(|| (fixture.seen().len() > seen).then_some(()))
            .expect("the download never reached the server");
        let cancelled = now();
        let reply = call(&mut ws, 11 + i * 2, "models.cancel", json!({"id": "base"})).await;
        assert_eq!(reply["result"], json!({"cancelled": true}), "{reply}");
        until_event(&mut ws, "event.models", |m| is_base(m, "cancelled")).await;
        samples.push(ms_since(cancelled));
    }
    let _ = std::fs::remove_dir_all(&root);
    metric::record("cancel_ms.download", median(samples));
}
