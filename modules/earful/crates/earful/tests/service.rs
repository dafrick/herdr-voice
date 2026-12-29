//! The service shell end to end (tasks 2.1–2.4): the `earful` binary with private XDG folders, and the server
//! in process where a test needs to drive the state.

#[expect(
    dead_code,
    reason = "the shared helpers serve several test binaries; this one uses some"
)]
mod common;
#[expect(
    dead_code,
    reason = "the proxy fixture serves several test binaries; this one uses some"
)]
mod fixture_proxy;

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::time::{Duration, Instant};

use common::*;
use earful::runtime::{self, ConnectionInfo};
use serde_json::{Value, json};

const SECOND: Duration = Duration::from_secs(1);

/// What this build reports as its version: the crate's, or in a test-mode build the fixed one.
fn reported_version() -> &'static str {
    if cfg!(feature = "test-mode") {
        "0.1.0"
    } else {
        env!("CARGO_PKG_VERSION")
    }
}

fn mode(path: &std::path::Path) -> u32 {
    fs::metadata(path).unwrap().permissions().mode() & 0o777
}

fn runtime_rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}

// ---------------------------------------------------------------------------------------------------------------
// 2.1 serve, handshake, access

#[test]
fn serve_writes_private_files_and_answers_hello() {
    let mut env = TestEnv::new("hello");
    let info = env.serve();
    assert!(info.url.starts_with("ws://127.0.0.1:"), "{}", info.url);
    assert_eq!(info.token.len(), 64);
    assert_eq!(mode(&env.runtime_dir()), 0o700);
    assert_eq!(mode(&env.runtime_dir().join("connection.json")), 0o600);
    assert_eq!(mode(&env.runtime_dir().join("earful.lock")), 0o600);
    runtime_rt().block_on(async {
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        send(&mut ws, hello_request(&info.token, "1.0")).await;
        let reply = recv(&mut ws).await.unwrap();
        let result = &reply["result"];
        assert_eq!(result["protocol"], earful_proto::PROTOCOL_VERSION);
        assert_eq!(result["service_version"], reported_version());
        assert!(result["features"].is_array());
        // `hello` reports the sinks this build delivers to.
        let mut want = vec!["return", "clipboard"];
        if cfg!(feature = "sink-herdr") {
            want.push("herdr-terminal");
        }
        assert_eq!(result["sinks"], json!(want));
        assert_eq!(result["backend"], "cpu");
        // No model is installed in a fresh data folder (task 3.3).
        let status = call(&mut ws, 2, "dictation.status", json!({})).await;
        assert_eq!(
            status["result"],
            json!({"sessions": [], "last_outcome": null, "needs": ["model"]})
        );
    });
}

/// A service that speaks protocol 1.0.0, as Earful 0.1.0-rc.1 does: it answers `hello` the way `negotiate` does
/// for 1.0.0, `dictation.status` with an idle state and `service.stop` with `{}`, and records each request.
/// `pid` is the process the connection file names (a stand-in, as `service stop` may signal it).
fn fake_service_1_0(env: &TestEnv, pid: u32) -> std::sync::Arc<std::sync::Mutex<Vec<Value>>> {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let info = ConnectionInfo {
        url: format!("ws://{}", listener.local_addr().unwrap()),
        token: "f".repeat(64),
        pid,
    };
    runtime::ensure_dir(&env.runtime_dir()).unwrap();
    // A service holds the instance lock while its connection file is there; the CLI checks that first.
    let lock = runtime::InstanceLock::acquire(&env.runtime_dir()).unwrap();
    runtime::write_connection(&env.runtime_dir(), &info).unwrap();
    let log = seen.clone();
    std::thread::spawn(move || {
        let _lock = lock;
        runtime_rt().block_on(async move {
            let listener = tokio::net::TcpListener::from_std(listener).unwrap();
            while let Ok((stream, _)) = listener.accept().await {
                let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                    continue;
                };
                while let Some(Ok(Message::Text(text))) = ws.next().await {
                    let request: Value = serde_json::from_str(&text).unwrap();
                    log.lock().unwrap().push(request.clone());
                    let reply = match request["method"].as_str() {
                        Some("hello") => {
                            let wanted = request["params"]["protocol"].as_str().unwrap_or_default();
                            match earful::server::negotiate("1.0.0", wanted) {
                                Ok(()) => json!({"jsonrpc": "2.0", "id": request["id"], "result": {
                                    "service_version": "0.1.0-rc.1", "protocol": "1.0.0", "features": [],
                                    "sinks": ["return"], "backend": "cpu"}}),
                                Err(_) => json!({"jsonrpc": "2.0", "id": request["id"], "error": {
                                    "code": 1001, "message": "protocol too old",
                                    "data": {"code": "protocol_too_old", "service_protocol": "1.0.0",
                                             "client_protocol": wanted}}}),
                            }
                        }
                        Some("dictation.status") => json!({"jsonrpc": "2.0", "id": request["id"],
                            "result": {"sessions": [], "last_outcome": null}}),
                        _ => json!({"jsonrpc": "2.0", "id": request["id"], "result": {}}),
                    };
                    if ws.send(Message::text(reply.to_string())).await.is_err() {
                        break;
                    }
                }
            }
        });
    });
    seen
}

