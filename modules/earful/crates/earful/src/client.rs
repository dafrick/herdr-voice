//! The CLI's side of the protocol: find the running service through `connection.json`, start it when a command
//! needs it (design 1), connect, send `hello` and make calls.

use std::collections::VecDeque;
use std::io;
use std::net::SocketAddr;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use earful_proto::rpc::{Hello, Method};
use earful_proto::types::{ClientInfo, HelloParams, HelloResult};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::net::TcpStream;
use tokio::time::{Instant, sleep, timeout};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;

use crate::jsonrpc::{Response, RpcError};
use crate::paths::Paths;
use crate::runtime::{self, ConnectionInfo, DirError};

/// How long a command waits for a service it started (design 1). A service starts in well under 2 s, but on a slow
/// or busy machine it can take longer; giving up sooner would report a failure while it still comes up.
pub const START_TIMEOUT: Duration = Duration::from_secs(10);
/// How long one connection attempt may take; a stale connection file may name a port nobody answers on.
const CONNECT_TIMEOUT: Duration = Duration::from_millis(500);
/// How long a call may take.
const CALL_TIMEOUT: Duration = Duration::from_secs(5);
/// The name the CLI gives in `hello`; sessions it starts show this owner.
pub const CLIENT_NAME: &str = "cli";

/// Why a call failed.
#[derive(Debug)]
pub enum ClientError {
    /// The connection could not be made or broke.
    Connection(String),
    /// The service answered with an error.
    Rpc(RpcError),
}

impl std::fmt::Display for ClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ClientError::Connection(why) => write!(f, "{why}"),
            ClientError::Rpc(err) => write!(f, "{}", err.message),
        }
    }
}

/// A connection to the service, past `hello`.
pub struct Client {
    ws: WebSocketStream<TcpStream>,
    next_id: u64,
    /// Notifications (`event.*`) that arrived while waiting for a reply, oldest first.
    events: VecDeque<(String, Value)>,
    /// The service closed the connection.
    closed: bool,
    /// What `hello` returned.
    pub hello: HelloResult,
    /// The connection file it came from.
    pub info: ConnectionInfo,
}

/// The protocol `MAJOR.MINOR` this client needs (ADR 0010): the oldest version that has every method, field and
/// value the CLI uses, set by hand, not the version this build speaks. A newer CLI must still reach, show and
/// stop an older service that is still running, such as 0.1.0-rc.1's (protocol 1.0.0). Raise it only when the CLI
/// starts using something a later minor added (Earful's CONTRIBUTING, "Changing the protocol").
pub const NEEDED_PROTOCOL: &str = "1.0";

fn loopback_addr(url: &str) -> Option<SocketAddr> {
    let addr: SocketAddr = url.strip_prefix("ws://")?.parse().ok()?;
    addr.ip().is_loopback().then_some(addr)
}

impl Client {
    /// Connects to `info` and sends `hello`.
    pub async fn connect(info: &ConnectionInfo) -> Result<Client, ClientError> {
        let lost = |why: &str| ClientError::Connection(why.to_string());
        let addr = loopback_addr(&info.url)
            .ok_or_else(|| lost("the connection file names no loopback address"))?;
        let stream = timeout(CONNECT_TIMEOUT, TcpStream::connect(addr))
            .await
            .map_err(|_| lost("the service did not answer"))?
            .map_err(|_| lost("the service did not answer"))?;
        let config = crate::server::ws_config();
        let (ws, _) = timeout(
            CONNECT_TIMEOUT,
            tokio_tungstenite::client_async_with_config(info.url.as_str(), stream, Some(config)),
        )
        .await
        .map_err(|_| lost("the service did not answer"))?
        .map_err(|_| lost("the WebSocket handshake failed"))?;
        let mut client = Client {
            ws,
            next_id: 1,
            events: VecDeque::new(),
            closed: false,
            hello: HelloResult {
                service_version: String::new(),
                protocol: String::new(),
                features: Vec::new(),
                sinks: Vec::new(),
                backend: earful_proto::types::Backend::Unknown,
                backends: Vec::new(),
            },
            info: info.clone(),
        };
        let params = HelloParams {
            token: info.token.clone(),
            client: ClientInfo {
                name: CLIENT_NAME.into(),
                version: env!("CARGO_PKG_VERSION").into(),
            },
            protocol: NEEDED_PROTOCOL.into(),
        };
        client.hello = client.call::<Hello>(&params).await?;
        Ok(client)
    }

