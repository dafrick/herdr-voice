//! Helpers for the service tests: a private set of XDG folders per test (never the real $HOME), the `earful`
//! binary, and a raw WebSocket client that can send what a real client would not.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};

use earful::runtime::{self, ConnectionInfo};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

pub mod hang;
pub mod reaper;
pub mod scratch;

use hang::{Fakes, HANG};
use reaper::Reaper;

pub const BIN: &str = env!("CARGO_BIN_EXE_earful");

/// The test-mode engine worker `just earful-test` builds first (isolate-speech-engine design 12), which a test-mode
/// service starts for its scripted results; `target/debug/earful-transcribe` may be the build without `test-mode`.
pub fn worker() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/test-worker/earful-transcribe")
}

/// A test's own folders. Dropping it stops any service it started and removes them; its watchdog does that too
/// when the test process dies with no Drop run (#158).
pub struct TestEnv {
    pub root: PathBuf,
    children: Vec<Child>,
    /// The fakes the test started; killed with it.
    pub fakes: Fakes,
    /// Kills what [`TestEnv::command`] started and is left, then removes the folders. Last, so it goes last.
    pub reaper: Reaper,
}

impl TestEnv {
    pub fn new(name: &str) -> TestEnv {
        let root = std::env::temp_dir().join(format!("svc-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for dir in ["run", "home", "config", "data"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        fs::set_permissions(root.join("run"), fs::Permissions::from_mode(0o700)).unwrap();
        TestEnv {
            fakes: Fakes::new(),
            reaper: Reaper::marked(Some(&root)),
            root,
            children: Vec::new(),
        }
    }

    /// `$XDG_RUNTIME_DIR/earful`.
    pub fn runtime_dir(&self) -> PathBuf {
        self.root.join("run").join("earful")
    }

    /// The service's log: `$HOME/.local/state/earful/earful.log`, as no `XDG_STATE_HOME` is set.
    pub fn log_file(&self) -> PathBuf {
        self.root
            .join("home")
            .join(".local")
            .join("state")
            .join("earful")
            .join("earful.log")
    }

    /// The log's text, empty when there is none.
    pub fn log_text(&self) -> String {
        fs::read_to_string(self.log_file()).unwrap_or_default()
    }

    pub fn write_config(&self, text: &str) {
        let dir = self.root.join("config").join("earful");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("config.toml"), text).unwrap();
    }

    pub fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(BIN);
        command
            .args(args)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("HOME", self.root.join("home"))
            .env("XDG_RUNTIME_DIR", self.root.join("run"))
            .env("XDG_CONFIG_HOME", self.root.join("config"))
            .env("XDG_DATA_HOME", self.root.join("data"))
            .env(reaper::VAR, self.reaper.mark().1)
            .env("EARFUL_TEST_WORKER", worker())
            .stdin(Stdio::null());
        command
    }

    /// Runs a CLI command to the end.
    pub fn run(&self, args: &[&str]) -> Output {
        self.command(args).output().unwrap()
    }

    /// Runs a CLI command and parses its `--json` output.
    pub fn run_json(&self, args: &[&str]) -> (i32, Value) {
        let output = self.run(args);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let value =
            serde_json::from_str(stdout.trim()).unwrap_or_else(|_| panic!("not JSON: {stdout:?}"));
        (output.status.code().unwrap_or(-1), value)
    }

    /// Starts `earful serve` and waits for its connection file.
    pub fn serve(&mut self) -> ConnectionInfo {
        self.serve_with(&[])
    }

    /// Starts `earful serve` with more arguments (such as `--test-script`) and waits for its connection file.
    pub fn serve_with(&mut self, args: &[&str]) -> ConnectionInfo {
        self.serve_with_env(args, &[])
    }

    /// Starts `earful serve` with more arguments and environment variables, and waits for its connection file.
    pub fn serve_with_env(
        &mut self,
        args: &[&str],
        vars: &[(&str, &std::ffi::OsStr)],
    ) -> ConnectionInfo {
        let mut all = vec!["serve"];
        all.extend_from_slice(args);
        let child = self
            .command(&all)
            .envs(vars.iter().copied())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        self.children.push(child);
        let info = wait_for(|| self.connection().filter(|i| i.pid == pid));
        info.expect("the service wrote no connection file")
    }

    /// Waits for the last service started with [`serve`] to exit, up to `HANG`; returns its exit code.
    pub fn wait_exit(&mut self) -> Option<i32> {
        let child = self.children.last_mut()?;
        wait_for(|| child.try_wait().unwrap()).and_then(|status| status.code())
    }