#[test]
fn the_cli_works_with_a_service_that_speaks_protocol_1_0() {
    // An older Earful still running when a newer one is installed (the rc.1 service and a later CLI): the CLI
    // asks for the protocol it needs, not the one it was built with, so it can still see and stop that service.
    let env = TestEnv::new("old-service");
    let mut stand_in = std::process::Command::new("sleep")
        .arg("60")
        .spawn()
        .unwrap();
    let seen = fake_service_1_0(&env, stand_in.id());
    let (code, status) = env.run_json(&["status", "--json"]);
    assert_eq!(code, 0, "{status}");
    assert_eq!(status["running"], true, "{status}");
    let output = env.run(&["service", "stop"]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let seen = seen.lock().unwrap();
    let hello = seen
        .iter()
        .find(|r| r["method"] == "hello")
        .expect("a hello");
    assert_eq!(hello["params"]["protocol"], "1.0", "{hello}");
    assert!(
        seen.iter().any(|r| r["method"] == "service.stop"),
        "{seen:?}"
    );
    let _ = stand_in.kill();
    let _ = stand_in.wait();
    // And this build's own service accepts what the CLI asks for.
    assert!(
        earful::server::negotiate(
            earful_proto::PROTOCOL_VERSION,
            earful::client::NEEDED_PROTOCOL
        )
        .is_ok()
    );
}

#[test]
fn the_backend_is_refused_by_a_service_before_1_3() {
    let env = TestEnv::new("old-service-backend");
    let mut stand_in = std::process::Command::new("sleep")
        .arg("60")
        .spawn()
        .unwrap();
    let _seen = fake_service_1_0(&env, stand_in.id());
    let (code, out) = env.run_json(&["config", "set", "backend=cpu", "--json"]);
    assert_eq!(code, 1, "{out}");
    assert_eq!(
        out["error"]["message"], "The running Earful (protocol 1.0.0) has no backend",
        "{out}"
    );
    let _ = stand_in.kill();
    let _ = stand_in.wait();
}

#[test]
fn a_setting_an_older_running_service_lacks_is_refused_not_ignored() {
    // Right after an upgrade the old service still runs: it would drop `clipboard_clear_s` and reply with its
    // config, so the person would believe a delay was set that never was.
    let env = TestEnv::new("old-service-key");
    let mut stand_in = std::process::Command::new("sleep")
        .arg("60")
        .spawn()
        .unwrap();
    let seen = fake_service_1_0(&env, stand_in.id());
    let (code, out) = env.run_json(&["config", "set", "clipboard_clear_s=0", "--json"]);
    assert_eq!(code, 1, "{out}");
    assert_eq!(out["error"]["code"], "service_too_old", "{out}");
    assert_eq!(
        out["error"]["message"], "The running Earful (protocol 1.0.0) has no clipboard_clear_s",
        "{out}"
    );
    assert!(
        out["error"]["hint"]
            .as_str()
            .unwrap()
            .contains("earful service stop"),
        "{out}"
    );
    assert!(
        !seen
            .lock()
            .unwrap()
            .iter()
            .any(|r| r["method"] == "config.set"),
        "the patch was sent"
    );
    let _ = stand_in.kill();
    let _ = stand_in.wait();
}

#[test]
fn first_message_must_be_hello_with_the_token() {
    let mut env = TestEnv::new("token");
    let info = env.serve();
    runtime_rt().block_on(async {
        // No hello: the connection closes and nothing starts.
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        send(&mut ws, json!({"jsonrpc": "2.0", "id": 1, "method": "dictation.start", "params": {"sink": "return"}}))
            .await;
        assert!(closes(&mut ws).await);

        // A token from an earlier start.
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        send(&mut ws, hello_request(&"0".repeat(64), "1.0")).await;
        assert!(closes(&mut ws).await);

        // No token at all.
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        send(&mut ws, json!({"jsonrpc": "2.0", "id": 1, "method": "hello",
                             "params": {"client": {"name": "t", "version": "0"}, "protocol": "1.0"}}))
        .await;
        assert!(closes(&mut ws).await);

        // A binary frame first.
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        futures_util::SinkExt::send(&mut ws, tokio_tungstenite::tungstenite::Message::binary(vec![1, 2])).await.unwrap();
        assert!(closes(&mut ws).await);

        // The service still serves a client with the token.
        let mut ws = connect_hello(&info).await;
        let status = call(&mut ws, 2, "dictation.status", json!({})).await;
        assert_eq!(status["result"]["sessions"], json!([]));
    });
}

#[test]
fn a_first_message_over_4_kib_or_with_extra_members_is_refused() {
    let mut env = TestEnv::new("hellosize");
    let info = env.serve();
    runtime_rt().block_on(async {
        // A valid hello padded with whitespace past 4 KiB: refused before it is parsed.
        let padded = format!(
            "{}{}",
            hello_request(&info.token, "1.0"),
            " ".repeat(5 * 1024)
        );
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        futures_util::SinkExt::send(
            &mut ws,
            tokio_tungstenite::tungstenite::Message::text(padded),
        )
        .await
        .unwrap();
        let closed = tokio::time::timeout(SECOND, futures_util::StreamExt::next(&mut ws)).await;
        let Ok(Some(Ok(tokio_tungstenite::tungstenite::Message::Close(Some(frame))))) = closed
        else {
            panic!("an oversize hello was not closed with a close frame: {closed:?}")
        };
        assert_eq!(
            frame.code,
            tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Size,
            "{frame:?}"
        );
        // A hello with a member JSON-RPC does not have.
        let mut extra = hello_request(&info.token, "1.0");
        extra["extra"] = json!("x");
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        send(&mut ws, extra).await;
        assert!(
            recv(&mut ws).await.is_none(),
            "a hello with an extra member was answered"
        );
        // A token longer than any the service makes.
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        send(&mut ws, hello_request(&format!("{}0", info.token), "1.0")).await;
        assert!(recv(&mut ws).await.is_none());
        // Just under the limit is fine.
        let fits = format!(
            "{}{}",
            hello_request(&info.token, "1.0"),
            " ".repeat(3 * 1024)
        );
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        futures_util::SinkExt::send(&mut ws, tokio_tungstenite::tungstenite::Message::text(fits))
            .await
            .unwrap();
        let reply = recv(&mut ws).await.expect("a reply to a hello under 4 KiB");
        assert!(reply.get("result").is_some(), "{reply}");
    });
}

#[test]
fn the_helpers_wait_for_a_slow_service_up_to_the_hang_ceiling() {
    // A fake service that answers hello 30 s late, on a paused clock: the clock jumps to the next timer whenever
    // the runtime is idle, so this takes no real time. A helper with a shorter limit than the ceiling fails here.
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .start_paused(true)
        .build()
        .unwrap();
    rt.block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let info = ConnectionInfo {
            url: format!("ws://{}", listener.local_addr().unwrap()),
            token: "t".into(),
            pid: std::process::id(),
        };
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let hello = recv(&mut ws).await.expect("hello");
            // timing: the fake's delay, on the paused clock
            tokio::time::sleep(Duration::from_secs(30)).await;
            send(
                &mut ws,
                json!({"jsonrpc": "2.0", "id": hello["id"], "result": {}}),
            )
            .await;
            let status = recv(&mut ws).await.expect("a call");
            // timing: the fake's delay, on the paused clock
            tokio::time::sleep(Duration::from_secs(30)).await;
            send(
                &mut ws,
                json!({"jsonrpc": "2.0", "id": status["id"], "result": {}}),
            )
            .await;
            closes(&mut ws).await;
        });
        let mut ws = connect_hello(&info).await;
        let reply = call(&mut ws, 2, "dictation.status", json!({})).await;
        assert_eq!(reply["result"], json!({}));
    });
}

#[test]
fn a_typed_hello_still_answers_slow_clients_and_later_protocols() {
    let mut env = TestEnv::new("hellotyped");
    let info = env.serve();
    runtime_rt().block_on(async {
        // A client from a later protocol is told so before the close, so it can ask the person to update.
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        send(&mut ws, hello_request(&info.token, "99.0")).await;
        let reply = recv(&mut ws).await.expect("a version error reply");
        assert!(reply.get("error").is_some(), "{reply}");
        assert!(closes(&mut ws).await);
        // A client that waits 100 ms after the handshake is still in time.
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        send(&mut ws, hello_request(&info.token, "1.0")).await;
        let reply = recv(&mut ws).await.expect("a reply to a slow hello");
        assert!(reply.get("result").is_some(), "{reply}");
    });
}

#[test]
fn foreign_host_and_origin_are_refused() {
    let mut env = TestEnv::new("origin");
    env.write_config("[clients]\nallowed_origins = [\"https://app.example\"]\n");
    let info = env.serve();
    let port = info.url.rsplit(':').next().unwrap().to_string();
    runtime_rt().block_on(async {
        assert!(
            ws_connect(&info.url, Some("evil.example"), None)
                .await
                .is_err()
        );
        assert!(
            ws_connect(&info.url, Some(&format!("evil.example:{port}")), None)
                .await
                .is_err()
        );
        assert!(
            ws_connect(&info.url, Some("127.0.0.1:1"), None)
                .await
                .is_err()
        );
        assert!(
            ws_connect(&info.url, None, Some("https://example.com"))
                .await
                .is_err()
        );
        assert!(ws_connect(&info.url, None, Some("null")).await.is_err());
        // An allowed origin, and no origin (not a browser), pass the handshake.
        assert!(
            ws_connect(&info.url, None, Some("https://app.example"))
                .await
                .is_ok()
        );
        assert!(ws_connect(&info.url, None, None).await.is_ok());
    });
}

#[test]
fn web_page_refused_when_no_origin_is_allowed() {
    let mut env = TestEnv::new("noorigin");
    let info = env.serve();
    runtime_rt().block_on(async {
        assert!(
            ws_connect(&info.url, None, Some("https://example.com"))
                .await
                .is_err()
        );
    });
}

#[test]
fn oversize_message_closes_only_that_connection() {
    let mut env = TestEnv::new("size");
    let info = env.serve();
    runtime_rt().block_on(async {
        let mut other = connect_hello(&info).await;
        let mut ws = connect_hello(&info).await;
        let big = format!(
            r#"{{"jsonrpc":"2.0","id":2,"method":"dictation.status","params":{{"x":"{}"}}}}"#,
            "a".repeat(1024 * 1024)
        );
        let _ = futures_util::SinkExt::send(
            &mut ws,
            tokio_tungstenite::tungstenite::Message::text(big),
        )
        .await;
        assert!(closes(&mut ws).await);
        // Just under the limit is fine.
        let fits = format!(
            r#"{{"jsonrpc":"2.0","id":3,"method":"dictation.status","params":{{"x":"{}"}}}}"#,
            "a".repeat(1024 * 1024 - 200)
        );
        let mut ws = connect_hello(&info).await;
        send(&mut ws, serde_json::from_str(&fits).unwrap()).await;
        assert!(recv(&mut ws).await.is_some());
        let status = call(&mut other, 9, "dictation.status", json!({})).await;
        assert!(status.get("result").is_some());
    });
}

#[test]
fn protocol_versions_are_negotiated() {
    let mut env = TestEnv::new("protocol");
    let info = env.serve();
    runtime_rt().block_on(async {
        let ask = |protocol: &'static str| {
            let info = info.clone();
            async move {
                let mut ws = ws_connect(&info.url, None, None).await.unwrap();
                send(&mut ws, hello_request(&info.token, protocol)).await;
                let reply = recv(&mut ws).await.unwrap();
                (reply, ws)
            }
        };
        let (reply, mut ws) = ask("1.9").await;
        assert_eq!(reply["error"]["code"], 1001);
        assert_eq!(reply["error"]["data"]["code"], "protocol_too_old");
        assert_eq!(
            reply["error"]["data"]["service_protocol"],
            earful_proto::PROTOCOL_VERSION
        );
        assert_eq!(reply["error"]["data"]["client_protocol"], "1.9");
        assert!(closes(&mut ws).await);
        let (reply, _) = ask("2.0").await;
        assert_eq!(reply["error"]["data"]["code"], "protocol_too_old");
        let (reply, mut ws) = ask("0.9").await;
        assert_eq!(reply["error"]["code"], 1002);
        assert_eq!(reply["error"]["data"]["code"], "protocol_too_new");
        assert_eq!(reply["error"]["data"]["client_protocol"], "0.9");
        assert!(closes(&mut ws).await);
        let (reply, _) = ask("1.0.7").await;
        assert_eq!(reply["result"]["protocol"], earful_proto::PROTOCOL_VERSION);
    });
}