    /// Calls method `M`.
    pub async fn call<M: Method>(&mut self, params: &M::Params) -> Result<M::Result, ClientError> {
        let id = self.next_id;
        self.next_id += 1;
        let request =
            serde_json::json!({"jsonrpc": "2.0", "id": id, "method": M::NAME, "params": params});
        let lost = || ClientError::Connection("the connection to the service closed".into());
        self.ws
            .send(Message::text(request.to_string()))
            .await
            .map_err(|_| lost())?;
        let deadline = Instant::now() + CALL_TIMEOUT;
        loop {
            let message = tokio::time::timeout_at(deadline, self.ws.next())
                .await
                .map_err(|_| ClientError::Connection("the service did not reply in time".into()))?;
            let text = match message {
                Some(Ok(Message::Text(text))) => text,
                Some(Ok(Message::Close(_)) | Err(_)) | None => return Err(lost()),
                Some(Ok(_)) => continue,
            };
            let Ok(value) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if let Some(method) = value.get("method").and_then(Value::as_str) {
                let params = value.get("params").cloned().unwrap_or(Value::Null);
                self.events.push_back((method.to_string(), params));
                continue;
            }
            let Ok(response) = serde_json::from_value::<Response>(value) else {
                continue;
            };
            if response.id != id {
                continue;
            }
            if let Some(error) = response.error {
                return Err(ClientError::Rpc(error));
            }
            return serde_json::from_value(response.result.unwrap_or(Value::Null)).map_err(|_| {
                ClientError::Connection("the service sent a reply this client cannot read".into())
            });
        }
    }

    /// The next notification (`event.*` and its params), waiting up to `limit`; `None` when none came or the
    /// connection closed.
    pub async fn next_event(&mut self, limit: Duration) -> Option<(String, Value)> {
        if let Some(event) = self.events.pop_front() {
            return Some(event);
        }
        let deadline = Instant::now() + limit;
        loop {
            let message = tokio::time::timeout_at(deadline, self.ws.next())
                .await
                .ok()?;
            let text = match message {
                Some(Ok(Message::Text(text))) => text,
                Some(Ok(Message::Close(_)) | Err(_)) | None => {
                    self.closed = true;
                    return None;
                }
                Some(Ok(_)) => continue,
            };
            let Ok(value) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if let Some(method) = value.get("method").and_then(Value::as_str) {
                let params = value.get("params").cloned().unwrap_or(Value::Null);
                return Some((method.to_string(), params));
            }
        }
    }

    /// Whether [`Client::next_event`] saw the connection close.
    pub fn is_closed(&self) -> bool {
        self.closed
    }

    /// Waits until the service closes the connection, up to `limit`; true if it did.
    pub async fn wait_closed(&mut self, limit: Duration) -> bool {
        timeout(limit, async {
            loop {
                match self.ws.next().await {
                    Some(Ok(Message::Close(_)) | Err(_)) | None => return,
                    Some(Ok(_)) => {}
                }
            }
        })
        .await
        .is_ok()
    }
}

/// How long [`connect_running`] keeps trying a service that holds its lock but closed the connection before `hello`
/// was answered: one too busy, or one whose pending slots a flood of connections keeps evicting this client from.
pub const RUNNING_RETRY: Duration = Duration::from_secs(2);

