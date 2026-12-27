//! Config and models (tasks 3.1–3.3): `config.get`/`config.set`, the model installer and `State.needs`, with the
//! server in process and models served by a local fixture server (no internet), and the `earful config` and
//! `earful models` commands through the binary with private XDG folders.
// Empty without the `test-mode` feature (needs test mode: only it lets the downloader reach the local fixture server); `just earful-test` enables it.
#![cfg(feature = "test-mode")]

#[expect(
    dead_code,
    reason = "the shared helpers serve several test binaries; this one uses some"
)]
mod common;
mod fixture_http;
mod fixture_proxy;

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use common::*;
use earful::events::Hub;
use earful::models::catalogue::{Catalogue, Entry};
use earful::models::download::{Fetch, PanicAt};
use earful::runtime::ConnectionInfo;
use earful::server::{Options, Server};
use earful_proto::types::{Session, SessionState};
use fixture_http::Behaviour;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

fn mode(path: &Path) -> u32 {
    fs::metadata(path).unwrap().permissions().mode() & 0o777
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// A synthetic model file: not a real model, just bytes with a known checksum.
fn body(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i * 7 % 251) as u8).collect()
}

fn entry(id: &str, base: &str, body: &[u8]) -> Entry {
    Entry {
        id: id.into(),
        file: format!("ggml-{id}.bin"),
        url: format!("{base}/ggml-{id}.bin"),
        sha256: sha256_hex(body),
        size_bytes: body.len() as u64,
        english_only: id.ends_with(".en"),
        cpu_only: false,
    }
}

fn test_fetch() -> Fetch {
    Fetch {
        attempts: 3,
        retry_delay: Duration::from_millis(10),
        progress_interval: Duration::from_millis(250),
        timeout: Duration::from_secs(5),
        stall_window: Duration::from_secs(60),
        allow_loopback_http: true,
        proxy: None,
        panic_at: Default::default(),
        resolver_hangs: false,
    }
}

/// An in-process service with its own folders.
struct Svc {
    info: ConnectionInfo,
    hub: Hub,
    root: PathBuf,
}

impl Svc {
    fn config_file(&self) -> PathBuf {
        self.root.join("config").join("earful").join("config.toml")
    }

    fn models_dir(&self) -> PathBuf {
        self.root.join("data").join("earful").join("models")
    }

