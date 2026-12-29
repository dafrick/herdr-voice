//! Failures with real models in the service (design 16): a model download cut off and resumed, a download with
//! the wrong checksum, a corrupt and a missing model, and the service killed during transcription.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use earful::models::catalogue::{self, Catalogue, Entry};
use earful::models::download::Fetch;
use earful::paths::Paths;
use earful::runtime::{self, ConnectionInfo, InstanceLock};
use earful::server::{Options, Server};
use earful::session::testmode;
use earful::worker::WorkerTranscriber;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::common::{TINY, model, transcriber_in};
use crate::fixture_http::{self, Behaviour};
use crate::service::{AFTER_SPEECH, Then, dictate, heard, rt, script, speech};
use crate::svc_common::{TestEnv, call, connect_hello, recv, send, wait_for};

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn entry(id: &str, file: &str, base: &str, body: &[u8], sha256: String) -> Entry {
    Entry {
        id: id.into(),
        file: file.into(),
        url: format!("{base}/{file}"),
        sha256,
        size_bytes: body.len() as u64,
        english_only: false,
        cpu_only: false,
    }
}

/// An in-process service with its own folders, whose catalogue is `tiny` (served as `tiny`) and the VAD model,
/// each from a local fixture server, whose microphone plays `speech.wav`, and whose engine is the release worker.
struct Svc {
    info: ConnectionInfo,
    root: PathBuf,
    whisper: Arc<WorkerTranscriber>,
}