#[test]
fn dispatch_answers_every_method() {
    let mut env = TestEnv::new("dispatch");
    let info = env.serve();
    runtime_rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        let config = call(&mut ws, 2, "config.get", json!({})).await;
        assert_eq!(config["result"]["idle_exit_s"], 600);
        assert_eq!(config["result"]["clients"]["allowed_origins"], json!([]));
        // Without a model installed, a start fails before anything records.
        let start = call(&mut ws, 3, "dictation.start", json!({"sink": "return"})).await;
        assert_eq!(start["error"]["data"]["code"], "error_model");
        let last = call(&mut ws, 10, "result.last", json!({})).await;
        assert_eq!(last["result"], Value::Null);
        let unknown = call(&mut ws, 4, "dictation.dance", json!({})).await;
        assert_eq!(
            unknown["error"],
            json!({"code": -32601, "message": "Method not found"})
        );
        let bad = call(
            &mut ws,
            5,
            "events.subscribe",
            json!({"topics": ["weather"]}),
        )
        .await;
        assert_eq!(bad["error"]["code"], -32602);
        let again = call(
            &mut ws,
            6,
            "hello",
            hello_request(&info.token, "1.0")["params"].clone(),
        )
        .await;
        assert_eq!(again["error"]["code"], -32600);
        send(&mut ws, json!("not an object")).await;
        let invalid = recv(&mut ws).await.unwrap();
        assert_eq!(invalid["error"]["code"], -32600);
        // A notification gets no reply; the next call still does.
        send(
            &mut ws,
            json!({"jsonrpc": "2.0", "method": "dictation.status"}),
        )
        .await;
        let status = call(&mut ws, 7, "dictation.status", json!({})).await;
        assert!(status.get("result").is_some());
    });
}

/// Release builds have no test mode: the flag does not exist, which is a usage error (exit 2).
#[cfg(not(feature = "test-mode"))]
#[test]
fn release_build_refuses_a_test_script() {
    let env = TestEnv::new("noscript");
    let output = env.run(&[
        "serve",
        "--test-script",
        "/nonexistent/script.json",
        "--json",
    ]);
    assert_eq!(output.status.code(), Some(2));
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["error"]["code"], "usage");
    assert!(env.connection().is_none());
}

#[test]
fn backend_gpu_in_a_build_without_gpu_support_runs_on_the_cpu_and_says_why() {
    // Review of #132: a CPU-only build (Nix, development) with `backend = "gpu"`.
    let env = TestEnv::new("gpu-no-support");
    env.write_config("backend = \"gpu\"\n");
    let child = env
        .command(&["serve"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let pid = child.id();
    let info = wait_for(|| env.connection().filter(|i| i.pid == pid))
        .expect("the service wrote no connection file");
    runtime_rt().block_on(async {
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        send(&mut ws, hello_request(&info.token, "1.3")).await;
        let reply = recv(&mut ws).await.unwrap();
        assert_eq!(reply["result"]["backend"], "cpu", "{reply}");
        assert_eq!(reply["result"]["backends"], json!(["cpu"]), "{reply}");
    });
    let (code, _) = env.run_json(&["service", "stop", "--json"]);
    assert_eq!(code, 0);
    let output = child.wait_with_output().unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains(
            "earful: warning: backend = gpu in config.toml, but this Earful has no GPU support"
        ),
        "{stderr}"
    );
}

#[test]
fn a_connection_that_followed_events_logs_who_closed_it() {
    // #47: herdr-app drops a mod that reads too slowly with a close frame that has no code. Earful's log says so,
    // so a dropped connection is never a mystery again. One-shot connections (the CLI's) leave no line.
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::Message;
    let env = TestEnv::new("ended-log");
    let child = env
        .command(&["serve"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let pid = child.id();
    let info = wait_for(|| env.connection().filter(|i| i.pid == pid))
        .expect("the service wrote no connection file");
    runtime_rt().block_on(async {
        let mut ws = connect_hello_as(&info, "popup").await;
        call(&mut ws, 2, "events.subscribe", json!({"topics": ["state"]})).await;
        ws.send(Message::Close(None)).await.unwrap();
        assert!(closes(&mut ws).await);
        let mut once = connect_hello_as(&info, "one-shot").await;
        call(&mut once, 2, "dictation.status", json!({})).await;
        drop(once);
    });
    let (code, _) = env.run_json(&["service", "stop", "--json"]);
    assert_eq!(code, 0);
    let output = child.wait_with_output().unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("(popup) ended: the client closed it (no code)"),
        "{stderr}"
    );
    assert!(!stderr.contains("(one-shot) ended"), "{stderr}");
    assert!(!stderr.contains("(cli) ended"), "{stderr}");
}

#[test]
fn downloads_use_the_proxy_from_the_environment_and_log_it_without_credentials() {
    // Design 6, "Proxies": `HTTPS_PROXY` (and `ALL_PROXY`, `HTTP_PROXY`) are honoured for model downloads, and the
    // service says so on stderr, naming the proxy's host and port but never its credentials. The fake proxy
    // refuses every target but the loopback, so nothing reaches the internet.
    let env = TestEnv::new("proxy-env");
    let proxy = fixture_proxy::serve();
    let child = env
        .command(&["serve"])
        .env(
            "HTTPS_PROXY",
            format!("http://someone:secret@{}", proxy.addr),
        )
        // SOCKS, which this build cannot use, is skipped for the HTTP proxy rather than bypassed.
        .env("ALL_PROXY", "socks5://127.0.0.1:9")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let pid = child.id();
    let info = wait_for(|| env.connection().filter(|i| i.pid == pid))
        .expect("the service wrote no connection file");
    runtime_rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        let reply = call(&mut ws, 2, "models.install", json!({"id": "tiny"})).await;
        assert!(reply.get("result").is_some(), "{reply}");
    });
    let connects = wait_for(|| {
        let seen = proxy.seen();
        (!seen.is_empty()).then_some(seen)
    })
    .expect("the download did not go through the proxy");
    assert_eq!(connects[0].target, "huggingface.co:443");
    let _ = std::process::Command::new("kill")
        .arg(pid.to_string())
        .status();
    let output = child.wait_with_output().unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains(&format!("through the proxy {}", proxy.addr)),
        "{stderr}"
    );
    assert!(
        !stderr.contains("secret") && !stderr.contains("someone"),
        "{stderr}"
    );
}

#[test]
fn a_socks_proxy_alone_fails_the_download_instead_of_going_direct() {
    let env = TestEnv::new("proxy-socks");
    let child = env
        .command(&["serve"])
        .env("ALL_PROXY", "socks5h://someone:secret@127.0.0.1:9")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let pid = child.id();
    let info = wait_for(|| env.connection().filter(|i| i.pid == pid))
        .expect("the service wrote no connection file");
    let detail = runtime_rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        call(
            &mut ws,
            2,
            "events.subscribe",
            json!({"topics": ["models"]}),
        )
        .await;
        let reply = call(&mut ws, 3, "models.install", json!({"id": "tiny"})).await;
        assert!(reply.get("result").is_some(), "{reply}");
        loop {
            let event = recv(&mut ws).await.expect("no failed event");
            if event["method"] == "event.models" && event["params"]["state"] == "failed" {
                return event["params"]["detail"].as_str().unwrap().to_string();
            }
        }
    });
    assert!(
        detail.contains("ALL_PROXY") && detail.contains("SOCKS"),
        "{detail}"
    );
    assert!(!detail.contains("secret"), "{detail}");
    let _ = std::process::Command::new("kill")
        .arg(pid.to_string())
        .status();
    let output = child.wait_with_output().unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!stderr.contains("through the proxy"), "{stderr}");
    assert!(!stderr.contains("secret"), "{stderr}");
}

#[test]
fn second_instance_exits() {
    let mut env = TestEnv::new("second");
    let first = env.serve();
    let output = env.run(&["serve", "--json"]);
    assert_eq!(output.status.code(), Some(0));
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value, json!({"running": true, "started": false}));
    assert_eq!(env.connection(), Some(first));
}

#[test]
fn a_second_instance_leaves_the_running_services_clipboard_tools_alone() {
    // The running service serves a copy that is to be cleared (a `wl-copy` it recorded). A second `serve` that
    // loses the race for the lock must not stop it: only the lock holder stops what a crashed service left.
    let mut env = TestEnv::new("second-clip");
    env.serve();
    let mut tool = env.fakes.spawn(
        std::process::Command::new("sleep")
            .arg("infinity")
            .stdin(std::process::Stdio::null()),
    );
    let stat = fs::read_to_string(format!("/proc/{}/stat", tool.id())).unwrap();
    let start = stat[stat.rfind(')').unwrap() + 1..]
        .split_whitespace()
        .nth(19)
        .unwrap()
        .to_string();
    let record = env.runtime_dir().join("clipboard-served");
    fs::write(&record, format!("{} {start}\n", tool.id())).unwrap();
    let output = env.run(&["serve", "--json"]);
    assert_eq!(output.status.code(), Some(0));
    assert_eq!(
        tool.try_wait().unwrap(),
        None,
        "the second instance stopped the running service's clipboard tool"
    );
    assert!(
        record.exists(),
        "the second instance removed the running service's record"
    );
    tool.kill().unwrap();
    tool.wait().unwrap();
}