    pub fn connection(&self) -> Option<ConnectionInfo> {
        runtime::read_connection(&self.runtime_dir())
    }

    /// The names in the runtime folder, sorted.
    pub fn runtime_files(&self) -> Vec<String> {
        let mut names: Vec<String> = match fs::read_dir(self.runtime_dir()) {
            Ok(entries) => entries
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .collect(),
            Err(_) => Vec::new(),
        };
        names.sort();
        names
    }
}

impl Drop for TestEnv {
    fn drop(&mut self) {
        if let Some(info) = self.connection() {
            let _ = Command::new("kill").arg(info.pid.to_string()).status();
        }
        for child in &mut self.children {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.fakes.kill();
        let _ = fs::remove_dir_all(&self.root);
    }
}

/// Polls `f` until it gives a value, up to `HANG`.
pub fn wait_for<T>(mut f: impl FnMut() -> Option<T>) -> Option<T> {
    let mut value = None;
    hang::wait(|| {
        value = f();
        value.is_some()
    });
    value
}

pub fn pid_alive(pid: u32) -> bool {
    // A zombie (exited, not yet reaped) still has a /proc entry; its state is Z.
    fs::read_to_string(format!("/proc/{pid}/stat"))
        .map(|stat| {
            stat.rsplit(')')
                .next()
                .is_some_and(|rest| !rest.trim_start().starts_with('Z'))
        })
        .unwrap_or(false)
}

pub type Ws = WebSocketStream<TcpStream>;

/// Opens a WebSocket to `url`, with an optional `Host` override and `Origin`.
pub async fn ws_connect(
    url: &str,
    host: Option<&str>,
    origin: Option<&str>,
) -> Result<Ws, WsError> {
    let mut request = url.into_client_request()?;
    if let Some(host) = host {
        request
            .headers_mut()
            .insert("Host", HeaderValue::from_str(host).unwrap());
    }
    if let Some(origin) = origin {
        request
            .headers_mut()
            .insert("Origin", HeaderValue::from_str(origin).unwrap());
    }
    let stream = TcpStream::connect(url.trim_start_matches("ws://"))
        .await
        .unwrap();
    tokio_tungstenite::client_async(request, stream)
        .await
        .map(|(ws, _)| ws)
}

pub async fn send(ws: &mut Ws, value: Value) {
    ws.send(Message::text(value.to_string())).await.unwrap();
}

/// The next JSON text message, or `None` when the connection closes or `HANG` passes.
pub async fn recv(ws: &mut Ws) -> Option<Value> {
    let next = async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Text(text))) => return Some(serde_json::from_str(&text).unwrap()),
                Some(Ok(Message::Close(_)) | Err(_)) | None => return None,
                Some(Ok(_)) => {}
            }
        }
    };
    tokio::time::timeout(HANG, next).await.ok().flatten()
}

/// True when the service closes the connection, within `HANG`.
pub async fn closes(ws: &mut Ws) -> bool {
    let closed = async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Close(_)) | Err(_)) | None => return,
                Some(Ok(_)) => {}
            }
        }
    };
    tokio::time::timeout(HANG, closed).await.is_ok()
}

pub fn hello_request(token: &str, protocol: &str) -> Value {
    hello_request_as(token, protocol, "test")
}

pub fn hello_request_as(token: &str, protocol: &str, name: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": 1, "method": "hello",
           "params": {"token": token, "client": {"name": name, "version": "0"}, "protocol": protocol}})
}

/// Connects and completes `hello`.
pub async fn connect_hello(info: &ConnectionInfo) -> Ws {
    connect_hello_as(info, "test").await
}

/// Connects and completes `hello` as client `name`.
pub async fn connect_hello_as(info: &ConnectionInfo, name: &str) -> Ws {
    let mut ws = ws_connect(&info.url, None, None).await.unwrap();
    send(&mut ws, hello_request_as(&info.token, "1.0", name)).await;
    let reply = recv(&mut ws).await.expect("hello reply");
    assert!(reply.get("result").is_some(), "hello failed: {reply}");
    ws
}

pub async fn call(ws: &mut Ws, id: u64, method: &str, params: Value) -> Value {
    send(
        ws,
        json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}),
    )
    .await;
    loop {
        let reply = recv(ws).await.expect("reply");
        if reply.get("id") == Some(&json!(id)) {
            return reply;
        }
    }
}