impl Svc {
    fn models_dir(&self) -> PathBuf {
        self.root.join("models")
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

async fn start(name: &str, tiny: Entry, vad: Entry) -> Svc {
    start_with(name, tiny, vad, |_| {}).await
}

/// [`start`], with `prepare` given the models folder first.
async fn start_with(name: &str, tiny: Entry, vad: Entry, prepare: impl FnOnce(&Path)) -> Svc {
    let root = std::env::temp_dir().join(format!("model-tests-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    prepare(&root.join("models"));
    let mut config = earful::config::defaults();
    config.model = "tiny".into();
    let mut options = Options::new(config);
    options.config_file = Some(root.join("config.toml"));
    options.models_dir = Some(root.join("models"));
    options.catalogue = Catalogue::new(vec![tiny]).with_vad(vad);
    options.fetch = Fetch {
        attempts: 3,
        retry_delay: Duration::from_millis(10),
        progress_interval: Duration::from_millis(250),
        timeout: Duration::from_secs(30),
        stall_window: Duration::from_secs(60),
        allow_loopback_http: true,
        proxy: None,
        panic_at: Default::default(),
        resolver_hangs: false,
    };
    // The worker and the service's own models; the microphone plays the fixture.
    let mut deps = testmode::scripted(&script(speech("silence"), json!([])), None).unwrap();
    let whisper = Arc::new(transcriber_in(&root.join("models"), None));
    deps.transcriber = whisper.clone();
    deps.model = None;
    options.engine = deps;
    let server = Server::bind(options).await.unwrap();
    let info = server.connection_info();
    tokio::spawn(server.run(std::future::pending(), || {}));
    Svc {
        info,
        root,
        whisper,
    }
}

/// The result of `method`, failing on an error.
async fn ok(info: &ConnectionInfo, method: &str, params: Value) -> Value {
    let mut ws = connect_hello(info).await;
    let reply = call(&mut ws, 7, method, params).await;
    reply
        .get("result")
        .cloned()
        .unwrap_or_else(|| panic!("{method} failed: {reply}"))
}

/// Installs `id` and returns its last `event.models`.
async fn install(info: &ConnectionInfo, id: &str) -> Value {
    let mut ws = connect_hello(info).await;
    let reply = call(
        &mut ws,
        1,
        "events.subscribe",
        json!({"topics": ["models"]}),
    )
    .await;
    assert!(reply.get("result").is_some(), "{reply}");
    let reply = call(&mut ws, 2, "models.install", json!({ "id": id })).await;
    assert!(reply.get("result").is_some(), "{reply}");
    loop {
        let msg = recv(&mut ws).await.expect("an install event");
        let p = &msg["params"];
        if msg["method"] == "event.models"
            && p["id"] == id
            && matches!(
                p["state"].as_str(),
                Some("installed" | "failed" | "cancelled")
            )
        {
            return p.clone();
        }
    }
}

/// The error data code of a `dictation.start`.
async fn start_error(info: &ConnectionInfo) -> Value {
    let mut ws = connect_hello(info).await;
    let reply = call(&mut ws, 8, "dictation.start", json!({"sink": "return"})).await;
    reply["error"]["data"]["code"].clone()
}

fn served_models() -> Option<(Vec<u8>, Vec<u8>)> {
    let tiny = fs::read(model(TINY)?).unwrap();
    let vad = fs::read(model(catalogue::VAD_FILE)?).unwrap();
    Some((tiny, vad))
}

#[test]
fn a_cut_download_resumes_and_the_model_transcribes() {
    let Some((tiny, vad)) = served_models() else {
        return;
    };
    let cut = 30 * 1024 * 1024;
    let tiny_server = fixture_http::serve(Behaviour {
        body: tiny.clone(),
        ranges: true,
        cut_after: vec![Some(cut)],
        chunk: 256 * 1024,
        etags: vec!["\"v1\"".into()],
        ..Behaviour::default()
    });
    let vad_server = fixture_http::serve(Behaviour {
        body: vad.clone(),
        chunk: 64 * 1024,
        ..Behaviour::default()
    });
    let tiny_entry = entry("tiny", TINY, &tiny_server.base, &tiny, sha256_hex(&tiny));
    let vad_entry = entry(
        catalogue::VAD_ID,
        catalogue::VAD_FILE,
        &vad_server.base,
        &vad,
        sha256_hex(&vad),
    );
    rt().block_on(async {
        let svc = start("resume", tiny_entry, vad_entry).await;
        assert_eq!(start_error(&svc.info).await, "error_model");

        // Cut off after 30 MB, resumed from there, checked and installed with the VAD model.
        let done = install(&svc.info, "tiny").await;
        assert_eq!(done["state"], "installed", "{done}");
        assert_eq!(
            tiny_server.requests(),
            [None, Some(format!("bytes={cut}-"))]
        );
        assert_eq!(svc.model_files(), [catalogue::VAD_FILE, TINY]);
        let ended = dictate(&svc.info, Then::Finish(AFTER_SPEECH)).await;
        assert_eq!(ended.outcome["code"], "returned", "{ended:?}");
        assert!(
            heard(&ended).contains(crate::engine::FIXTURE_WORD),
            "{ended:?}"
        );
    });
}

#[test]
fn a_damaged_model_fails_until_installing_it_again_replaces_it() {
    let Some((tiny, vad)) = served_models() else {
        return;
    };
    let tiny_server = fixture_http::serve(Behaviour {
        body: tiny.clone(),
        chunk: 256 * 1024,
        ..Behaviour::default()
    });
    let vad_server = fixture_http::serve(Behaviour {
        body: vad.clone(),
        ..Behaviour::default()
    });
    let tiny_entry = entry("tiny", TINY, &tiny_server.base, &tiny, sha256_hex(&tiny));
    let vad_entry = entry(
        catalogue::VAD_ID,
        catalogue::VAD_FILE,
        &vad_server.base,
        &vad,
        sha256_hex(&vad),
    );
    rt().block_on(async {
        // A model file of the right size but damaged, next to a good VAD model: its SHA-256 does not match, so
        // whisper.cpp never reads it. The start is refused, saying so, and the state needs a model
        // (harden-dependency-use design 3).
        let svc = start_with("damaged", tiny_entry, vad_entry, |models| {
            fs::create_dir_all(models).unwrap();
            fs::write(models.join(TINY), vec![0x55; tiny.len()]).unwrap();
            fs::write(models.join(catalogue::VAD_FILE), &vad).unwrap();
        })
        .await;
        let mut ws = connect_hello(&svc.info).await;
        let reply = call(&mut ws, 2, "dictation.start", json!({"sink": "return"})).await;
        assert_eq!(reply["error"]["data"]["code"], "error_model", "{reply}");
        let detail = reply["error"]["data"]["detail"]
            .as_str()
            .unwrap_or_default();
        assert!(detail.contains("model tiny is damaged"), "{detail}");
        let status = ok(&svc.info, "dictation.status", json!({})).await;
        assert_eq!(status["needs"], json!(["model"]), "{status}");
        assert_eq!(svc.whisper.loads(), 0, "the damaged file was loaded");
        assert_eq!(svc.whisper.starts(), 0, "nor was the worker started");

        // Installing it again checks it, finds the damage and downloads it anew; then it works.
        assert_eq!(install(&svc.info, "tiny").await["state"], "installed");
        assert_eq!(tiny_server.requests().len(), 1);
        let ended = dictate(&svc.info, Then::Finish(AFTER_SPEECH)).await;
        assert_eq!(ended.outcome["code"], "returned", "{ended:?}");
        assert!(
            heard(&ended).contains(crate::engine::FIXTURE_WORD),
            "{ended:?}"
        );

        // Removed: the service asks for a model and refuses to start.
        ok(&svc.info, "models.remove", json!({"id": "tiny"})).await;
        let status = ok(&svc.info, "dictation.status", json!({})).await;
        assert_eq!(status["needs"], json!(["model"]), "{status}");
        assert_eq!(start_error(&svc.info).await, "error_model");
    });
}

#[test]
fn a_reinstall_replaces_a_damaged_model_that_is_loaded() {
    let Some((tiny, vad)) = served_models() else {
        return;
    };
    let tiny_server = fixture_http::serve(Behaviour {
        body: tiny.clone(),
        chunk: 256 * 1024,
        ..Behaviour::default()
    });
    let vad_server = fixture_http::serve(Behaviour {
        body: vad.clone(),
        ..Behaviour::default()
    });
    let tiny_entry = entry("tiny", TINY, &tiny_server.base, &tiny, sha256_hex(&tiny));
    let vad_entry = entry(
        catalogue::VAD_ID,
        catalogue::VAD_FILE,
        &vad_server.base,
        &vad,
        sha256_hex(&vad),
    );
    rt().block_on(async {
        let svc = start("reloaded", tiny_entry, vad_entry).await;
        assert_eq!(install(&svc.info, "tiny").await["state"], "installed");
        let ended = dictate(&svc.info, Then::Finish(AFTER_SPEECH)).await;
        assert_eq!(ended.outcome["code"], "returned", "{ended:?}");
        assert_eq!(svc.whisper.whisper_loads(), 1);

        // Damaged in the weights while loaded: whisper.cpp has no checksum, so only `models.install` finds it.
        // It downloads the model again, and the next dictation loads the new file, not the copy in memory.
        let file = svc.models_dir().join(TINY);
        let mut damaged = fs::read(&file).unwrap();
        let middle = damaged.len() / 2;
        for b in &mut damaged[middle..middle + 4096] {
            *b ^= 0x5a;
        }
        fs::write(&file, &damaged).unwrap();
        assert_eq!(install(&svc.info, "tiny").await["state"], "installed");
        assert_eq!(tiny_server.requests().len(), 2, "downloaded again");
        let ended = dictate(&svc.info, Then::Finish(AFTER_SPEECH)).await;
        assert_eq!(ended.outcome["code"], "returned", "{ended:?}");
        assert!(
            heard(&ended).contains(crate::engine::FIXTURE_WORD),
            "{ended:?}"
        );
        assert_eq!(svc.whisper.whisper_loads(), 2, "the new file was loaded");
    });
}

#[test]
fn a_download_with_the_wrong_checksum_is_not_installed() {
    let Some((tiny, vad)) = served_models() else {
        return;
    };
    // One byte changed on the way: the size is right, the checksum is not.
    let mut changed = tiny.clone();
    changed[tiny.len() / 2] ^= 1;
    let tiny_server = fixture_http::serve(Behaviour {
        body: changed,
        chunk: 256 * 1024,
        ..Behaviour::default()
    });
    let vad_server = fixture_http::serve(Behaviour {
        body: vad.clone(),
        chunk: 64 * 1024,
        ..Behaviour::default()
    });
    let tiny_entry = entry("tiny", TINY, &tiny_server.base, &tiny, sha256_hex(&tiny));
    let vad_entry = entry(
        catalogue::VAD_ID,
        catalogue::VAD_FILE,
        &vad_server.base,
        &vad,
        sha256_hex(&vad),
    );
    rt().block_on(async {
        let svc = start("checksum", tiny_entry, vad_entry).await;
        let done = install(&svc.info, "tiny").await;
        assert_eq!(done["state"], "failed", "{done}");
        let detail = done["detail"].as_str().unwrap();
        assert!(detail.contains("SHA-256"), "{detail}");
        // Nothing of it is left; the VAD model, fetched first, is.
        assert_eq!(svc.model_files(), [catalogue::VAD_FILE]);
        let status = ok(&svc.info, "dictation.status", json!({})).await;
        assert_eq!(status["needs"], json!(["model"]), "{status}");
        assert_eq!(start_error(&svc.info).await, "error_model");
    });
}

/// Where the killed service keeps its files, for the child process.
const CHILD_ROOT: &str = "MODEL_TESTS_SERVICE_ROOT";

/// The service `killing_the_service_during_transcription_loses_nothing` starts in a process of its own and
/// kills: the release worker, the models in the test's folder, and `speech.wav` as the microphone.
#[test]
#[ignore = "started and killed by killing_the_service_during_transcription_loses_nothing"]
fn killed_service() {
    let Some(root) = std::env::var_os(CHILD_ROOT).map(PathBuf::from) else {
        return;
    };
    let paths = Paths {
        runtime_dir: root.join("run").join("earful"),
        config_file: root.join("config").join("earful").join("config.toml"),
        models_dir: root.join("data").join("earful").join("models"),
    };
    runtime::ensure_dir(&paths.runtime_dir).unwrap();
    let _lock = InstanceLock::acquire(&paths.runtime_dir).unwrap();
    let mut deps = testmode::scripted(
        &script(speech("silence"), json!([])),
        Some(paths.runtime_dir.clone()),
    )
    .unwrap();
    deps.transcriber = Arc::new(transcriber_in(&paths.models_dir, None));
    deps.model = None;
    let mut config = earful::config::defaults();
    config.model = "tiny".into();
    rt().block_on(async {
        let mut options = Options::for_paths(config, &paths);
        options.engine = deps;
        let server = Server::bind(options).await.unwrap();
        runtime::write_connection(&paths.runtime_dir, &server.connection_info()).unwrap();
        server.run(std::future::pending(), || {}).await;
    });
}

/// A child process, killed (SIGKILL) at the latest when dropped, so a failing test leaves no service behind.
struct Killed(std::process::Child);

impl Killed {
    fn kill(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Drop for Killed {
    fn drop(&mut self) {
        self.kill();
    }
}

fn copy_models(to: &Path) {
    fs::create_dir_all(to).unwrap();
    for name in [TINY, catalogue::VAD_FILE] {
        fs::copy(model(name).unwrap(), to.join(name)).unwrap();
    }
}

#[test]
fn killing_the_service_during_transcription_loses_nothing() {
    if model(TINY).is_none() {
        return;
    }
    let mut env = TestEnv::new("model-tests-killed");
    copy_models(&env.root.join("data").join("earful").join("models"));
    let mut child = Killed(
        Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "failures::killed_service", "--ignored"])
            .env(CHILD_ROOT, &env.root)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let pid = child.0.id();
    let info = wait_for(|| env.connection().filter(|i| i.pid == pid))
        .expect("the child service wrote no connection file");
    let last = rt().block_on(async {
        // One dictation delivered, so there is a last result to keep.
        let ended = dictate(&info, Then::Finish(AFTER_SPEECH)).await;
        assert_eq!(ended.outcome["code"], "returned", "{ended:?}");
        let last = ok(&info, "result.last", json!({})).await;
        // The next one is killed with the service, as soon as it transcribes.
        let mut ws = connect_hello(&info).await;
        call(&mut ws, 1, "events.subscribe", json!({"topics": ["state"]})).await;
        let reply = call(&mut ws, 2, "dictation.start", json!({"sink": "return"})).await;
        let id = reply["result"]["id"].clone();
        tokio::time::sleep(AFTER_SPEECH).await;
        let finish =
            json!({"jsonrpc": "2.0", "id": 3, "method": "dictation.finish", "params": {"id": id}});
        send(&mut ws, finish).await;
        loop {
            let msg = recv(&mut ws).await.expect("events");
            if msg["params"]["sessions"][0]["state"] == "transcribing" {
                break;
            }
        }
        child.kill();
        last
    });
    // The last result is the delivered one, whole; no file was left half-written.
    let file: Value =
        serde_json::from_slice(&fs::read(env.runtime_dir().join("last.json")).unwrap()).unwrap();
    assert_eq!(file, last);
    assert_eq!(
        env.runtime_files(),
        ["connection.json", "earful.lock", "last.json"]
    );
    // A new service starts over the dead one's lock and connection file, and still has the last result.
    let info = env.serve();
    assert_ne!(info.pid, pid);
    rt().block_on(async {
        assert_eq!(ok(&info, "result.last", json!({})).await, last);
        let status = ok(&info, "dictation.status", json!({})).await;
        assert_eq!(status["sessions"], json!([]), "{status}");
    });
    let mut models: Vec<String> = fs::read_dir(env.root.join("data").join("earful").join("models"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    models.sort();
    assert_eq!(models, [catalogue::VAD_FILE, TINY]);
}