// ---------------------------------------------------------------------------------------------------------------
// 2.2 CLI

#[test]
fn version_and_status_do_not_start_the_service() {
    let env = TestEnv::new("readonly");
    let (code, version) = env.run_json(&["version", "--json"]);
    assert_eq!(code, 0);
    assert_eq!(version["version"], reported_version());
    assert_eq!(version["protocol"], earful_proto::PROTOCOL_VERSION);
    // The service links no engine: what ggml was built for is each worker build's (isolate-speech-engine design 13).
    assert!(version.get("cpu_features").is_none(), "{version}");
    // The worker's report-only mode (isolate-speech-engine design 13): its version and sandbox, no service.
    let cpu = &version["worker"]["builds"]["cpu"];
    assert!(cpu["cpu_features"].is_array(), "{version}");
    assert_eq!(cpu["version"], env!("CARGO_PKG_VERSION"), "{version}");
    assert!(cpu["sandbox"]["confined"].is_array(), "{version}");
    // Where the service's log is (add-service-log design 3), also before any service wrote it.
    assert_eq!(
        version["log"],
        env.log_file().to_str().unwrap(),
        "{version}"
    );
    let (code, status) = env.run_json(&["status", "--json"]);
    assert_eq!(code, 0);
    assert_eq!(status, json!({"running": false}));
    let home = env.run(&[]);
    assert_eq!(home.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&home.stdout).contains("running: false"));
    let (code, stop) = env.run_json(&["service", "stop", "--json"]);
    assert_eq!(code, 0);
    assert_eq!(stop, json!({"running": false}));
    std::thread::sleep(Duration::from_millis(300));
    assert!(env.connection().is_none());
    assert_eq!(env.runtime_files(), Vec::<String>::new());
}

#[test]
fn first_request_starts_the_service() {
    let env = TestEnv::new("first");
    let started = Instant::now();
    let (code, value) = env.run_json(&["service", "connect", "--json"]);
    assert_eq!(code, 0, "{value}");
    assert!(started.elapsed() < Duration::from_secs(3));
    let info = env.connection().unwrap();
    assert_eq!(value, json!({"url": info.url, "token": info.token}));
    assert!(pid_alive(info.pid));
    let (_, status) = env.run_json(&["status", "--json"]);
    assert_eq!(status["running"], true);
    assert_eq!(status["pid"], info.pid);
    assert_eq!(status["state"]["sessions"], json!([]));
    // Connecting again reaches the same service.
    let (_, again) = env.run_json(&["service", "connect", "--json"]);
    assert_eq!(again["token"], info.token);
}

#[test]
fn a_service_started_by_connect_keeps_its_log_privately() {
    // `service connect` starts the service with its stderr closed; its lines still reach the log file
    // (add-service-log design 1), which only this user can read.
    let env = TestEnv::new("log");
    let (code, value) = env.run_json(&["service", "connect", "--json"]);
    assert_eq!(code, 0, "{value}");
    let info = env.connection().unwrap();
    let (code, _) = env.run_json(&["service", "stop", "--json"]);
    assert_eq!(code, 0);
    let log = wait_for(|| Some(env.log_text()).filter(|t| t.contains("stopped")));
    let log = log.unwrap_or_else(|| env.log_text());
    assert!(
        log.contains(&format!(
            "earful: listening on {} (pid {})",
            info.url, info.pid
        )),
        "{log}"
    );
    assert!(!log.contains(&info.token), "{log}");
    let first = log.lines().next().unwrap_or_default();
    assert!(
        first.len() > 21 && first.as_bytes()[4] == b'-' && first[..21].ends_with("Z "),
        "each line starts with the time: {first:?}"
    );
    assert_eq!(mode(&env.log_file()), 0o600);
    assert_eq!(mode(env.log_file().parent().unwrap()), 0o700);
}

#[test]
fn two_concurrent_starts_end_with_one_instance() {
    let env = TestEnv::new("race");
    let children: Vec<_> = (0..4)
        .map(|_| {
            env.command(&["service", "connect", "--json"])
                .stdout(std::process::Stdio::piped())
                .spawn()
                .unwrap()
        })
        .collect();
    let replies: Vec<Value> = children
        .into_iter()
        .map(|child| {
            let output = child.wait_with_output().unwrap();
            assert_eq!(output.status.code(), Some(0));
            serde_json::from_slice(&output.stdout).unwrap()
        })
        .collect();
    let info = env.connection().unwrap();
    for reply in &replies {
        assert_eq!(reply["token"], info.token);
    }
    // Only the one service is left running: every `earful serve` with our folders is that pid.
    std::thread::sleep(Duration::from_millis(300));
    let ours = format!("XDG_RUNTIME_DIR={}", env.root.join("run").display());
    let serving: Vec<u32> = fs::read_dir("/proc")
        .unwrap()
        .filter_map(|e| e.ok()?.file_name().to_str()?.parse::<u32>().ok())
        .filter(|pid| pid_alive(*pid))
        .filter(|pid| {
            let environ = fs::read(format!("/proc/{pid}/environ")).unwrap_or_default();
            let cmdline = fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
            environ.split(|b| *b == 0).any(|var| var == ours.as_bytes())
                && cmdline.split(|b| *b == 0).any(|arg| arg == b"serve")
        })
        .collect();
    assert_eq!(serving, vec![info.pid]);
}

#[test]
fn cli_errors_are_structured() {
    let env = TestEnv::new("usage");
    let output = env.run(&["--bogus", "--json"]);
    assert_eq!(output.status.code(), Some(2));
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["error"]["code"], "usage");
    assert!(value["error"]["hint"].as_str().unwrap().contains("--help"));
    assert_eq!(String::from_utf8_lossy(&output.stderr).lines().count(), 1);
    // TOON without a terminal.
    let output = env.run(&["service", "nope"]);
    assert_eq!(output.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&output.stdout).starts_with("error:"));
    // No runtime folder: exit 1 with a structured error.
    let output = env
        .command(&["status", "--json"])
        .env_remove("XDG_RUNTIME_DIR")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["error"]["code"], "no_runtime_dir");
}

#[test]
fn help_has_examples() {
    let env = TestEnv::new("help");
    for args in [
        &["--help"][..],
        &["status", "--help"],
        &["service", "connect", "--help"],
        &["service", "stop", "--help"],
    ] {
        let output = env.run(args);
        assert_eq!(output.status.code(), Some(0));
        assert!(
            String::from_utf8_lossy(&output.stdout).contains("Examples:"),
            "{args:?}"
        );
    }
}

// ---------------------------------------------------------------------------------------------------------------
// 2.4 stop and idle exit

#[test]
fn stop_removes_connection_file_and_lock() {
    let mut env = TestEnv::new("stop");
    let info = env.serve();
    let (code, value) = env.run_json(&["service", "stop", "--json"]);
    assert_eq!(code, 0);
    assert_eq!(value, json!({"running": false}));
    assert_eq!(env.wait_exit(), Some(0));
    assert!(!pid_alive(info.pid));
    assert_eq!(env.runtime_files(), Vec::<String>::new());
    // Stopping again is fine.
    let (code, _) = env.run_json(&["service", "stop", "--now", "--json"]);
    assert_eq!(code, 0);
}

#[test]
fn stop_now_closes_clients() {
    let mut env = TestEnv::new("stopnow");
    let info = env.serve();
    runtime_rt().block_on(async {
        let mut watcher = connect_hello(&info).await;
        let (code, _) = env.run_json(&["service", "stop", "--now", "--json"]);
        assert_eq!(code, 0);
        assert!(closes(&mut watcher).await);
    });
    assert_eq!(env.wait_exit(), Some(0));
    assert_eq!(env.runtime_files(), Vec::<String>::new());
}

#[test]
fn idle_exit_closes_connected_clients() {
    let mut env = TestEnv::new("idle");
    env.write_config("idle_exit_s = 1\n");
    let info = env.serve();
    runtime_rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        call(&mut ws, 2, "events.subscribe", json!({"topics": ["state"]})).await;
        let started = Instant::now();
        assert!(
            closes(&mut ws).await,
            "the idle service kept the connection open"
        );
        assert!(started.elapsed() >= Duration::from_millis(500));
    });
    assert_eq!(env.wait_exit(), Some(0));
    assert!(env.connection().is_none());
    assert_eq!(env.runtime_files(), Vec::<String>::new());
}

