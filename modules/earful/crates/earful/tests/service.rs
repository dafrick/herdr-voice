//! The service shell end to end (tasks 2.1–2.4): the `earful` binary with private XDG folders, and the server
//! in process where a test needs to drive the state.

mod common;

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::time::{Duration, Instant};

use common::*;
use earful::runtime::{self, ConnectionInfo};
use serde_json::{Value, json};

const SECOND: Duration = Duration::from_secs(1);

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
        let reply = recv(&mut ws, SECOND).await.unwrap();
        let result = &reply["result"];
        assert_eq!(result["protocol"], "1.0.0");
        assert_eq!(result["service_version"], env!("CARGO_PKG_VERSION"));
        assert!(result["features"].is_array());
        assert!(result["sinks"].is_array());
        assert_eq!(result["backend"], "cpu");
        let status = call(&mut ws, 2, "dictation.status", json!({})).await;
        assert_eq!(
            status["result"],
            json!({"sessions": [], "last_outcome": null})
        );
    });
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
        assert!(closes(&mut ws, SECOND).await);

        // A token from an earlier start.
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        send(&mut ws, hello_request(&"0".repeat(64), "1.0")).await;
        assert!(closes(&mut ws, SECOND).await);

        // No token at all.
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        send(&mut ws, json!({"jsonrpc": "2.0", "id": 1, "method": "hello",
                             "params": {"client": {"name": "t", "version": "0"}, "protocol": "1.0"}}))
        .await;
        assert!(closes(&mut ws, SECOND).await);

        // A binary frame first.
        let mut ws = ws_connect(&info.url, None, None).await.unwrap();
        futures_util::SinkExt::send(&mut ws, tokio_tungstenite::tungstenite::Message::binary(vec![1, 2])).await.unwrap();
        assert!(closes(&mut ws, SECOND).await);

        // The service still serves a client with the token.
        let mut ws = connect_hello(&info).await;
        let status = call(&mut ws, 2, "dictation.status", json!({})).await;
        assert_eq!(status["result"]["sessions"], json!([]));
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
        assert!(closes(&mut ws, 2 * SECOND).await);
        // Just under the limit is fine.
        let fits = format!(
            r#"{{"jsonrpc":"2.0","id":3,"method":"dictation.status","params":{{"x":"{}"}}}}"#,
            "a".repeat(1024 * 1024 - 200)
        );
        let mut ws = connect_hello(&info).await;
        send(&mut ws, serde_json::from_str(&fits).unwrap()).await;
        assert!(recv(&mut ws, 2 * SECOND).await.is_some());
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
                let reply = recv(&mut ws, SECOND).await.unwrap();
                let closed = closes(&mut ws, SECOND).await;
                (reply, closed)
            }
        };
        let (reply, closed) = ask("1.1").await;
        assert_eq!(reply["error"]["code"], 1001);
        assert_eq!(reply["error"]["data"]["code"], "protocol_too_old");
        assert_eq!(reply["error"]["data"]["service_protocol"], "1.0.0");
        assert_eq!(reply["error"]["data"]["client_protocol"], "1.1");
        assert!(closed);
        let (reply, _) = ask("2.0").await;
        assert_eq!(reply["error"]["data"]["code"], "protocol_too_old");
        let (reply, closed) = ask("0.9").await;
        assert_eq!(reply["error"]["code"], 1002);
        assert_eq!(reply["error"]["data"]["code"], "protocol_too_new");
        assert_eq!(reply["error"]["data"]["client_protocol"], "0.9");
        assert!(closed);
        let (reply, _) = ask("1.0.7").await;
        assert_eq!(reply["result"]["protocol"], "1.0.0");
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
        let start = call(&mut ws, 3, "dictation.start", json!({"sink": "return"})).await;
        assert_eq!(start["error"]["code"], -32601);
        assert!(
            start["error"]["message"]
                .as_str()
                .unwrap()
                .contains("not implemented")
        );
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
        let invalid = recv(&mut ws, SECOND).await.unwrap();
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

// ---------------------------------------------------------------------------------------------------------------
// 2.2 CLI