    fn model_files(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(self.models_dir())
            .map(|entries| {
                entries
                    .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }
}

impl Drop for Svc {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

/// Starts a service whose catalogue has `base` (served as `base_body`) and `tiny` (served as `tiny_body`), both
/// from `fixture`, and whose config selects `tiny` (`base` when `select_base`).
async fn start(name: &str, entries: Vec<Entry>, model: &str) -> Svc {
    start_with(name, Catalogue::new(entries), model).await
}

async fn start_with(name: &str, catalogue: Catalogue, model: &str) -> Svc {
    start_fetching(name, catalogue, model, test_fetch()).await
}

async fn start_fetching(name: &str, catalogue: Catalogue, model: &str, fetch: Fetch) -> Svc {
    start_holding(name, catalogue, model, fetch, &[]).await
}

/// A service whose models folder holds `files` (name, bytes) when it starts.
async fn start_holding(
    name: &str,
    catalogue: Catalogue,
    model: &str,
    fetch: Fetch,
    files: &[(&str, &[u8])],
) -> Svc {
    let root = std::env::temp_dir().join(format!("cfg-models-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let dir = root.join("data").join("earful").join("models");
    for (file, bytes) in files {
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(file), bytes).unwrap();
    }
    let mut config = earful::config::defaults();
    config.model = model.into();
    let mut options = Options::new(config);
    options.config_file = Some(root.join("config").join("earful").join("config.toml"));
    options.models_dir = Some(dir);
    options.catalogue = catalogue;
    options.fetch = fetch;
    let server = Server::bind(options).await.unwrap();
    let info = server.connection_info();
    let hub = server.hub();
    tokio::spawn(server.run(std::future::pending(), || {}));
    Svc { info, hub, root }
}

async fn subscribed(svc: &Svc, topics: Value) -> Ws {
    let mut ws = connect_hello(&svc.info).await;
    let reply = call(
        &mut ws,
        1000,
        "events.subscribe",
        json!({ "topics": topics }),
    )
    .await;
    assert_eq!(reply["result"], json!({}), "{reply}");
    ws
}

/// Collects `event.models` for `id` until it reaches `installed`, `failed` or `cancelled`.
async fn progress_until_done(ws: &mut Ws, id: &str) -> Vec<(Instant, Value)> {
    let mut events = Vec::new();
    loop {
        let Some(msg) = recv(ws).await else {
            panic!("no final model event; got {events:?}");
        };
        if msg["method"] != "event.models" || msg["params"]["id"] != id {
            continue;
        }
        let state = msg["params"]["state"].as_str().unwrap().to_string();
        events.push((Instant::now(), msg["params"].clone()));
        if state == "installed" || state == "failed" || state == "cancelled" {
            return events;
        }
    }
}

fn states(events: &[(Instant, Value)]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for (_, e) in events {
        let s = e["state"].as_str().unwrap().to_string();
        if out.last() != Some(&s) {
            out.push(s);
        }
    }
    out
}

fn busy_session() -> Session {
    Session {
        id: "s1".into(),
        state: SessionState::Recording,
        owner: "herdr-voice".into(),
        started_at: "2026-12-16T00:00:00Z".into(),
        recorded_ms: 1000,
        limit_ms: 300_000,
        target_label: "t7".into(),
        device: "system".into(),
    }
}

// ---------------------------------------------------------------------------------------------------------------
// 3.2 install, verify, select, progress

#[tokio::test(flavor = "multi_thread")]
async fn install_downloads_verifies_and_selects_with_throttled_progress() {
    let base = body(2 * 1024 * 1024);
    let fixture = fixture_http::serve(Behaviour {
        body: base.clone(),
        ranges: true,
        chunk: 32 * 1024,
        chunk_delay: Duration::from_millis(15),
        ..Behaviour::default()
    });
    let tiny = body(1000);
    let svc = start(
        "install",
        vec![
            entry("tiny", &fixture.base, &tiny),
            entry("base", &fixture.base, &base),
        ],
        "tiny",
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models", "state"])).await;
    let status = call(&mut ws, 2, "dictation.status", json!({})).await;
    assert_eq!(status["result"]["needs"], json!(["model"]));

    let started = Instant::now();
    let reply = call(&mut ws, 3, "models.install", json!({"id": "base"})).await;
    assert_eq!(reply["result"], json!({}), "{reply}");
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "install must return at once"
    );
    let events = progress_until_done(&mut ws, "base").await;
    let took = started.elapsed();

    assert_eq!(
        states(&events),
        ["downloading", "verifying", "installed"],
        "{events:?}"
    );
    let downloading: Vec<_> = events
        .iter()
        .filter(|(_, e)| e["state"] == "downloading")
        .collect();
    // Throttled: about one report per 250 ms, not one per chunk (64 chunks here).
    let most = (took.as_millis() / 250) as usize + 3;
    assert!(
        downloading.len() <= most,
        "{} reports in {took:?}",
        downloading.len()
    );
    assert!(downloading.len() >= 2, "{events:?}");
    let received: Vec<u64> = downloading
        .iter()
        .map(|(_, e)| e["received_bytes"].as_u64().unwrap())
        .collect();
    assert!(received.windows(2).all(|w| w[0] <= w[1]), "{received:?}");
    assert!(
        events
            .iter()
            .all(|(_, e)| e["total_bytes"] == base.len() as u64)
    );
    let last = &events.last().unwrap().1;
    assert_eq!(last["received_bytes"], base.len() as u64);
    assert!(last.get("detail").is_none());

    // The file is in place, readable, whole; no partial file is left.
    assert_eq!(svc.model_files(), ["ggml-base.bin"]);
    let installed = svc.models_dir().join("ggml-base.bin");
    assert_eq!(mode(&installed), 0o644);
    assert_eq!(
        sha256_hex(&fs::read(&installed).unwrap()),
        sha256_hex(&base)
    );

    // Selected, in memory and on disk, and the need is gone.
    let config = call(&mut ws, 4, "config.get", json!({})).await;
    assert_eq!(config["result"]["model"], "base");
    let on_disk = earful::config::load_with(
        &svc.config_file(),
        &Catalogue::new(vec![entry("tiny", "x", &tiny), entry("base", "x", &base)]),
    )
    .unwrap();
    assert_eq!(on_disk.model, "base");
    assert_eq!(mode(&svc.config_file()), 0o600);
    let status = call(&mut ws, 5, "dictation.status", json!({})).await;
    assert!(status["result"].get("needs").is_none(), "{status}");
    let list = call(&mut ws, 6, "models.list", json!({})).await;
    assert_eq!(
        list["result"],
        json!([
            {"id": "tiny", "size_bytes": 1000, "english_only": false, "installed": false, "selected": false, "companion": false},
            {"id": "base", "size_bytes": base.len(), "english_only": false, "installed": true, "selected": true, "companion": false},
        ])
    );
    assert_eq!(fixture.requests(), [None]);

    // Installing it again is safe: the file is checked, not downloaded again, and it is selected again.
    let reply = call(&mut ws, 7, "models.install", json!({"id": "base"})).await;
    assert_eq!(reply["result"], json!({}));
    let again = progress_until_done(&mut ws, "base").await;
    assert_eq!(states(&again), ["verifying", "installed"]);
    assert_eq!(fixture.requests().len(), 1);

    // Damaged on disk, at its size: listed as installed (listing does not hash), but installing it again finds
    // the damage and downloads it anew.
    let mut damaged = base.clone();
    damaged[1000] ^= 0xff;
    fs::write(&installed, &damaged).unwrap();
    let list = call(&mut ws, 8, "models.list", json!({})).await;
    assert_eq!(list["result"][1]["installed"], true);
    call(&mut ws, 9, "models.install", json!({"id": "base"})).await;
    let repaired = progress_until_done(&mut ws, "base").await;
    assert_eq!(
        repaired.last().unwrap().1["state"],
        "installed",
        "{repaired:?}"
    );
    assert!(
        states(&repaired).contains(&"downloading".to_string()),
        "{repaired:?}"
    );
    assert_eq!(fixture.requests().len(), 2);
    assert_eq!(
        sha256_hex(&fs::read(&installed).unwrap()),
        sha256_hex(&base)
    );
    assert_eq!(svc.model_files(), ["ggml-base.bin"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_damaged_model_is_removed_even_when_its_new_download_fails() {
    let served = body(256 * 1024);
    // Every attempt is cut off.
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        ranges: true,
        cut_after: vec![Some(1024), Some(1024), Some(1024)],
        chunk: 1024,
        ..Behaviour::default()
    });
    let svc = start(
        "damaged-fails",
        vec![entry("base", &fixture.base, &served)],
        "base",
    )
    .await;
    let mut damaged = served.clone();
    damaged[1000] ^= 0xff;
    fs::create_dir_all(svc.models_dir()).unwrap();
    fs::write(svc.models_dir().join("ggml-base.bin"), &damaged).unwrap();
    let mut ws = subscribed(&svc, json!(["models"])).await;
    let list = call(&mut ws, 2, "models.list", json!({})).await;
    assert_eq!(
        list["result"][0]["installed"], true,
        "listing does not hash"
    );

    call(&mut ws, 3, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    assert_eq!(events.last().unwrap().1["state"], "failed", "{events:?}");
    // The check proved the file damaged: it is gone, so the model is not installed and a model is needed.
    assert_eq!(svc.model_files(), Vec::<String>::new());
    let list = call(&mut ws, 4, "models.list", json!({})).await;
    assert_eq!(list["result"][0]["installed"], false);
    let status = call(&mut ws, 5, "dictation.status", json!({})).await;
    assert_eq!(status["result"]["needs"], json!(["model"]));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_installed_model_that_cannot_be_read_is_kept_and_the_install_fails() {
    // Nothing proves a file that cannot be read damaged: it stays, and the install says why it failed.
    let served = body(64 * 1024);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        ..Behaviour::default()
    });
    let svc = start(
        "unreadable",
        vec![entry("base", &fixture.base, &served)],
        "base",
    )
    .await;
    fs::create_dir_all(svc.models_dir()).unwrap();
    let file = svc.models_dir().join("ggml-base.bin");
    fs::write(&file, &served).unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
    let last = &events.last().unwrap().1;
    assert_eq!(last["state"], "failed", "{events:?}");
    assert!(
        last["detail"].as_str().unwrap().contains("cannot be read"),
        "{last}"
    );
    assert_eq!(svc.model_files(), ["ggml-base.bin"]);
    assert!(fixture.requests().is_empty(), "nothing downloaded");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_damaged_model_that_cannot_be_deleted_fails_the_install() {
    let served = body(64 * 1024);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        ..Behaviour::default()
    });
    let svc = start(
        "undeletable",
        vec![entry("base", &fixture.base, &served)],
        "base",
    )
    .await;
    fs::create_dir_all(svc.models_dir()).unwrap();
    let mut damaged = served.clone();
    damaged[10] ^= 0xff;
    fs::write(svc.models_dir().join("ggml-base.bin"), &damaged).unwrap();
    // A folder that cannot be written: the damaged file cannot be deleted.
    fs::set_permissions(svc.models_dir(), fs::Permissions::from_mode(0o555)).unwrap();
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    fs::set_permissions(svc.models_dir(), fs::Permissions::from_mode(0o755)).unwrap();
    let last = &events.last().unwrap().1;
    assert_eq!(last["state"], "failed", "{events:?}");
    let detail = last["detail"].as_str().unwrap();
    assert!(
        detail.contains("damaged") && detail.contains("could not be deleted"),
        "{last}"
    );
    assert!(fixture.requests().is_empty(), "nothing downloaded");
}

#[tokio::test(flavor = "multi_thread")]
async fn corrupted_download_is_deleted_and_not_selected() {
    let served = body(300 * 1024);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        ranges: true,
        chunk: 64 * 1024,
        ..Behaviour::default()
    });
    let mut expected = served.clone();
    expected[1000] ^= 0xff;
    let svc = start(
        "corrupt",
        vec![
            entry("tiny", &fixture.base, &[1]),
            entry("base", &fixture.base, &expected),
        ],
        "tiny",
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    let last = &events.last().unwrap().1;
    assert_eq!(last["state"], "failed");
    assert!(
        last["detail"].as_str().unwrap().contains("checksum"),
        "{last}"
    );
    assert_eq!(svc.model_files(), Vec::<String>::new());
    let config = call(&mut ws, 3, "config.get", json!({})).await;
    assert_eq!(config["result"]["model"], "tiny");
    let status = call(&mut ws, 4, "dictation.status", json!({})).await;
    assert_eq!(status["result"]["needs"], json!(["model"]));
    let list = call(&mut ws, 5, "models.list", json!({})).await;
    assert_eq!(list["result"][1]["installed"], false);
}

#[tokio::test(flavor = "multi_thread")]
async fn interrupted_download_resumes_with_a_range_request() {
    let served = body(512 * 1024);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        ranges: true,
        cut_after: vec![Some(200 * 1024)],
        chunk: 16 * 1024,
        etags: vec!["\"v1\"".into()],
        ..Behaviour::default()
    });
    let svc = start(
        "resume",
        vec![entry("base", &fixture.base, &served)],
        "base",
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    assert_eq!(events.last().unwrap().1["state"], "installed", "{events:?}");
    assert_eq!(
        fixture.requests(),
        [None, Some(format!("bytes={}-", 200 * 1024))]
    );
    assert_eq!(fixture.seen()[1].if_range.as_deref(), Some("\"v1\""));
    let file = fs::read(svc.models_dir().join("ggml-base.bin")).unwrap();
    assert_eq!(sha256_hex(&file), sha256_hex(&served));
    assert_eq!(svc.model_files(), ["ggml-base.bin"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn interrupted_download_restarts_when_the_server_ignores_ranges() {
    let served = body(512 * 1024);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        ranges: false,
        cut_after: vec![Some(100 * 1024)],
        chunk: 16 * 1024,
        ..Behaviour::default()
    });
    let svc = start(
        "restart",
        vec![entry("base", &fixture.base, &served)],
        "base",
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    assert_eq!(events.last().unwrap().1["state"], "installed", "{events:?}");
    assert_eq!(fixture.requests().len(), 2);
    let file = fs::read(svc.models_dir().join("ggml-base.bin")).unwrap();
    assert_eq!(sha256_hex(&file), sha256_hex(&served));
}

#[tokio::test(flavor = "multi_thread")]
async fn download_that_keeps_failing_ends_failed_without_a_partial_file() {
    let served = body(256 * 1024);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        ranges: true,
        cut_after: vec![Some(1024), Some(1024), Some(1024)],
        chunk: 1024,
        ..Behaviour::default()
    });
    let svc = start("cut", vec![entry("base", &fixture.base, &served)], "base").await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    let last = &events.last().unwrap().1;
    assert_eq!(last["state"], "failed");
    assert!(
        last["detail"]
            .as_str()
            .unwrap()
            .starts_with("the download failed"),
        "{last}"
    );
    assert_eq!(fixture.requests().len(), 3);
    assert_eq!(svc.model_files(), Vec::<String>::new());
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_stops_a_download_and_remove_refuses_it() {
    let served = body(1024 * 1024);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        ranges: true,
        chunk: 8 * 1024,
        chunk_delay: Duration::from_millis(20),
        ..Behaviour::default()
    });
    let svc = start(
        "cancel",
        vec![
            entry("tiny", &fixture.base, &[1]),
            entry("base", &fixture.base, &served),
        ],
        "tiny",
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    // Remove only deletes: while the model downloads it is refused, and the download goes on.
    let reply = call(&mut ws, 3, "models.remove", json!({"id": "base"})).await;
    assert_eq!(reply["error"]["data"]["code"], "busy", "{reply}");
    assert!(
        reply["error"]["data"]["detail"]
            .as_str()
            .unwrap()
            .contains("models.cancel")
    );
    let reply = call(&mut ws, 4, "models.cancel", json!({"id": "base"})).await;
    assert_eq!(reply["result"], json!({"cancelled": true}), "{reply}");
    let events = progress_until_done(&mut ws, "base").await;
    let last = &events.last().unwrap().1;
    assert_eq!(last["state"], "cancelled");
    assert_eq!(last["detail"], "the download was cancelled");
    assert!(last["received_bytes"].as_u64().unwrap() < served.len() as u64);
    assert_eq!(svc.model_files(), Vec::<String>::new());
    let config = call(&mut ws, 5, "config.get", json!({})).await;
    assert_eq!(config["result"]["model"], "tiny");
    // Nothing runs any more, so there is nothing to cancel.
    let reply = call(&mut ws, 6, "models.cancel", json!({"id": "base"})).await;
    assert_eq!(reply["result"], json!({"cancelled": false}));
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_interrupts_a_read_the_server_keeps_waiting() {
    // The server sends one chunk, then nothing for 20 s, inside the read timeout. A cancel ends the read at once
    // (the install's agent is shut down, harden-dependency-use design 7) instead of when the next bytes come.
    let served = body(64 * 1024);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        chunk: 8 * 1024,
        chunk_delay: Duration::from_secs(20),
        ..Behaviour::default()
    });
    let fetch = Fetch {
        timeout: Duration::from_secs(30),
        ..test_fetch()
    };
    let svc = start_fetching(
        "cancel-blocked",
        Catalogue::new(vec![
            entry("tiny", &fixture.base, &[1]),
            entry("base", &fixture.base, &served),
        ]),
        "tiny",
        fetch,
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let cancelled_at = Instant::now();
    let reply = call(&mut ws, 3, "models.cancel", json!({"id": "base"})).await;
    assert_eq!(reply["result"], json!({"cancelled": true}), "{reply}");
    let events = progress_until_done(&mut ws, "base").await;
    assert_eq!(events.last().unwrap().1["state"], "cancelled");
    assert!(
        cancelled_at.elapsed() < Duration::from_secs(1),
        "the cancel waited for the read: {:?}",
        cancelled_at.elapsed()
    );
    assert_eq!(svc.model_files(), Vec::<String>::new());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_transfer_that_drips_is_cut_by_the_stall_watchdog() {
    // 16 bytes every 50 ms: every read is well inside the read timeout, but far under 64 KiB per window, so each
    // attempt is cut and the install fails instead of running for ever.
    let served = body(64 * 1024);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        chunk: 16,
        chunk_delay: Duration::from_millis(50),
        ..Behaviour::default()
    });
    let fetch = Fetch {
        stall_window: Duration::from_millis(500),
        ..test_fetch()
    };
    let svc = start_fetching(
        "stall",
        Catalogue::new(vec![
            entry("tiny", &fixture.base, &[1]),
            entry("base", &fixture.base, &served),
        ]),
        "tiny",
        fetch,
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    let last = &events.last().unwrap().1;
    assert_eq!(last["state"], "failed", "{last}");
    assert!(
        last["detail"].as_str().unwrap().contains("stalled"),
        "{last}"
    );
    assert_eq!(fixture.seen().len(), 3, "each attempt was cut and retried");
    assert_eq!(svc.model_files(), Vec::<String>::new());
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_after_the_install_committed_is_false_and_the_model_stays() {
    let served = body(4096);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        ranges: true,
        chunk: 4096,
        ..Behaviour::default()
    });
    let svc = start(
        "cancel-late",
        vec![entry("base", &fixture.base, &served)],
        "base",
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    assert_eq!(events.last().unwrap().1["state"], "installed");
    let reply = call(&mut ws, 3, "models.cancel", json!({"id": "base"})).await;
    assert_eq!(reply["result"], json!({"cancelled": false}));
    assert_eq!(svc.model_files(), ["ggml-base.bin"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_while_waiting_for_a_dictation_leaves_nothing_installed() {
    let served = body(4096);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        ranges: true,
        chunk: 4096,
        ..Behaviour::default()
    });
    let svc = start(
        "cancel-wait",
        vec![
            entry("tiny", &fixture.base, &[1]),
            entry("base", &fixture.base, &served),
        ],
        "tiny",
    )
    .await;
    svc.hub.update_state(|s| s.sessions = vec![busy_session()]);
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    // It downloads and verifies, then waits for the dictation to end before it installs and selects.
    loop {
        let msg = recv(&mut ws).await.expect("progress");
        if msg["params"]["state"] == "verifying" {
            break;
        }
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        svc.model_files(),
        ["ggml-base.bin.partial"],
        "not installed while busy"
    );
    let reply = call(&mut ws, 3, "models.cancel", json!({"id": "base"})).await;
    assert_eq!(reply["result"], json!({"cancelled": true}));
    let events = progress_until_done(&mut ws, "base").await;
    assert_eq!(events.last().unwrap().1["state"], "cancelled");
    assert_eq!(svc.model_files(), Vec::<String>::new());
    svc.hub.update_state(|s| s.sessions.clear());
    let config = call(&mut ws, 4, "config.get", json!({})).await;
    assert_eq!(config["result"]["model"], "tiny");
}

#[tokio::test(flavor = "multi_thread")]
async fn install_waits_for_the_dictation_then_selects() {
    let served = body(4096);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        ranges: true,
        chunk: 4096,
        ..Behaviour::default()
    });
    let svc = start(
        "wait-select",
        vec![
            entry("tiny", &fixture.base, &[1]),
            entry("base", &fixture.base, &served),
        ],
        "tiny",
    )
    .await;
    svc.hub.update_state(|s| s.sessions = vec![busy_session()]);
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    let config = call(&mut ws, 3, "config.get", json!({})).await;
    assert_eq!(
        config["result"]["model"], "tiny",
        "not selected during the dictation"
    );
    svc.hub.update_state(|s| s.sessions.clear());
    let events = progress_until_done(&mut ws, "base").await;
    assert_eq!(events.last().unwrap().1["state"], "installed");
    let config = call(&mut ws, 4, "config.get", json!({})).await;
    assert_eq!(config["result"]["model"], "base");
}

/// Installs `base` from a fixture with `behaviour` and returns the last progress event and the fixture.
async fn install_from(
    name: &str,
    behaviour: Behaviour,
    size: Option<usize>,
) -> (Value, fixture_http::Fixture, Svc) {
    let served = behaviour.body.clone();
    let fixture = fixture_http::serve(behaviour);
    let mut model = entry("base", &fixture.base, &served);
    if let Some(size) = size {
        model.size_bytes = size as u64;
        model.sha256 = sha256_hex(&served[..size.min(served.len())]);
    }
    let svc = start(name, vec![model], "base").await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    (events.last().unwrap().1.clone(), fixture, svc)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_changed_file_restarts_the_download_through_if_range() {
    let served = body(256 * 1024);
    let (last, fixture, svc) = install_from(
        "if-range",
        Behaviour {
            body: served.clone(),
            ranges: true,
            cut_after: vec![Some(64 * 1024)],
            chunk: 16 * 1024,
            etags: vec!["\"v1\"".into(), "\"v2\"".into()],
            ..Behaviour::default()
        },
        None,
    )
    .await;
    assert_eq!(last["state"], "installed", "{last}");
    let seen = fixture.seen();
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[1].if_range.as_deref(), Some("\"v1\""));
    let file = fs::read(svc.models_dir().join("ggml-base.bin")).unwrap();
    assert_eq!(sha256_hex(&file), sha256_hex(&served));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_part_at_the_wrong_offset_starts_again() {
    let served = body(256 * 1024);
    let (last, fixture, svc) = install_from(
        "wrong-offset",
        Behaviour {
            body: served.clone(),
            ranges: true,
            cut_after: vec![Some(64 * 1024), Some(16 * 1024)],
            wrong_offset: vec![false, true],
            chunk: 16 * 1024,
            etags: vec!["\"v1\"".into()],
            ..Behaviour::default()
        },
        None,
    )
    .await;
    assert_eq!(last["state"], "installed", "{last}");
    assert_eq!(
        fixture.requests(),
        [None, Some(format!("bytes={}-", 64 * 1024)), None]
    );
    let file = fs::read(svc.models_dir().join("ggml-base.bin")).unwrap();
    assert_eq!(sha256_hex(&file), sha256_hex(&served));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_range_naming_another_total_fails() {
    let served = body(128 * 1024);
    let (last, _, svc) = install_from(
        "range-total",
        Behaviour {
            body: served,
            ranges: true,
            cut_after: vec![Some(16 * 1024)],
            chunk: 16 * 1024,
            etags: vec!["\"v1\"".into()],
            range_total: Some(100 * 1024),
            ..Behaviour::default()
        },
        None,
    )
    .await;
    assert_eq!(last["state"], "failed");
    assert!(
        last["detail"]
            .as_str()
            .unwrap()
            .contains("has 102400 bytes"),
        "{last}"
    );
    assert_eq!(svc.model_files(), Vec::<String>::new());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_body_larger_than_the_model_is_refused() {
    let served = body(64 * 1024);
    for (name, no_length) in [("oversized-length", false), ("oversized-stream", true)] {
        let (last, _, svc) = install_from(
            name,
            Behaviour {
                body: served.clone(),
                chunk: 8 * 1024,
                no_length,
                ..Behaviour::default()
            },
            Some(32 * 1024),
        )
        .await;
        assert_eq!(last["state"], "failed", "{name}");
        assert_eq!(
            last["detail"], "the server sent more data than the model's size",
            "{name}"
        );
        assert_eq!(svc.model_files(), Vec::<String>::new(), "{name}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stream_that_goes_on_after_the_model_is_refused() {
    // A body without a length that holds the model's bytes, pauses, and then goes on: the read that reaches the
    // model's size ends exactly there, so only reading on past it shows the body is larger. The pause lasts until
    // the service has reported holding the whole model.
    let served = body(64 * 1024);
    let size = 32 * 1024;
    let gate = fixture_http::Gate::default();
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        chunk: 8 * 1024,
        no_length: true,
        hold_at: Some((size, gate.clone())),
        ..Behaviour::default()
    });
    let model = entry("base", &fixture.base, &served[..size]);
    // The held read must not time out before the gate opens, or the model would install as if the bug were back.
    let fetch = Fetch {
        timeout: hang::HANG,
        ..test_fetch()
    };
    let svc = start_fetching("oversized-held", Catalogue::new(vec![model]), "base", fetch).await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let mut last = Value::Null;
    loop {
        let Some(msg) = recv(&mut ws).await else {
            panic!("no final model event; last {last}");
        };
        if msg["method"] != "event.models" || msg["params"]["id"] != "base" {
            continue;
        }
        last = msg["params"].clone();
        if last["received_bytes"] == size as u64 || last["state"] != "downloading" {
            break;
        }
    }
    gate.open();
    let events = progress_until_done(&mut ws, "base").await;
    let last = &events.last().unwrap().1;
    assert_eq!(last["state"], "failed", "{last}");
    assert_eq!(
        last["detail"], "the server sent more data than the model's size",
        "{last}"
    );
    assert_eq!(svc.model_files(), Vec::<String>::new());
}

#[tokio::test(flavor = "multi_thread")]
async fn redirects_are_followed_only_to_allowed_hosts_over_https() {
    let served = body(16 * 1024);
    // A relative redirect on the same (allowed, test-only) origin is followed.
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        chunk: 16 * 1024,
        redirect_to: Some("/ggml-base.bin".into()),
        ..Behaviour::default()
    });
    let mut model = entry("base", &fixture.base, &served);
    model.url = format!("{}/r/ggml-base.bin", fixture.base);
    let svc = start("redirect-ok", vec![model], "base").await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    assert_eq!(events.last().unwrap().1["state"], "installed");
    let paths: Vec<_> = fixture.seen().into_iter().map(|s| s.path).collect();
    assert_eq!(paths, ["/r/ggml-base.bin", "/ggml-base.bin"]);

    for (name, location, why) in [
        (
            "redirect-host",
            "https://evil.example/ggml-base.bin",
            "only Hugging Face's hosts",
        ),
        (
            "redirect-http",
            "http://huggingface.co/ggml-base.bin",
            "only HTTPS",
        ),
        (
            "redirect-port",
            "https://huggingface.co:8443/x",
            "default HTTPS port",
        ),
    ] {
        let fixture = fixture_http::serve(Behaviour {
            body: served.clone(),
            redirect_to: Some(location.into()),
            ..Behaviour::default()
        });
        let mut model = entry("base", &fixture.base, &served);
        model.url = format!("{}/r/ggml-base.bin", fixture.base);
        let svc = start(name, vec![model], "base").await;
        let mut ws = subscribed(&svc, json!(["models"])).await;
        call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
        let events = progress_until_done(&mut ws, "base").await;
        let last = &events.last().unwrap().1;
        assert_eq!(last["state"], "failed", "{name}");
        let detail = last["detail"].as_str().unwrap();
        assert!(
            detail.contains(why) && detail.contains(location),
            "{name}: {detail}"
        );
        assert_eq!(
            fixture.seen().len(),
            1,
            "{name}: no request to the refused host"
        );
        assert_eq!(svc.model_files(), Vec::<String>::new());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn downloads_through_a_proxy_keep_the_host_rules() {
    // Design 6, "Proxies": a proxy only carries the connection; every URL, the first and each redirect, is still
    // checked before anything is sent, so a redirect cannot reach another host through the proxy either.
    let served = body(16 * 1024);
    let proxy = fixture_proxy::serve();
    let fetch = || Fetch {
        proxy: Some(format!("http://someone:secret@{}", proxy.addr)),
        ..test_fetch()
    };
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        chunk: 16 * 1024,
        redirect_to: Some("/ggml-base.bin".into()),
        ..Behaviour::default()
    });
    let mut model = entry("base", &fixture.base, &served);
    model.url = format!("{}/r/ggml-base.bin", fixture.base);
    let svc = start_fetching("proxy-ok", Catalogue::new(vec![model]), "base", fetch()).await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    assert_eq!(events.last().unwrap().1["state"], "installed");
    let fixture_addr = fixture.base.trim_start_matches("http://").to_string();
    let seen = proxy.seen();
    assert!(
        !seen.is_empty(),
        "the download did not go through the proxy"
    );
    assert!(seen.iter().all(|c| c.target == fixture_addr), "{seen:?}");
    // The proxy's credentials reach the proxy (and only it: the fixture logs no such header).
    assert!(seen.iter().all(|c| c.authorization.is_some()), "{seen:?}");
    let paths: Vec<_> = fixture.seen().into_iter().map(|s| s.path).collect();
    assert_eq!(paths, ["/r/ggml-base.bin", "/ggml-base.bin"]);

    for (name, location, why) in [
        (
            "proxy-redirect-host",
            "https://evil.example/ggml-base.bin",
            "only Hugging Face's hosts",
        ),
        (
            "proxy-redirect-http",
            "http://huggingface.co/ggml-base.bin",
            "only HTTPS",
        ),
    ] {
        let proxy_before = proxy.seen().len();
        let fixture = fixture_http::serve(Behaviour {
            body: served.clone(),
            redirect_to: Some(location.into()),
            ..Behaviour::default()
        });
        let mut model = entry("base", &fixture.base, &served);
        model.url = format!("{}/r/ggml-base.bin", fixture.base);
        let svc = start_fetching(name, Catalogue::new(vec![model]), "base", fetch()).await;
        let mut ws = subscribed(&svc, json!(["models"])).await;
        call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
        let events = progress_until_done(&mut ws, "base").await;
        let last = &events.last().unwrap().1;
        assert_eq!(last["state"], "failed", "{name}");
        let detail = last["detail"].as_str().unwrap();
        assert!(
            detail.contains(why) && detail.contains(location),
            "{name}: {detail}"
        );
        let targets: Vec<String> = proxy.targets()[proxy_before..].to_vec();
        let fixture_addr = fixture.base.trim_start_matches("http://").to_string();
        assert_eq!(
            targets,
            [fixture_addr],
            "{name}: the proxy was asked only for the first, allowed URL"
        );
        assert_eq!(svc.model_files(), Vec::<String>::new());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_voice_activity_model_comes_with_the_first_model() {
    let vad_body = body(3000);
    let vad_fixture = fixture_http::serve(Behaviour {
        body: vad_body.clone(),
        chunk: 3000,
        ..Behaviour::default()
    });
    let base = body(8192);
    let fixture = fixture_http::serve(Behaviour {
        body: base.clone(),
        chunk: 8192,
        ..Behaviour::default()
    });
    let mut vad = entry("silero", &vad_fixture.base, &vad_body);
    vad.file = "ggml-silero.bin".into();
    let catalogue = Catalogue::new(vec![entry("base", &fixture.base, &base)]).with_vad(vad);
    let svc = start_with("vad", catalogue, "base").await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    assert_eq!(events.last().unwrap().1["state"], "installed");
    assert_eq!(svc.model_files(), ["ggml-base.bin", "ggml-silero.bin"]);
    let list = call(&mut ws, 3, "models.list", json!({})).await;
    assert_eq!(
        list["result"][1],
        json!({"id": "silero", "size_bytes": 3000, "english_only": false, "installed": true,
               "selected": false, "companion": true})
    );
    assert!(svc.hub.state().needs.is_empty());
    // The companion cannot be selected.
    let reply = call(
        &mut ws,
        4,
        "config.set",
        json!({"patch": {"model": "silero"}}),
    )
    .await;
    assert_eq!(reply["error"]["data"]["code"], "invalid_config", "{reply}");

    // A corrupt companion (right size, wrong bytes) counts as missing; the next install replaces it.
    let vad_path = svc.models_dir().join("ggml-silero.bin");
    let mut corrupt = vad_body.clone();
    corrupt[10] ^= 0xff;
    std::thread::sleep(Duration::from_millis(20));
    fs::write(&vad_path, &corrupt).unwrap();
    // Status and the list read only the hash cache, so the changed file is not known to be bad until it is
    // checked: here by the warm-up that a `config.set` starts (harden-dependency-use design 3).
    call(
        &mut ws,
        50,
        "config.set",
        json!({"patch": {"model": "base"}}),
    )
    .await;
    let mut status = Value::Null;
    let found = async {
        loop {
            status = call(&mut ws, 5, "dictation.status", json!({})).await;
            if status["result"]["needs"] == json!(["model"]) {
                break;
            }
            // timing: a poll interval, not a limit
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    if tokio::time::timeout(hang::HANG, found).await.is_err() {
        panic!("the damaged companion was never found: {status}");
    }
    let list = call(&mut ws, 6, "models.list", json!({})).await;
    assert_eq!(list["result"][1]["installed"], false);
    call(&mut ws, 7, "models.install", json!({"id": "base"})).await;
    progress_until_done(&mut ws, "base").await;
    assert_eq!(fs::read(&vad_path).unwrap(), vad_body);
    assert_eq!(
        fixture.seen().len(),
        1,
        "the installed Whisper model is not downloaded again"
    );
    assert_eq!(vad_fixture.seen().len(), 2);
    let status = call(&mut ws, 8, "dictation.status", json!({})).await;
    assert!(status["result"].get("needs").is_none(), "{status}");

    // It can be removed (not during a dictation) and installed on its own, which selects nothing.
    svc.hub.update_state(|s| s.sessions = vec![busy_session()]);
    let reply = call(&mut ws, 9, "models.remove", json!({"id": "silero"})).await;
    assert_eq!(reply["error"]["data"]["code"], "busy", "{reply}");
    svc.hub.update_state(|s| s.sessions.clear());
    let reply = call(&mut ws, 10, "models.remove", json!({"id": "silero"})).await;
    assert_eq!(reply["result"], json!({}));
    let status = call(&mut ws, 11, "dictation.status", json!({})).await;
    assert_eq!(status["result"]["needs"], json!(["model"]));
    call(&mut ws, 12, "models.install", json!({"id": "silero"})).await;
    let events = progress_until_done(&mut ws, "silero").await;
    assert_eq!(states(&events), ["downloading", "verifying", "installed"]);
    assert_eq!(svc.model_files(), ["ggml-base.bin", "ggml-silero.bin"]);
    let config = call(&mut ws, 13, "config.get", json!({})).await;
    assert_eq!(config["result"]["model"], "base");
    assert!(svc.hub.state().needs.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_model_damaged_before_the_service_starts_is_found_by_its_warm_up() {
    // harden-dependency-use design 3: the service checks the selected model when it starts, and tells
    // subscribers, without a status call, a `config.set` or a dictation.
    let good = body(4096);
    let mut damaged = good.clone();
    damaged[100] ^= 0xff;
    let base = entry("base", "http://127.0.0.1:9", &good);
    let svc = start_holding(
        "warm",
        Catalogue::new(vec![base]),
        "base",
        test_fetch(),
        &[("ggml-base.bin", &damaged)],
    )
    .await;
    let found = async {
        while svc.hub.state().needs.is_empty() {
            // timing: a poll interval, not a limit
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    assert!(
        tokio::time::timeout(hang::HANG, found).await.is_ok(),
        "the warm-up never found the damaged model"
    );
    let mut ws = subscribed(&svc, json!(["models"])).await;
    let list = call(&mut ws, 2, "models.list", json!({})).await;
    assert_eq!(list["result"][0]["installed"], false, "{list}");
}

#[tokio::test(flavor = "multi_thread")]
async fn unknown_model_ids_are_refused() {
    let svc = start(
        "unknown",
        vec![entry("base", "http://127.0.0.1:9", &[1])],
        "base",
    )
    .await;
    let mut ws = connect_hello(&svc.info).await;
    for (id, method) in [(2, "models.install"), (3, "models.remove")] {
        let reply = call(&mut ws, id, method, json!({"id": "huge"})).await;
        assert_eq!(reply["error"]["code"], 1010, "{reply}");
        assert_eq!(reply["error"]["data"]["code"], "model_not_found");
    }
}

// ---------------------------------------------------------------------------------------------------------------
// 3.3 needs

#[tokio::test(flavor = "multi_thread")]
async fn needs_follow_the_selected_model() {
    let base = body(4096);
    let fixture = fixture_http::serve(Behaviour {
        body: base.clone(),
        ranges: true,
        chunk: 4096,
        ..Behaviour::default()
    });
    let svc = start(
        "needs",
        vec![
            entry("base", &fixture.base, &base),
            entry("tiny", &fixture.base, &[1]),
        ],
        "base",
    )
    .await;
    assert_eq!(
        svc.hub.state().needs.len(),
        1,
        "a fresh service needs a model"
    );
    let mut ws = subscribed(&svc, json!(["models", "state"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    progress_until_done(&mut ws, "base").await;
    assert!(svc.hub.state().needs.is_empty());

    // Selecting a model that is not installed brings the need back, and an event says so.
    let reply = call(
        &mut ws,
        3,
        "config.set",
        json!({"patch": {"model": "tiny"}}),
    )
    .await;
    assert_eq!(reply["result"]["model"], "tiny", "{reply}");
    let event = loop {
        let msg = recv(&mut ws).await.expect("a state event");
        if msg["method"] == "event.state" && msg["params"]["needs"] == json!(["model"]) {
            break msg;
        }
    };
    assert_eq!(event["params"]["sessions"], json!([]));
    call(
        &mut ws,
        4,
        "config.set",
        json!({"patch": {"model": "base"}}),
    )
    .await;
    assert!(svc.hub.state().needs.is_empty());

    // Removing the selected model while idle is allowed and brings the need back.
    let reply = call(&mut ws, 5, "models.remove", json!({"id": "base"})).await;
    assert_eq!(reply["result"], json!({}));
    assert_eq!(svc.model_files(), Vec::<String>::new());
    let status = call(&mut ws, 6, "dictation.status", json!({})).await;
    assert_eq!(status["result"]["needs"], json!(["model"]));
    // Removing it again is safe.
    let reply = call(&mut ws, 7, "models.remove", json!({"id": "base"})).await;
    assert_eq!(reply["result"], json!({}));

    // A model file deleted behind Earful's back is noticed by the next status.
    call(&mut ws, 8, "models.install", json!({"id": "base"})).await;
    progress_until_done(&mut ws, "base").await;
    fs::remove_file(svc.models_dir().join("ggml-base.bin")).unwrap();
    let status = call(&mut ws, 9, "dictation.status", json!({})).await;
    assert_eq!(status["result"]["needs"], json!(["model"]));
}

// ---------------------------------------------------------------------------------------------------------------
// 3.1 config.get / config.set

#[tokio::test(flavor = "multi_thread")]
async fn config_set_validates_writes_atomically_and_applies() {
    let svc = start(
        "config",
        vec![
            entry("base", "http://127.0.0.1:9", &[1]),
            entry("tiny", "http://127.0.0.1:9", &[2]),
        ],
        "base",
    )
    .await;
    let mut ws = connect_hello(&svc.info).await;

    // Invalid values are refused, naming the setting; nothing is written.
    for (patch, field) in [
        (json!({"limit_s": 0}), "limit_s"),
        (json!({"model": "huge"}), "model"),
        (json!({"language": "klingon"}), "language"),
        (json!({"vocabulary": vec!["x"; 101]}), "vocabulary"),
        (
            json!({"vocabulary": ["ok", "y".repeat(81)]}),
            "vocabulary[1]",
        ),
        (json!({"rules": [{"from": "", "to": "x"}]}), "rules[0].from"),
        // Allowed origins are fully trusted, so a client cannot add one: only the config file can.
        (
            json!({"clients": {"allowed_origins": ["https://evil.example"]}}),
            "clients.allowed_origins",
        ),
        (json!({"clients": {}}), "clients.allowed_origins"),
        (json!({"device": ""}), "device"),
        (json!({"idle_exit_s": 0}), "idle_exit_s"),
        (json!({"clipboard_clear_s": 86_401}), "clipboard_clear_s"),
        (json!({"backend": "fast"}), "backend"),
    ] {
        let reply = call(&mut ws, 2, "config.set", json!({ "patch": patch })).await;
        assert_eq!(reply["error"]["code"], 1011, "{patch}: {reply}");
        assert_eq!(reply["error"]["data"]["code"], "invalid_config");
        let detail = reply["error"]["data"]["detail"].as_str().unwrap();
        assert!(detail.starts_with(&format!("{field}: ")), "{detail}");
    }
    assert!(!svc.config_file().exists());
    // A patch that is not even the right shape is invalid params.
    let reply = call(
        &mut ws,
        3,
        "config.set",
        json!({"patch": {"limit_s": "long"}}),
    )
    .await;
    assert_eq!(reply["error"]["code"], -32602);

    // A valid patch changes only what it names and is written with mode 0600.
    let reply = call(
        &mut ws,
        4,
        "config.set",
        json!({"patch": {"language": "de", "vocabulary": ["PostgreSQL"], "limit_s": 120,
                         "rules": [{"from": "cloud code", "to": "Claude Code"}]}}),
    )
    .await;
    let config = &reply["result"];
    assert_eq!(config["language"], "de", "{reply}");
    assert_eq!(config["model"], "base");
    assert_eq!(config["device"], "system");
    assert_eq!(mode(&svc.config_file()), 0o600);
    assert_eq!(mode(svc.config_file().parent().unwrap()), 0o700);
    let names: Vec<_> = fs::read_dir(svc.config_file().parent().unwrap())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names, ["config.toml"], "no temporary file is left");
    let get = call(&mut ws, 5, "config.get", json!({})).await;
    assert_eq!(&get["result"], config);
    let on_disk = earful::config::load_with(
        &svc.config_file(),
        &Catalogue::new(vec![entry("base", "x", &[1]), entry("tiny", "x", &[2])]),
    )
    .unwrap();
    assert_eq!(serde_json::to_value(on_disk).unwrap(), *config);

    // A refused origin stays refused.
    assert!(
        ws_connect(&svc.info.url, None, Some("https://evil.example"))
            .await
            .is_err()
    );

    // Origins written to the file while the service runs stay there when a client changes another setting, and
    // apply only once the service starts again.
    let text = fs::read_to_string(svc.config_file()).unwrap();
    assert!(text.contains("allowed_origins = []"), "{text}");
    fs::write(
        svc.config_file(),
        text.replace(
            "allowed_origins = []",
            "allowed_origins = [\"https://app.example\"]",
        ),
    )
    .unwrap();
    let reply = call(
        &mut ws,
        6,
        "config.set",
        json!({"patch": {"language": "fr"}}),
    )
    .await;
    assert_eq!(reply["result"]["language"], "fr", "{reply}");
    assert_eq!(reply["result"]["clients"]["allowed_origins"], json!([]));
    let on_disk = earful::config::load_with(
        &svc.config_file(),
        &Catalogue::new(vec![entry("base", "x", &[1]), entry("tiny", "x", &[2])]),
    )
    .unwrap();
    assert_eq!(on_disk.language, "fr");
    assert_eq!(on_disk.clients.allowed_origins, ["https://app.example"]);
    assert!(
        ws_connect(&svc.info.url, None, Some("https://app.example"))
            .await
            .is_err()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn config_set_and_removing_the_selected_model_are_busy_during_a_dictation() {
    let base = body(2048);
    let fixture = fixture_http::serve(Behaviour {
        body: base.clone(),
        ranges: true,
        chunk: 2048,
        ..Behaviour::default()
    });
    let svc = start(
        "busy",
        vec![
            entry("base", &fixture.base, &base),
            entry("tiny", &fixture.base, &[1]),
        ],
        "base",
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    progress_until_done(&mut ws, "base").await;

    // The session engine lists an active dictation in the state; that is what makes the service busy.
    svc.hub.update_state(|s| s.sessions = vec![busy_session()]);
    let reply = call(&mut ws, 3, "config.set", json!({"patch": {"limit_s": 60}})).await;
    assert_eq!(reply["error"]["code"], 1003, "{reply}");
    let data = &reply["error"]["data"];
    assert_eq!(data["code"], "busy");
    assert_eq!(data["owner"], "herdr-voice");
    assert_eq!(data["target_label"], "t7");
    assert!(
        !svc.config_file()
            .read_to_string_lossy()
            .contains("limit_s = 60")
    );
    let reply = call(&mut ws, 4, "models.remove", json!({"id": "base"})).await;
    assert_eq!(reply["error"]["data"]["code"], "busy", "{reply}");
    assert_eq!(svc.model_files(), ["ggml-base.bin"]);
    // Reading is fine while busy, and so is removing a model that is not selected.
    let get = call(&mut ws, 5, "config.get", json!({})).await;
    assert_eq!(get["result"]["limit_s"], 300);
    let reply = call(&mut ws, 6, "models.remove", json!({"id": "tiny"})).await;
    assert_eq!(reply["result"], json!({}));

    // Once the dictation ends, the same change goes through.
    svc.hub.update_state(|s| s.sessions.clear());
    let reply = call(&mut ws, 7, "config.set", json!({"patch": {"limit_s": 60}})).await;
    assert_eq!(reply["result"]["limit_s"], 60, "{reply}");
}

trait ReadLossy {
    fn read_to_string_lossy(&self) -> String;
}

impl ReadLossy for PathBuf {
    fn read_to_string_lossy(&self) -> String {
        fs::read(self)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default()
    }
}

// ---------------------------------------------------------------------------------------------------------------
// The CLI (no downloads: the built-in catalogue, --dry-run)

#[test]
fn cli_config_get_and_set() {
    let env = TestEnv::new("cli-config");
    let (code, value) = env.run_json(&["config", "get", "--json"]);
    assert_eq!(code, 0, "{value}");
    assert_eq!(value["model"], "base");
    assert_eq!(value["limit_s"], 300);

    // A dry run validates and shows the result without writing or starting anything.
    let config_file = env.root.join("config").join("earful").join("config.toml");
    let (code, value) = env.run_json(&[
        "config",
        "set",
        "limit_s=120",
        "language=de",
        "--dry-run",
        "--json",
    ]);
    assert_eq!(code, 0, "{value}");
    assert_eq!(value["dry_run"], true);
    assert_eq!(value["config"]["limit_s"], 120);
    assert_eq!(value["config"]["language"], "de");
    assert!(!config_file.exists());

    let (code, value) = env.run_json(&[
        "config",
        "set",
        "limit_s=120",
        "vocabulary=[\"PostgreSQL\", \"Kubernetes\"]",
        "clients.allowed_origins=[\"https://app.example\"]",
        "--json",
    ]);
    assert_eq!(code, 0, "{value}");
    assert_eq!(value["config"]["limit_s"], 120);
    assert_eq!(
        value["config"]["vocabulary"],
        json!(["PostgreSQL", "Kubernetes"])
    );
    assert_eq!(
        value["config"]["clients"]["allowed_origins"],
        json!(["https://app.example"])
    );
    assert!(
        value["note"]
            .as_str()
            .unwrap()
            .contains("applies when Earful next starts"),
        "{value}"
    );
    assert_eq!(mode(&config_file), 0o600);
    // The CLI wrote the origin to the file itself; the running service takes it at its next start.
    assert!(
        fs::read_to_string(&config_file)
            .unwrap()
            .contains("https://app.example")
    );
    let (_, value) = env.run_json(&["config", "get", "--json"]);
    assert_eq!(value["limit_s"], 120);
    assert_eq!(value["clients"]["allowed_origins"], json!([]));
    env.run(&["service", "stop", "--now"]);
    let (_, value) = env.run_json(&["config", "get", "--json"]);
    assert_eq!(
        value["clients"]["allowed_origins"],
        json!(["https://app.example"])
    );
    // When the service refuses the other keys, the origins are not saved either.
    let (code, value) = env.run_json(&[
        "config",
        "set",
        "clients.allowed_origins=[\"https://other.example\"]",
        "limit_s=0",
        "--json",
    ]);
    assert_eq!(code, 1, "{value}");
    assert!(
        !fs::read_to_string(&config_file)
            .unwrap()
            .contains("https://other.example")
    );
    // Alone, it needs no service; removing an origin says it stays allowed until a restart.
    env.run(&["service", "stop", "--now"]);
    let (code, value) = env.run_json(&["config", "set", "clients.allowed_origins=[]", "--json"]);
    assert_eq!(code, 0, "{value}");
    assert_eq!(value["config"]["clients"]["allowed_origins"], json!([]));
    assert_eq!(value["config"]["limit_s"], 120);
    assert!(
        value["note"]
            .as_str()
            .unwrap()
            .contains("A removed origin stays allowed until Earful restarts"),
        "{value}"
    );
    let (code, value) =
        env.run_json(&["config", "set", "clients.allowed_origins=[\"*\"]", "--json"]);
    assert_eq!(code, 1, "{value}");
    assert_eq!(value["error"]["code"], "invalid_config");

    // Invalid values fail with the setting named, exit 1, and change nothing.
    let (code, value) = env.run_json(&["config", "set", "limit_s=0", "--json"]);
    assert_eq!(code, 1, "{value}");
    assert_eq!(value["error"]["code"], "invalid_config");
    assert!(
        value["error"]["message"]
            .as_str()
            .unwrap()
            .starts_with("limit_s: "),
        "{value}"
    );
    let (code, value) = env.run_json(&["config", "set", "colour=blue", "--json"]);
    assert_eq!(code, 2, "{value}");
    assert!(
        value["error"]["message"]
            .as_str()
            .unwrap()
            .contains("colour"),
        "{value}"
    );
    let (code, _) = env.run_json(&["config", "set", "--json"]);
    assert_eq!(code, 2);
    let (_, value) = env.run_json(&["config", "get", "--json"]);
    assert_eq!(value["limit_s"], 120);

    // The backend is chosen when the service starts: setting it says so.
    let out = env.run(&["config", "set", "backend=cpu"]);
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(out.status.success(), "{text}");
    assert!(text.contains("backend: cpu"), "{text}");
    assert!(text.contains("applies when Earful next starts"), "{text}");
    let (_, value) = env.run_json(&["config", "get", "--json"]);
    assert_eq!(value["backend"], "cpu");
    env.run(&["service", "stop", "--now"]);
}

#[test]
fn cli_models_list_install_dry_run_and_remove() {
    let env = TestEnv::new("cli-models");
    let (code, value) = env.run_json(&["models", "list", "--json"]);
    assert_eq!(code, 0, "{value}");
    assert_eq!(
        value["total"], 10,
        "nine Whisper models and the voice activity model"
    );
    let companion = value["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["companion"] == true)
        .expect("the voice activity model is listed");
    assert_eq!(companion["id"], "silero-v6.2.0");
    assert_eq!(companion["size_bytes"], 885_098);
    assert_eq!(companion["selected"], false);
    assert_eq!(value["needs"], json!(["model"]));
    let base = value["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == "base")
        .unwrap();
    assert_eq!(base["selected"], true);
    assert_eq!(base["installed"], false);
    assert_eq!(base["size_bytes"], 147_951_465);

    let (code, value) = env.run_json(&["models", "install", "tiny.en", "--dry-run", "--json"]);
    assert_eq!(code, 0, "{value}");
    assert_eq!(value["dry_run"], true);
    assert_eq!(value["id"], "tiny.en");
    assert_eq!(value["size_bytes"], 77_704_715);
    assert_eq!(
        value["sha256"],
        "921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f"
    );
    assert!(
        value["url"]
            .as_str()
            .unwrap()
            .starts_with("https://huggingface.co/")
    );
    assert!(
        value["path"]
            .as_str()
            .unwrap()
            .ends_with("/data/earful/models/ggml-tiny.en.bin")
    );

    let (code, value) = env.run_json(&["models", "install", "huge", "--dry-run", "--json"]);
    assert_eq!(code, 1, "{value}");
    assert_eq!(value["error"]["code"], "model_not_found");

    let (code, value) = env.run_json(&["models", "remove", "tiny", "--dry-run", "--json"]);
    assert_eq!(code, 0, "{value}");
    assert_eq!(value["dry_run"], true);
    assert_eq!(value["installed"], false);

    let (code, value) = env.run_json(&["models", "remove", "tiny", "--json"]);
    assert_eq!(code, 0, "{value}");
    assert_eq!(value["removed"], "tiny");
    let (code, value) = env.run_json(&["models", "cancel", "tiny", "--json"]);
    assert_eq!(code, 0, "{value}");
    assert_eq!(value, json!({"id": "tiny", "cancelled": false}));
    let (code, value) = env.run_json(&["models", "cancel", "huge", "--json"]);
    assert_eq!(code, 1, "{value}");
    assert_eq!(value["error"]["code"], "model_not_found");
    env.run(&["service", "stop", "--now"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_ends_an_install_that_waits_for_its_connection_within_a_second() {
    // A proxy that takes the connection and never answers the CONNECT: the request is still being set up, where
    // shutting the agent down does not reach (like a resolver that never answers). The cancel still ends the
    // install within a second.
    let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let proxy = format!("http://{}", silent.local_addr().unwrap());
    let held = std::thread::spawn(move || {
        silent
            .incoming()
            .take(1)
            .filter_map(Result::ok)
            .collect::<Vec<_>>()
    });
    let fetch = Fetch {
        timeout: Duration::from_secs(30),
        proxy: Some(proxy),
        ..test_fetch()
    };
    let svc = start_fetching(
        "cancel-connect",
        Catalogue::new(vec![
            entry("tiny", "http://127.0.0.1:9", &[1]),
            entry("base", "http://127.0.0.1:9", &body(4096)),
        ]),
        "tiny",
        fetch,
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let cancelled_at = Instant::now();
    let reply = call(&mut ws, 3, "models.cancel", json!({"id": "base"})).await;
    assert_eq!(reply["result"], json!({"cancelled": true}), "{reply}");
    let events = progress_until_done(&mut ws, "base").await;
    assert_eq!(events.last().unwrap().1["state"], "cancelled");
    assert!(
        cancelled_at.elapsed() < Duration::from_secs(1),
        "the cancel waited for the connection: {:?}",
        cancelled_at.elapsed()
    );
    drop(held);
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_ends_an_install_whose_name_lookup_never_answers_within_a_second() {
    // A resolver that does not answer: `Agent::shutdown` does not reach name resolution, so only waiting for the
    // request beside it lets the cancel end the install.
    let fetch = Fetch {
        timeout: Duration::from_secs(30),
        resolver_hangs: true,
        ..test_fetch()
    };
    let svc = start_fetching(
        "cancel-resolve",
        Catalogue::new(vec![
            entry("tiny", "http://127.0.0.1:9", &[1]),
            entry("base", "https://huggingface.co", &body(4096)),
        ]),
        "tiny",
        fetch,
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let cancelled_at = Instant::now();
    let reply = call(&mut ws, 3, "models.cancel", json!({"id": "base"})).await;
    assert_eq!(reply["result"], json!({"cancelled": true}), "{reply}");
    let events = progress_until_done(&mut ws, "base").await;
    assert_eq!(events.last().unwrap().1["state"], "cancelled");
    assert!(
        cancelled_at.elapsed() < Duration::from_secs(1),
        "the cancel waited for the name lookup: {:?}",
        cancelled_at.elapsed()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_body_whose_end_never_comes_is_cut_by_the_watchdog() {
    // Part of the file in one chunk, then trailer lines every 100 ms for ever: each read gets bytes in time, and
    // ureq keeps reading inside one `read` call, so only a watchdog beside the read can end the attempt.
    let served = body(64 * 1024);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        chunked_then_trailers: Some((1024, Duration::from_millis(100))),
        ..Behaviour::default()
    });
    let fetch = Fetch {
        stall_window: Duration::from_millis(500),
        ..test_fetch()
    };
    let svc = start_fetching(
        "trailers",
        Catalogue::new(vec![
            entry("tiny", &fixture.base, &[1]),
            entry("base", &fixture.base, &served),
        ]),
        "tiny",
        fetch,
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = tokio::time::timeout(hang::HANG, progress_until_done(&mut ws, "base"))
        .await
        .expect("the attempt was never cut");
    let last = &events.last().unwrap().1;
    assert_eq!(last["state"], "failed", "{last}");
    assert!(
        last["detail"].as_str().unwrap().contains("stalled"),
        "{last}"
    );
    assert_eq!(svc.model_files(), Vec::<String>::new());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_whole_file_whose_response_never_ends_is_installed_once_the_watchdog_ends_it() {
    // The whole file in one chunk, then trailers for ever: whether more of the body comes is never known, so the
    // read after the file is ended by the watchdog, and the file, whose SHA-256 matches, is installed.
    let served = body(64 * 1024);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        chunked_then_trailers: Some((served.len(), Duration::from_millis(100))),
        ..Behaviour::default()
    });
    let fetch = Fetch {
        // timing: the watchdog under test ends the read after the file; its window is the behaviour checked
        stall_window: Duration::from_millis(500),
        ..test_fetch()
    };
    let svc = start_fetching(
        "whole-then-trailers",
        Catalogue::new(vec![
            entry("tiny", &fixture.base, &[1]),
            entry("base", &fixture.base, &served),
        ]),
        "tiny",
        fetch,
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = tokio::time::timeout(hang::HANG, progress_until_done(&mut ws, "base"))
        .await
        .expect("the install waited for the end of the response");
    assert_eq!(events.last().unwrap().1["state"], "installed");
    assert_eq!(fixture.seen().len(), 1, "one attempt");
}

#[tokio::test(flavor = "multi_thread")]
async fn attempts_that_make_progress_do_not_use_up_the_retries() {
    // Each response is cut after 1.5 MiB of a 4 MiB file, and only two attempts are allowed: each one moves the
    // download on, so it resumes until it is complete.
    let served = body(4 * 1024 * 1024);
    let cut = 3 * 512 * 1024;
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        ranges: true,
        etags: vec!["\"v1\"".into()],
        cut_after: vec![Some(cut), Some(cut), Some(cut)],
        chunk: 64 * 1024,
        ..Behaviour::default()
    });
    let fetch = Fetch {
        attempts: 2,
        ..test_fetch()
    };
    let svc = start_fetching(
        "progress-resets",
        Catalogue::new(vec![
            entry("tiny", &fixture.base, &[1]),
            entry("base", &fixture.base, &served),
        ]),
        "tiny",
        fetch,
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    assert_eq!(
        events.last().unwrap().1["state"],
        "installed",
        "{:?}",
        events.last()
    );
    assert_eq!(fixture.seen().len(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_panic_under_the_models_lock_fails_that_install_and_the_next_one_works() {
    let served = body(4096);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        ..Behaviour::default()
    });
    let fetch = test_fetch();
    *fetch.panic_at.lock().unwrap() = Some(PanicAt::InCommit);
    let svc = start_fetching(
        "panic-commit",
        Catalogue::new(vec![
            entry("tiny", &fixture.base, &[1]),
            entry("base", &fixture.base, &served),
        ]),
        "tiny",
        fetch,
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    let last = &events.last().unwrap().1;
    assert_eq!(last["state"], "failed", "{last}");
    assert_eq!(
        last["detail"],
        "the install stopped unexpectedly; try again"
    );
    assert_eq!(
        svc.model_files(),
        Vec::<String>::new(),
        "the partial file stayed"
    );
    // The lock the panic poisoned does not stop the next install.
    let reply = call(&mut ws, 3, "models.install", json!({"id": "base"})).await;
    assert!(reply.get("error").is_none(), "{reply}");
    let events = progress_until_done(&mut ws, "base").await;
    assert_eq!(events.last().unwrap().1["state"], "installed");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_panic_after_the_install_committed_reports_it_installed() {
    let served = body(4096);
    let fixture = fixture_http::serve(Behaviour {
        body: served.clone(),
        ..Behaviour::default()
    });
    let fetch = test_fetch();
    *fetch.panic_at.lock().unwrap() = Some(PanicAt::AfterCommit);
    let svc = start_fetching(
        "panic-after-commit",
        Catalogue::new(vec![
            entry("tiny", &fixture.base, &[1]),
            entry("base", &fixture.base, &served),
        ]),
        "tiny",
        fetch,
    )
    .await;
    let mut ws = subscribed(&svc, json!(["models"])).await;
    call(&mut ws, 2, "models.install", json!({"id": "base"})).await;
    let events = progress_until_done(&mut ws, "base").await;
    assert_eq!(
        events.last().unwrap().1["state"],
        "installed",
        "{:?}",
        events.last()
    );
    assert_eq!(svc.model_files(), vec!["ggml-base.bin".to_string()]);
}

#[tokio::test(flavor = "multi_thread")]
async fn partial_files_a_stopped_service_left_are_removed_when_it_starts() {
    let svc = start_holding(
        "stale-partial",
        Catalogue::new(vec![entry("tiny", "http://127.0.0.1:9", &[1])]),
        "tiny",
        test_fetch(),
        &[("ggml-base.bin.partial", b"half"), ("ggml-tiny.bin", &[1])],
    )
    .await;
    assert_eq!(svc.model_files(), vec!["ggml-tiny.bin".to_string()]);
}