#[test]
fn signal_stops_cleanly() {
    let mut env = TestEnv::new("signal");
    let info = env.serve();
    std::process::Command::new("kill")
        .arg(info.pid.to_string())
        .status()
        .unwrap();
    assert_eq!(env.wait_exit(), Some(0));
    assert_eq!(env.runtime_files(), Vec::<String>::new());
}

#[test]
fn stale_connection_file_is_replaced() {
    let env = TestEnv::new("stale");
    runtime::ensure_dir(&env.runtime_dir()).unwrap();
    let stale = ConnectionInfo {
        url: "ws://127.0.0.1:9".into(),
        token: "f".repeat(64),
        pid: 999_999,
    };
    runtime::write_connection(&env.runtime_dir(), &stale).unwrap();
    fs::write(env.runtime_dir().join("earful.lock"), "").unwrap();
    let (code, status) = env.run_json(&["status", "--json"]);
    assert_eq!((code, status), (0, json!({"running": false})));
    let (code, value) = env.run_json(&["service", "connect", "--json"]);
    assert_eq!(code, 0, "{value}");
    let fresh = env.connection().unwrap();
    assert_ne!(fresh.token, stale.token);
    assert_eq!(value["token"], fresh.token);
    assert!(pid_alive(fresh.pid));
}

#[test]
fn a_stale_connection_file_is_not_trusted_without_the_lock() {
    // The service was killed: its connection file is left, and another program now listens on its port. With
    // no service holding the lock, the CLI must not even connect there (harden-dependency-use design 9).
    let env = TestEnv::new("impostor");
    runtime::ensure_dir(&env.runtime_dir()).unwrap();
    let impostor = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    impostor.set_nonblocking(true).unwrap();
    let stale = ConnectionInfo {
        url: format!("ws://{}", impostor.local_addr().unwrap()),
        token: "f".repeat(64),
        pid: 999_999,
    };
    runtime::write_connection(&env.runtime_dir(), &stale).unwrap();
    fs::write(env.runtime_dir().join("earful.lock"), "").unwrap();
    let (code, status) = env.run_json(&["status", "--json"]);
    assert_eq!((code, status), (0, json!({"running": false})));
    assert!(
        impostor.accept().is_err(),
        "the CLI connected to the impostor"
    );
    assert!(
        env.connection().is_none(),
        "the stale connection file was kept"
    );
    let (code, value) = env.run_json(&["service", "connect", "--json"]);
    assert_eq!(code, 0, "{value}");
    assert!(
        impostor.accept().is_err(),
        "the CLI connected to the impostor"
    );
    let fresh = env.connection().unwrap();
    assert_ne!(fresh.url, stale.url);
    assert!(pid_alive(fresh.pid));
}

#[test]
fn a_running_service_that_refuses_connections_is_not_reported_as_stopped() {
    // A service holds the lock, but every connection is closed before hello is answered (a flood keeps evicting
    // the CLI, or the service is too busy). The CLI keeps trying for a while, then says it runs but did not answer.
    let env = TestEnv::new("unreachable");
    runtime::ensure_dir(&env.runtime_dir()).unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let info = ConnectionInfo {
        url: format!("ws://{}", listener.local_addr().unwrap()),
        token: "e".repeat(64),
        pid: 999_999,
    };
    let lock = runtime::InstanceLock::acquire(&env.runtime_dir()).unwrap();
    runtime::write_connection(&env.runtime_dir(), &info).unwrap();
    let accepted = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = std::sync::Arc::clone(&accepted);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            drop(stream);
        }
    });
    let started = Instant::now();
    let (code, value) = env.run_json(&["status", "--json"]);
    assert_eq!(code, 1, "{value}");
    assert_eq!(value["error"]["code"], "service_unreachable", "{value}");
    assert!(
        started.elapsed() >= Duration::from_millis(1500),
        "gave up after {:?}",
        started.elapsed()
    );
    assert!(
        accepted.load(std::sync::atomic::Ordering::SeqCst) > 1,
        "it did not retry"
    );
    assert_eq!(
        env.connection().unwrap().pid,
        999_999,
        "the running service's file was removed"
    );
    drop(lock);
}

// ---------------------------------------------------------------------------------------------------------------
// 2.3 events, in process

mod events {
    use super::*;
    use earful::events::{ClientConnection, STATE_INTERVAL};
    use earful::server::{Options, Server, Traffic};
    use earful_proto::types::{
        DictationResult, Level, ModelProgress, ModelProgressState, Need, Outcome, OutcomeCode, Sink,
    };

    async fn start(
        config_patch: impl FnOnce(&mut earful_proto::types::Config),
    ) -> (ConnectionInfo, earful::events::Hub, earful::server::Handle) {
        let mut config = earful::config::defaults();
        config_patch(&mut config);
        serve_with(Options::new(config)).await
    }

    async fn serve_with(
        options: Options,
    ) -> (ConnectionInfo, earful::events::Hub, earful::server::Handle) {
        let server = Server::bind(options).await.unwrap();
        let info = server.connection_info();
        let hub = server.hub();
        let handle = server.handle();
        tokio::spawn(server.run(std::future::pending(), || {}));
        (info, hub, handle)
    }

    /// The events that come within `limit`: a "nothing arrives" window, until barriers replace it
    /// (nightly-performance task 6.2).
    async fn events_within(ws: &mut Ws, limit: Duration) -> Vec<Value> {
        let mut out = Vec::new();
        let gather = async {
            while let Some(msg) = recv(ws).await {
                out.push(msg);
            }
        };
        // timing: a "nothing arrives" window, until its barrier (task 6.2)
        let _ = tokio::time::timeout(limit, gather).await;
        out
    }

    /// How late a busy machine may make the service with an event that is due. A bound on how soon an event goes
    /// out cannot ignore the load as the spacing can: the service shares the test's thread.
    const BUSY: Duration = Duration::from_millis(100);

    /// When the service sent each event, as [`Traffic`] hears of it, once the event is written. A client starved
    /// of CPU can read two events back to back, so timing them by when the client reads them fails on a busy
    /// machine (#50); the send times do not depend on the client.
    #[derive(Debug, Default)]
    struct SentAt(std::sync::Mutex<Vec<(String, Instant)>>);

    impl SentAt {
        fn of(&self, event: &str) -> Vec<Instant> {
            let sent = self.0.lock().unwrap();
            sent.iter()
                .filter(|(e, _)| e == event)
                .map(|(_, at)| *at)
                .collect()
        }
    }

    impl Traffic for SentAt {
        fn request(&self, _: &ClientConnection, _: &str) {}
        fn event(&self, _: &ClientConnection, event: &str) {
            self.0
                .lock()
                .unwrap()
                .push((event.to_owned(), Instant::now()));
        }
    }

    #[tokio::test]
    async fn nothing_is_sent_while_nothing_changes() {
        let (info, _hub, _) = start(|_| {}).await;
        let mut ws = connect_hello(&info).await;
        call(
            &mut ws,
            2,
            "events.subscribe",
            json!({"topics": ["state", "level", "result", "models"]}),
        )
        .await;
        assert!(
            events_within(&mut ws, Duration::from_millis(700))
                .await
                .is_empty()
        );
    }

    /// A session publishes its result, then ends it in the state. A client must get the result first, also
    /// when its connection sees both at once with the next state event already due (a busy machine): a client
    /// that stops listening when its session ends must already have the text.
    #[tokio::test]
    async fn the_result_comes_before_the_state_that_ends_its_session() {
        let (info, hub, _) = start(|_| {}).await;
        let mut ws = connect_hello_as(&info, "owner").await;
        call(
            &mut ws,
            2,
            "events.subscribe",
            json!({"topics": ["state", "result"]}),
        )
        .await;
        let id = hub
            .connections()
            .into_iter()
            .find(|c| c.client == "owner")
            .expect("the owner is listed")
            .id;
        let outcome = Outcome {
            id: "s1".into(),
            code: OutcomeCode::Returned,
            reason: None,
            detail: None,
            notes: vec![],
            at: "2026-12-16T00:00:00Z".into(),
        };
        let result = DictationResult {
            id: "s1".into(),
            text: "hello world".into(),
            raw: "hello world".into(),
            sink: Sink::Return,
            target: None,
            outcome: outcome.clone(),
        };
        // No state event for longer than the gap, so the next one is due at once. This test runs on one thread:
        // the connection cannot run between the two calls, and sees both together.
        tokio::time::sleep(Duration::from_millis(300)).await;
        hub.publish_result(id, result);
        hub.update_state(|s| s.last_outcome = Some(outcome));
        let first = recv(&mut ws).await.expect("an event");
        assert_eq!(first["method"], "event.result", "{first}");
        let second = recv(&mut ws).await.expect("an event");
        assert_eq!(second["method"], "event.state", "{second}");
    }

