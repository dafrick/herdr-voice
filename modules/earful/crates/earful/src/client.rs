//! The CLI's side of the protocol: find the running service through `connection.json`, start it when a command
//! needs it (design 1), connect, send `hello` and make calls.

use std::io;
use std::net::SocketAddr;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

use earful_proto::PROTOCOL_VERSION;
use earful_proto::rpc::{Hello, Method};
use earful_proto::types::{ClientInfo, HelloParams, HelloResult};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::net::TcpStream;
use tokio::time::{Instant, sleep, timeout};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

use crate::jsonrpc::{Response, RpcError};
use crate::paths::Paths;
use crate::runtime::{self, ConnectionInfo};
use crate::server::MAX_MESSAGE_BYTES;

/// How long a command waits for a service it started (design 1).
pub const START_TIMEOUT: Duration = Duration::from_secs(2);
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
    /// What `hello` returned.
    pub hello: HelloResult,
    /// The connection file it came from.
    pub info: ConnectionInfo,
}

/// The `MAJOR.MINOR` this client needs.
fn wanted_protocol() -> String {
    PROTOCOL_VERSION
        .rsplit_once('.')
        .map_or(PROTOCOL_VERSION, |(major_minor, _)| major_minor)
        .to_string()
}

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
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_MESSAGE_BYTES))
            .max_frame_size(Some(MAX_MESSAGE_BYTES));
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
            hello: HelloResult {
                service_version: String::new(),
                protocol: String::new(),
                features: Vec::new(),
                sinks: Vec::new(),
                backend: earful_proto::types::Backend::Unknown,
            },
            info: info.clone(),
        };
        let params = HelloParams {
            token: info.token.clone(),
            client: ClientInfo {
                name: CLIENT_NAME.into(),
                version: env!("CARGO_PKG_VERSION").into(),
            },
            protocol: wanted_protocol(),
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
            let Ok(response) = serde_json::from_str::<Response>(&text) else {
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

/// Connects to the running service, if there is one. Never starts it.
pub async fn connect_running(paths: &Paths) -> Option<Client> {
    let info = runtime::read_connection(&paths.runtime_dir)?;
    Client::connect(&info).await.ok()
}

/// Starts `earful serve` in the background: its own process group, no terminal, no inherited output. A second
/// start while one runs exits at once, so racing starters end with one service.
fn spawn_service() -> io::Result<()> {
    use std::os::unix::process::CommandExt;
    let exe = std::env::current_exe()?;
    Command::new(exe)
        .arg("serve")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()?;
    Ok(())
}

/// Why the service could not be reached or started.
#[derive(Debug)]
pub enum StartError {
    /// The paths are not set.
    Paths(String),
    /// Spawning failed.
    Spawn(io::Error),
    /// It did not answer within [`START_TIMEOUT`].
    Timeout,
}

/// Connects to the service, starting it first if no service answers, and retries for up to [`START_TIMEOUT`].
pub async fn connect_or_start(paths: &Paths) -> Result<Client, StartError> {
    if let Some(client) = connect_running(paths).await {
        return Ok(client);
    }
    runtime::ensure_dir(&paths.runtime_dir).map_err(|err| StartError::Paths(err.to_string()))?;
    spawn_service().map_err(StartError::Spawn)?;
    let deadline = Instant::now() + START_TIMEOUT;
    while Instant::now() < deadline {
        sleep(Duration::from_millis(25)).await;
        if let Some(client) = connect_running(paths).await {
            return Ok(client);
        }
    }
    Err(StartError::Timeout)
}

/// Whether the runtime folder is free of a service: no connection file, no lock file.
pub fn runtime_is_clear(dir: &Path) -> bool {
    !dir.join(runtime::CONNECTION_FILE).exists() && !dir.join(runtime::LOCK_FILE).exists()
}