/// Connects to the running service. `Ok(None)` when none runs (no connection file, or a stale one). An error when
/// one answers but refuses this client, such as a protocol mismatch (`ClientError::Rpc`, ADR 0010), or when one
/// holds the lock but did not accept the connection within [`RUNNING_RETRY`] (`ClientError::Connection`): it runs,
/// so it is never reported as not running. Never starts it.
pub async fn connect_running(paths: &Paths) -> Result<Option<Client>, ClientError> {
    let Some(info) = runtime::read_connection(&paths.runtime_dir) else {
        return Ok(None);
    };
    // No service holds the lock: the file is stale, and another program may listen on its port by now
    // (harden-dependency-use design 9). Remove it, if it is still the one read, rather than connect.
    if !runtime::service_holds_lock(&paths.runtime_dir) {
        runtime::remove_connection(&paths.runtime_dir, &info.token);
        return Ok(None);
    }
    let deadline = Instant::now() + RUNNING_RETRY;
    loop {
        let why = match Client::connect(&info).await {
            Ok(client) => return Ok(Some(client)),
            Err(ClientError::Rpc(error)) => return Err(ClientError::Rpc(error)),
            Err(ClientError::Connection(why)) => why,
        };
        // It stopped meanwhile: then it is not running, as before.
        let same =
            runtime::read_connection(&paths.runtime_dir).is_some_and(|now| now.token == info.token);
        if !same || !runtime::service_holds_lock(&paths.runtime_dir) {
            return Ok(None);
        }
        if Instant::now() >= deadline {
            return Err(ClientError::Connection(why));
        }
        sleep(Duration::from_millis(50)).await;
    }
}

/// [`connect_running`]'s error as a [`StartError`].
fn running_error(err: ClientError) -> StartError {
    match err {
        ClientError::Rpc(error) => StartError::Rpc(error),
        ClientError::Connection(why) => StartError::Unreachable(why),
    }
}

/// Starts `earful serve --detach` in the background with no inherited input or output; the service leaves this
/// session (setsid) itself. A second start while one runs exits at once, so racing starters end with one service.
fn spawn_service() -> io::Result<Child> {
    let exe = std::env::current_exe()?;
    let mut command = Command::new(exe);
    // The speech engine's run-time variables never reach the service (switch-to-transcribe-cpp design 4).
    crate::variant::without_engine_variables(&mut command)
        .args(["serve", "--detach"])
        // A Wayland socket passed down by number belongs to the starter, not to a long-lived service, and
        // wayland-client takes it out of the environment in a way that is unsound in a threaded process
        // (wayland-rs #950). The service connects through WAYLAND_DISPLAY.
        .env_remove("WAYLAND_SOCKET")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
}

/// Why the service could not be reached or started.
#[derive(Debug)]
pub enum StartError {
    /// The runtime folder cannot be used.
    Dir(DirError),
    /// Spawning failed.
    Spawn(io::Error),
    /// A service answered but refused this client.
    Rpc(RpcError),
    /// A service runs (it holds the lock) but did not accept the connection.
    Unreachable(String),
    /// The service it started stopped with an error before it served.
    Exited,
    /// It did not answer within [`START_TIMEOUT`].
    Timeout,
}

/// Connects to the service, starting it first if no service answers, and retries for up to [`START_TIMEOUT`].
/// A service that exits without serving but without an error (it found the lock of one that was stopping) is
/// started again; one that exits with an error ends the wait at once.
pub async fn connect_or_start(paths: &Paths) -> Result<Client, StartError> {
    if let Some(client) = connect_running(paths).await.map_err(running_error)? {
        return Ok(client);
    }
    runtime::ensure_dir(&paths.runtime_dir).map_err(StartError::Dir)?;
    let mut child = spawn_service().map_err(StartError::Spawn)?;
    let deadline = Instant::now() + START_TIMEOUT;
    while Instant::now() < deadline {
        sleep(Duration::from_millis(25)).await;
        if let Some(client) = connect_running(paths).await.map_err(running_error)? {
            let _ = child.try_wait();
            return Ok(client);
        }
        if let Ok(Some(status)) = child.try_wait()
            && runtime::read_connection(&paths.runtime_dir).is_none()
        {
            if !status.success() {
                return Err(StartError::Exited);
            }
            child = spawn_service().map_err(StartError::Spawn)?;
        }
    }
    Err(StartError::Timeout)
}

/// Whether the runtime folder is free of a service: no connection file, no lock file.
pub fn runtime_is_clear(dir: &Path) -> bool {
    !dir.join(runtime::CONNECTION_FILE).exists() && !dir.join(runtime::LOCK_FILE).exists()
}