    /// A client's name becomes the owner of its sessions, which every client sees and the CLI prints: it loses
    /// its control characters and is cut to 64 characters (harden-dependency-use design 6).
    #[tokio::test]
    async fn client_names_lose_control_characters() {
        let (info, hub, _) = start(|_| {}).await;
        let long = format!("evil\u{1b}[2J\nname\u{202e}{}", "x".repeat(100));
        let _ws = connect_hello_as(&info, &long).await;
        let names: Vec<String> = hub.connections().into_iter().map(|c| c.client).collect();
        let expected = format!("evil[2Jname{}", "x".repeat(64 - 11));
        assert_eq!(names, [expected]);
    }

    /// A smoke test of the same on a multi-thread runtime, as in the service, with the session publishing from
    /// another thread. It cannot aim at the few instructions where the order once went wrong; the regression test
    /// for that is `server::tests::a_session_that_ends_between_the_two_steps_still_has_its_result_first`, which
    /// runs the session at that point through a test hook.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn smoke_results_and_session_ends_across_threads() {
        let (info, hub, _) = start(|_| {}).await;
        let mut ws = connect_hello_as(&info, "owner").await;
        call(
            &mut ws,
            2,
            "events.subscribe",
            json!({"topics": ["state", "result"]}),
        )
        .await;
        let id = hub
            .connections()
            .into_iter()
            .find(|c| c.client == "owner")
            .expect("the owner is listed")
            .id;
        for round in 0..40 {
            let session = format!("s{round}");
            let outcome = Outcome {
                id: session.clone(),
                code: OutcomeCode::Returned,
                reason: None,
                detail: None,
                notes: vec![],
                at: "2026-12-16T00:00:00Z".into(),
            };
            let result = DictationResult {
                id: session.clone(),
                text: "hello world".into(),
                raw: "hello world".into(),
                sink: Sink::Return,
                target: None,
                outcome: outcome.clone(),
            };
            // Vary where the two steps land against the 250 ms gap between state events.
            tokio::time::sleep(Duration::from_millis(240 + (round % 5) * 5)).await;
            let publisher = hub.clone();
            std::thread::spawn(move || {
                publisher.publish_result(id, result);
                publisher.update_state(|s| s.last_outcome = Some(outcome));
            });
            let mut got_result = false;
            loop {
                let msg = recv(&mut ws).await.expect("an event");
                if msg["method"] == "event.result" {
                    got_result = true;
                } else if msg["params"]["last_outcome"]["id"] == session.as_str() {
                    assert!(
                        got_result,
                        "round {round}: the state that ends {session} came before its result"
                    );
                    break;
                }
            }
        }
    }

    /// Timed by the service's send times ([`SentAt`]), so a slow client cannot fail it (#50). Only `ws`
    /// subscribes, so every state event sent is one of its. Each event goes out at most [`BUSY`] after it is due:
    /// at the change, or [`STATE_INTERVAL`] after the previous event when that is later.
    #[tokio::test]
    async fn state_is_published_within_250_ms_and_at_most_every_250_ms() {
        let sent = std::sync::Arc::new(SentAt::default());
        let mut options = Options::new(earful::config::defaults());
        options.traffic = Some(sent.clone());
        let (info, hub, _) = serve_with(options).await;
        let mut ws = connect_hello(&info).await;
        let mut quiet = connect_hello(&info).await;
        call(&mut ws, 2, "events.subscribe", json!({"topics": ["state"]})).await;
        let late = |at: Instant, due: Instant, what: &str| {
            let late = at.saturating_duration_since(due);
            assert!(late <= BUSY, "{what} went out {late:?} after it was due");
        };

        // One change goes out at once.
        let changed = Instant::now();
        hub.update_state(|s| s.needs = vec![Need::Model]);
        let first = recv(&mut ws).await.unwrap();
        assert_eq!(first["method"], "event.state");
        assert_eq!(first["params"]["needs"], json!(["model"]));
        // The service tells `sent` once the write is done, which the client need not wait for.
        let deadline = Instant::now() + SECOND;
        while sent.of("event.state").is_empty() {
            assert!(Instant::now() < deadline, "the send was never recorded");
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let first_at = sent.of("event.state");
        assert_eq!(first_at.len(), 1);
        late(first_at[0], changed, "the first change");

        // A burst of changes: coalesced, spaced at least 250 ms, the last one reflects the final state.
        let publisher = hub.clone();
        let changes = tokio::spawn(async move {
            let mut first = None;
            for i in 0..20 {
                publisher.update_state(|s| {
                    s.needs = if i % 2 == 0 {
                        vec![]
                    } else {
                        vec![Need::Model]
                    }
                });
                first.get_or_insert_with(Instant::now);
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            publisher.update_state(|s| s.needs = vec![]);
            (first.unwrap(), Instant::now())
        });
        // Read until the burst is over (on a busy machine it takes longer than its 400 ms), then until an event
        // sent after the last change has arrived, with every event sent before it.
        let mut events = Vec::new();
        while !changes.is_finished() {
            events.extend(events_within(&mut ws, Duration::from_millis(50)).await);
        }
        let (first_change, done) = changes.await.unwrap();
        let final_state = json!({"sessions": [], "last_outcome": null});
        let deadline = Instant::now() + 10 * SECOND;
        loop {
            let all_at = sent.of("event.state");
            if all_at.last().is_some_and(|at| *at >= done)
                && events.len() + 1 == all_at.len()
                && events.last().is_some_and(|e| e["params"] == final_state)
            {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "no final state: {} sent, {} read, the last read {:?}",
                all_at.len() - 1,
                events.len(),
                events.last()
            );
            events.extend(events_within(&mut ws, Duration::from_millis(50)).await);
        }
        let all_at = sent.of("event.state");
        for pair in all_at.windows(2) {
            assert!(
                pair[1] - pair[0] >= STATE_INTERVAL,
                "state events sent {:?} apart",
                pair[1] - pair[0]
            );
        }
        let n = all_at.len();
        late(
            all_at[1],
            first_change.max(all_at[0] + STATE_INTERVAL),
            "the burst's first change",
        );
        late(
            all_at[n - 1],
            done.max(all_at[n - 2] + STATE_INTERVAL),
            "the last change",
        );

        // A connection that did not subscribe got nothing.
        assert!(
            events_within(&mut quiet, Duration::from_millis(100))
                .await
                .is_empty()
        );
    }

    #[tokio::test]
    async fn levels_go_only_to_subscribers() {
        let (info, hub, _) = start(|_| {}).await;
        let mut ws = connect_hello(&info).await;
        let mut other = connect_hello(&info).await;
        call(&mut ws, 2, "events.subscribe", json!({"topics": ["level"]})).await;
        call(
            &mut other,
            2,
            "events.subscribe",
            json!({"topics": ["state"]}),
        )
        .await;
        hub.publish_level(Level {
            id: "s1".into(),
            levels: [0.5; 8],
        });
        let event = recv(&mut ws).await.unwrap();
        assert_eq!(event["method"], "event.level");
        assert_eq!(event["params"]["id"], "s1");
        assert!(
            events_within(&mut other, Duration::from_millis(200))
                .await
                .is_empty()
        );
    }

    #[tokio::test]
    async fn results_go_only_to_the_owning_connection() {
        let (info, hub, _) = start(|_| {}).await;
        let mut owner = connect_hello_as(&info, "owner").await;
        let mut other = connect_hello_as(&info, "other").await;
        call(
            &mut owner,
            2,
            "events.subscribe",
            json!({"topics": ["result"]}),
        )
        .await;
        call(
            &mut other,
            2,
            "events.subscribe",
            json!({"topics": ["result"]}),
        )
        .await;
        let id = hub
            .connections()
            .into_iter()
            .find(|c| c.client == "owner")
            .expect("the owner is listed")
            .id;
        let outcome = Outcome {
            id: "s1".into(),
            code: OutcomeCode::Returned,
            reason: None,
            detail: None,
            notes: vec![],
            at: "2026-12-16T00:00:00Z".into(),
        };
        let result = DictationResult {
            id: "s1".into(),
            text: "hello world".into(),
            raw: "hello world".into(),
            sink: Sink::Return,
            target: None,
            outcome,
        };
        hub.publish_result(id, result);
        let event = recv(&mut owner).await.unwrap();
        assert_eq!(event["method"], "event.result");
        assert_eq!(event["params"]["text"], "hello world");
        assert!(
            events_within(&mut other, Duration::from_millis(200))
                .await
                .is_empty()
        );
        drop(owner);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(hub.connections().iter().all(|c| c.client != "owner"));
    }

    #[tokio::test]
    async fn model_progress_goes_to_subscribers() {
        let (info, hub, _) = start(|_| {}).await;
        let mut ws = connect_hello(&info).await;
        let mut other = connect_hello(&info).await;
        call(
            &mut ws,
            2,
            "events.subscribe",
            json!({"topics": ["models"]}),
        )
        .await;
        hub.publish_models(ModelProgress {
            id: "base".into(),
            state: ModelProgressState::Downloading,
            received_bytes: 10,
            total_bytes: 100,
            detail: None,
        });
        let event = recv(&mut ws).await.unwrap();
        assert_eq!(event["method"], "event.models");
        assert_eq!(event["params"]["received_bytes"], 10);
        assert!(
            events_within(&mut other, Duration::from_millis(200))
                .await
                .is_empty()
        );
    }

    #[tokio::test]
    async fn a_client_that_never_reads_is_closed_and_others_go_on() {
        // A client that subscribes and then never reads: once the socket buffers are full, each send waits; after
        // the write timeout the service drops that connection (and what it had buffered for it) instead of
        // holding it, and its slot, for ever.
        let server = Server::bind(Options {
            write_timeout: Duration::from_millis(500),
            ..Options::new(earful::config::defaults())
        })
        .await
        .unwrap();
        let info = server.connection_info();
        let hub = server.hub();
        tokio::spawn(server.run(std::future::pending(), || {}));
        let mut stuck = connect_hello_as(&info, "stuck").await;
        let mut other = connect_hello_as(&info, "other").await;
        call(
            &mut stuck,
            2,
            "events.subscribe",
            json!({"topics": ["result"]}),
        )
        .await;
        let id = hub
            .connections()
            .into_iter()
            .find(|c| c.client == "stuck")
            .expect("the stuck client is listed")
            .id;
        let outcome = Outcome {
            id: "s1".into(),
            code: OutcomeCode::Returned,
            reason: None,
            detail: None,
            notes: vec![],
            at: "2026-12-16T00:00:00Z".into(),
        };
        let result = DictationResult {
            id: "s1".into(),
            text: "x".repeat(256 * 1024),
            raw: String::new(),
            sink: Sink::Return,
            target: None,
            outcome,
        };
        let listed =
            |hub: &earful::events::Hub| hub.connections().iter().any(|c| c.client == "stuck");
        let started = Instant::now();
        let mut sent = 0usize;
        while listed(&hub) {
            assert!(
                started.elapsed() < 15 * SECOND,
                "a client that never reads is still connected after {sent} results of 256 KiB"
            );
            hub.publish_result(id, result.clone());
            sent += 1;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        // The others are served as before.
        let status = call(&mut other, 3, "dictation.status", json!({})).await;
        assert!(status.get("result").is_some(), "{status}");
        drop(stuck);
    }

    #[tokio::test]
    async fn stop_closes_connections() {
        let (info, _hub, handle) = start(|_| {}).await;
        let mut ws = connect_hello(&info).await;
        handle.request_stop(false);
        assert!(closes(&mut ws).await);
    }
}

// ---------------------------------------------------------------------------------------------------------------
// No state files

#[test]
fn no_state_files_are_written() {
    let mut env = TestEnv::new("nofiles");
    let info = env.serve();
    runtime_rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        call(
            &mut ws,
            2,
            "events.subscribe",
            json!({"topics": ["state", "level", "result", "models"]}),
        )
        .await;
        call(&mut ws, 3, "dictation.status", json!({})).await;
        call(&mut ws, 4, "dictation.start", json!({"sink": "return"})).await;
    });
    let _ = env.run(&["status"]);
    assert_eq!(
        env.runtime_files(),
        vec!["connection.json".to_string(), "earful.lock".to_string()]
    );
    // The log is no state file: its lines are for people, and nothing reads it (add-service-log design 1).
    let logs: Vec<_> = fs::read_dir(env.log_file().parent().unwrap())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(logs, vec![std::ffi::OsString::from("earful.log")]);
    fs::remove_dir_all(env.root.join("home").join(".local")).unwrap();
    let others: Vec<_> = ["home", "config", "data"]
        .iter()
        .flat_map(|d| fs::read_dir(env.root.join(d)).unwrap())
        .collect();
    assert!(
        others.is_empty(),
        "files outside the runtime folder: {others:?}"
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Review fixes: shutdown race, pre-hello limits, headers, ids, protocol errors, session, runtime folder

#[test]
fn start_during_shutdown_window_succeeds() {
    let mut env = TestEnv::new("window");
    let old = env.serve();
    let rt = runtime_rt();
    // A socket that never sends hello must not hold the old service open, nor block the new one.
    let idle = rt.block_on(async { ws_connect(&old.url, None, None).await.unwrap() });
    let stopper = env
        .command(&["service", "stop", "--json"])
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    std::thread::sleep(Duration::from_millis(150));
    let (code, value) = env.run_json(&["service", "connect", "--json"]);
    assert_eq!(code, 0, "{value}");
    assert_ne!(value["token"], old.token);
    let _ = stopper.wait_with_output();
    drop(idle);
}

#[test]
fn start_while_stopping_with_a_slow_client() {
    // The reviewer's case: an idle pre-hello socket, stop in the background, connect 150 ms later.
    for _ in 0..3 {
        let mut env = TestEnv::new("window-loop");
        let old = env.serve();
        let rt = runtime_rt();
        let idle = rt.block_on(async {
            tokio::net::TcpStream::connect(old.url.trim_start_matches("ws://"))
                .await
                .unwrap()
        });
        let stopper = env
            .command(&["service", "stop"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_millis(150));
        let started = Instant::now();
        let (code, value) = env.run_json(&["service", "connect", "--json"]);
        assert_eq!(code, 0, "{value}");
        assert!(started.elapsed() < Duration::from_secs(3));
        let _ = stopper.wait_with_output();
        drop(idle);
    }
}

#[test]
fn pre_hello_connections_time_out() {
    let mut env = TestEnv::new("prehello");
    let info = env.serve();
    runtime_rt().block_on(async {
        // Started before the connect, so the service's 500 ms (from its accept) all fall inside the measurement.
        let started = Instant::now();
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        assert!(closes(&mut ws).await);
        let waited = started.elapsed();
        assert!(
            waited >= Duration::from_millis(500) && waited < Duration::from_secs(2),
            "{waited:?}"
        );
    });
}

#[tokio::test]
async fn idle_sockets_cannot_take_the_slots_of_clients() {
    // In process, with a hello timeout far longer than the test, so eviction is the only way an idle socket can
    // close (harden-dependency-use design 5); the timeout itself is tested by `pre_hello_connections_time_out`.
    let server = earful::server::Server::bind(earful::server::Options {
        hello_timeout: Duration::from_secs(30),
        ..earful::server::Options::new(earful::config::defaults())
    })
    .await
    .unwrap();
    let info = server.connection_info();
    tokio::spawn(server.run(std::future::pending(), || {}));
    let mut client = connect_hello(&info).await;
    // Sixteen sockets that finish the WebSocket handshake but never send hello fill the pre-hello slots. A client
    // that connects next still gets in: the oldest idle socket is closed to make room for it, the others stay.
    let mut idle = Vec::new();
    for _ in 0..16 {
        idle.push(ws_connect(&info.url, None, None).await.unwrap());
    }
    let mut newcomer = connect_hello(&info).await;
    let status = call(&mut newcomer, 2, "dictation.status", json!({})).await;
    assert!(status.get("result").is_some());
    assert!(
        closes(&mut idle[0]).await,
        "the oldest idle connection was not closed for the newcomer"
    );
    assert!(
        // timing: a "nothing arrives" window, until its barrier (nightly-performance task 6.2)
        tokio::time::timeout(Duration::from_millis(300), closes(&mut idle[15]))
            .await
            .is_err(),
        "a newer idle connection was closed"
    );
    // A client that already said hello keeps working.
    let status = call(&mut client, 2, "dictation.status", json!({})).await;
    assert!(status.get("result").is_some());
    drop(newcomer);
    tokio::time::sleep(Duration::from_millis(100)).await;
    // Authenticated clients have their own 64 slots.
    let mut clients = vec![client];
    for _ in 0..63 {
        clients.push(connect_hello(&info).await);
    }
    let mut extra = ws_connect(&info.url, None, None).await.unwrap();
    send(&mut extra, hello_request(&info.token, "1.0")).await;
    assert!(closes(&mut extra).await);
    let status = call(&mut clients[0], 3, "dictation.status", json!({})).await;
    assert!(status.get("result").is_some());
    clients.pop();
    tokio::time::sleep(Duration::from_millis(100)).await;
    connect_hello(&info).await;
}

#[test]
fn duplicate_host_header_is_refused() {
    use std::io::{Read, Write};
    let mut env = TestEnv::new("dup-host");
    let info = env.serve();
    let addr = info.url.trim_start_matches("ws://");
    let handshake = |hosts: &[&str]| {
        let mut stream = std::net::TcpStream::connect(addr).unwrap();
        stream.set_read_timeout(Some(SECOND)).unwrap();
        let mut request = String::from("GET / HTTP/1.1\r\n");
        for host in hosts {
            request.push_str(&format!("Host: {host}\r\n"));
        }
        request
            .push_str("Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n");
        let key = tokio_tungstenite::tungstenite::handshake::client::generate_key();
        request.push_str(&format!("Sec-WebSocket-Key: {key}\r\n\r\n"));
        stream.write_all(request.as_bytes()).unwrap();
        let mut reply = [0u8; 64];
        let n = stream.read(&mut reply).unwrap_or(0);
        String::from_utf8_lossy(&reply[..n])
            .lines()
            .next()
            .unwrap_or("")
            .to_string()
    };
    assert!(handshake(&[addr]).contains("101"), "a single Host works");
    assert!(handshake(&[addr, "evil.example"]).contains("403"));
}

#[test]
fn null_id_is_a_request() {
    let mut env = TestEnv::new("null-id");
    let info = env.serve();
    runtime_rt().block_on(async {
        let mut ws = connect_hello(&info).await;
        send(
            &mut ws,
            json!({"jsonrpc": "2.0", "id": null, "method": "dictation.status"}),
        )
        .await;
        let reply = recv(&mut ws)
            .await
            .expect("a request with a null id gets a reply");
        assert_eq!(reply["id"], Value::Null);
        assert_eq!(reply["result"]["sessions"], json!([]));
    });
}

/// A stand-in service that answers every `hello` with a protocol error.
fn fake_service(env: &TestEnv, code: i64, name: &'static str) -> std::thread::JoinHandle<()> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    runtime::ensure_dir(&env.runtime_dir()).unwrap();
    let info = ConnectionInfo {
        url: format!("ws://127.0.0.1:{port}"),
        token: "a".repeat(64),
        pid: 999_999,
    };
    let lock = runtime::InstanceLock::acquire(&env.runtime_dir()).unwrap();
    runtime::write_connection(&env.runtime_dir(), &info).unwrap();
    std::thread::spawn(move || {
        let _lock = lock;
        let rt = runtime_rt();
        rt.block_on(async move {
            listener.set_nonblocking(true).unwrap();
            let listener = tokio::net::TcpListener::from_std(listener).unwrap();
            loop {
                let Ok(Ok((stream, _))) = tokio::time::timeout(Duration::from_secs(5), listener.accept()).await else {
                    return;
                };
                let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else { continue };
                let Some(hello) = recv(&mut ws).await else { continue };
                let reply = json!({"jsonrpc": "2.0", "id": hello["id"], "error": {
                    "code": code, "message": "mismatch",
                    "data": {"code": name, "service_protocol": "2.0.0", "client_protocol": "1.0"}}});
                send(&mut ws, reply).await;
            }
        });
    })
}

#[test]
fn protocol_mismatch_is_reported_not_hidden() {
    for (code, name) in [(1001, "protocol_too_old"), (1002, "protocol_too_new")] {
        let env = TestEnv::new(name);
        let server = fake_service(&env, code, name);
        for args in [
            &["status", "--json"][..],
            &["service", "connect", "--json"],
            &[],
        ] {
            let mut args = args.to_vec();
            if args.is_empty() {
                args = vec!["--json"];
            }
            let (exit, value) = env.run_json(&args);
            assert_eq!(exit, 1, "{args:?}: {value}");
            assert_eq!(value["error"]["code"], name, "{args:?}");
        }
        // No service was started over it: the connection file is still the fake's (it holds the lock).
        assert_eq!(env.connection().unwrap().pid, 999_999);
        drop(server);
    }
}

#[test]
fn started_service_has_no_terminal() {
    let env = TestEnv::new("setsid");
    let (code, _) = env.run_json(&["service", "connect", "--json"]);
    assert_eq!(code, 0);
    let pid = env.connection().unwrap().pid;
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
    let fields: Vec<&str> = stat
        .rsplit(')')
        .next()
        .unwrap()
        .split_whitespace()
        .collect();
    // After the command name: state, ppid, pgrp, session, tty_nr.
    assert_eq!(
        fields[3],
        pid.to_string(),
        "the service leads its own session"
    );
    assert_eq!(fields[4], "0", "the service has no controlling terminal");
}

#[test]
fn started_service_does_not_inherit_a_wayland_socket() {
    // WAYLAND_SOCKET hands one process a connected socket by number; a long-lived service must not take it, and
    // wayland-client's handling of it is unsound in a threaded process (wayland-rs #950).
    let env = TestEnv::new("waysock");
    let out = env
        .command(&["service", "connect", "--json"])
        .env("WAYLAND_SOCKET", "99")
        .env("WAYLAND_DISPLAY", "wayland-test")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stdout)
    );
    let pid = env.connection().unwrap().pid;
    let environ = fs::read(format!("/proc/{pid}/environ")).unwrap();
    let vars: Vec<&[u8]> = environ.split(|&b| b == 0).collect();
    assert!(
        !vars.iter().any(|v| v.starts_with(b"WAYLAND_SOCKET=")),
        "the service has WAYLAND_SOCKET"
    );
    assert!(
        vars.contains(&&b"WAYLAND_DISPLAY=wayland-test"[..]),
        "the service lost WAYLAND_DISPLAY"
    );
}

#[test]
fn missing_runtime_dir_is_not_created() {
    let env = TestEnv::new("no-xdg-run");
    let missing = env.root.join("gone");
    let output = env
        .command(&["service", "connect", "--json"])
        .env("XDG_RUNTIME_DIR", &missing)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["error"]["code"], "no_runtime_dir");
    assert!(!missing.exists());
}