#[test]
fn version_and_status_do_not_start_the_service() {
    let env = TestEnv::new("readonly");
    let (code, version) = env.run_json(&["version", "--json"]);
    assert_eq!(code, 0);
    assert_eq!(
        version,
        json!({"version": env!("CARGO_PKG_VERSION"), "protocol": "1.0.0"})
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
    assert_eq!(env.wait_exit(2 * SECOND), Some(0));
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
        assert!(closes(&mut watcher, SECOND).await);
    });
    assert_eq!(env.wait_exit(2 * SECOND), Some(0));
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
            closes(&mut ws, 3 * SECOND).await,
            "the idle service kept the connection open"
        );
        assert!(started.elapsed() >= Duration::from_millis(500));
    });
    assert_eq!(env.wait_exit(2 * SECOND), Some(0));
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
    assert_eq!(env.wait_exit(2 * SECOND), Some(0));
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

// ---------------------------------------------------------------------------------------------------------------
// 2.3 events, in process

mod events {
    use super::*;
    use earful::server::{Options, Server};
    use earful_proto::types::{Level, Need};

    async fn start(
        config_patch: impl FnOnce(&mut earful_proto::types::Config),
    ) -> (ConnectionInfo, earful::events::Hub, earful::server::Handle) {
        let mut config = earful::config::defaults();
        config_patch(&mut config);
        let server = Server::bind(Options::new(config)).await.unwrap();
        let info = server.connection_info();
        let hub = server.hub();
        let handle = server.handle();
        tokio::spawn(server.run(std::future::pending(), || {}));
        (info, hub, handle)
    }

    async fn events_within(ws: &mut Ws, limit: Duration) -> Vec<(Instant, Value)> {
        let mut out = Vec::new();
        let deadline = Instant::now() + limit;
        while let Some(msg) = recv(ws, deadline.saturating_duration_since(Instant::now())).await {
            out.push((Instant::now(), msg));
        }
        out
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

    #[tokio::test]
    async fn state_is_published_within_250_ms_and_at_most_every_250_ms() {
        let (info, hub, _) = start(|_| {}).await;
        let mut ws = connect_hello(&info).await;
        let mut quiet = connect_hello(&info).await;
        call(&mut ws, 2, "events.subscribe", json!({"topics": ["state"]})).await;

        // One change arrives quickly.
        let changed = Instant::now();
        hub.update_state(|s| s.needs = vec![Need::Model]);
        let first = recv(&mut ws, SECOND).await.unwrap();
        assert!(changed.elapsed() < Duration::from_millis(250));
        assert_eq!(first["method"], "event.state");
        assert_eq!(first["params"]["needs"], json!(["model"]));

        // A burst of changes: coalesced, spaced at least 250 ms, the last one reflects the final state.
        let burst = Instant::now();
        let publisher = hub.clone();
        let changes = tokio::spawn(async move {
            for i in 0..20 {
                publisher.update_state(|s| {
                    s.needs = if i % 2 == 0 {
                        vec![]
                    } else {
                        vec![Need::Model]
                    }
                });
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            publisher.update_state(|s| s.needs = vec![]);
            Instant::now()
        });
        let events = events_within(&mut ws, Duration::from_millis(1300)).await;
        let done = changes.await.unwrap();
        assert!(!events.is_empty());
        assert!(events.len() <= 4, "{} events for one burst", events.len());
        for pair in events.windows(2) {
            assert!(pair[1].0 - pair[0].0 >= Duration::from_millis(240));
        }
        let (last_at, last) = events.last().unwrap();
        assert_eq!(
            last["params"],
            json!({"sessions": [], "last_outcome": null})
        );
        assert!(
            *last_at - done < Duration::from_millis(300),
            "last change published late"
        );
        assert!(events[0].0 - burst < Duration::from_millis(300));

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
        let event = recv(&mut ws, SECOND).await.unwrap();
        assert_eq!(event["method"], "event.level");
        assert_eq!(event["params"]["id"], "s1");
        assert!(
            events_within(&mut other, Duration::from_millis(200))
                .await
                .is_empty()
        );
    }

    #[tokio::test]
    async fn stop_closes_connections() {
        let (info, _hub, handle) = start(|_| {}).await;
        let mut ws = connect_hello(&info).await;
        handle.request_stop(false);
        assert!(closes(&mut ws, SECOND).await);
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
    let others: Vec<_> = ["home", "config", "data"]
        .iter()
        .flat_map(|d| fs::read_dir(env.root.join(d)).unwrap())
        .collect();
    assert!(
        others.is_empty(),
        "files outside the runtime folder: {others:?}"
    );
}