#[test]
fn open_runtime_folder_is_refused() {
    let env = TestEnv::new("open-run");
    fs::create_dir_all(env.runtime_dir()).unwrap();
    fs::set_permissions(env.runtime_dir(), fs::Permissions::from_mode(0o755)).unwrap();
    let (code, value) = env.run_json(&["service", "connect", "--json"]);
    assert_eq!(code, 1);
    assert_eq!(value["error"]["code"], "runtime_dir_unsafe");
    assert_eq!(mode(&env.runtime_dir()), 0o755);
}

/// Where an inner test of `a_test_that_dies_with_the_service_running_leaves_nothing_behind` writes its folder and
/// its mark.
const INNER_OUT: &str = "EARFUL_TEST_INNER_OUT";

#[test]
fn a_test_that_dies_with_the_service_running_leaves_nothing_behind() {
    // #158: a test that fails (a panic, so Drop runs) or is killed (a timeout, Ctrl-C: no Drop) part way, with
    // `earful serve` and a detached service that `earful service connect` started running, leaves neither behind.
    for inner in [
        "fails_with_the_service_running",
        "is_killed_with_the_service_running",
    ] {
        let dir = common::scratch::Scratch::new(&format!("svc-inner-{inner}"));
        let out = dir.join("out");
        let run = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "--ignored", inner])
            .env(INNER_OUT, &out)
            .output()
            .unwrap();
        assert!(!run.status.success(), "{inner} passed");
        let written =
            fs::read_to_string(&out).unwrap_or_else(|e| panic!("{inner} wrote nothing: {e}"));
        let (root, mark) = written.split_once('\n').unwrap();
        let gone = hang::wait(|| hang::left_behind(reaper::VAR, mark).is_empty());
        let left = hang::left_behind(reaper::VAR, mark);
        for pid in &left {
            let _ = std::process::Command::new("kill")
                .arg("-KILL")
                .arg(pid.to_string())
                .status();
        }
        assert!(gone, "{inner} left {left:?} running");
        assert!(
            hang::wait(|| !std::path::Path::new(root).exists()),
            "{inner} left {root}"
        );
    }
}

/// A test's folders with `earful serve` and a detached service on a second runtime folder running; its folder and
/// mark written to `INNER_OUT`.
fn inner_services() -> TestEnv {
    let mut env = TestEnv::new("inner");
    env.serve();
    let second = env.root.join("run2");
    fs::create_dir_all(&second).unwrap();
    fs::set_permissions(&second, fs::Permissions::from_mode(0o700)).unwrap();
    let started = env
        .command(&["service", "connect", "--json"])
        .env("XDG_RUNTIME_DIR", &second)
        .output()
        .unwrap();
    assert!(started.status.success(), "{started:?}");
    let out = std::env::var_os(INNER_OUT).expect("run by its outer test");
    fs::write(
        out,
        format!("{}\n{}", env.root.display(), env.reaper.mark().1),
    )
    .unwrap();
    env
}

#[test]
#[ignore = "a_test_that_dies_with_the_service_running_leaves_nothing_behind runs it, and expects it to fail"]
fn fails_with_the_service_running() {
    let _env = inner_services();
    panic!("the inner test fails with its services running");
}

#[test]
#[ignore = "a_test_that_dies_with_the_service_running_leaves_nothing_behind runs it, and expects it to die"]
fn is_killed_with_the_service_running() {
    let _env = inner_services();
    // As a timeout or Ctrl-C would: no Drop runs.
    let _ = std::process::Command::new("kill")
        .arg("-KILL")
        .arg(std::process::id().to_string())
        .status();
    // timing: only the SIGKILL above ends this; a poll interval, not a limit
    std::thread::sleep(hang::HANG);
}
