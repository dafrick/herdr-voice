//! The WebSocket server (ADR 0009, architecture §4.1): `127.0.0.1` on a port the OS picks, `Host` and `Origin`
//! checked in the handshake, JSON-RPC 2.0 one message per text frame up to 1 MiB, `hello` with the token first,
//! then the dispatch table. It also decides when the service stops: on `service.stop`, after the idle time, or
//! when the caller's shutdown future ends.

use std::collections::VecDeque;
use std::future::Future;
use std::io;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use earful_proto::PROTOCOL_VERSION;
use earful_proto::errors::{ErrorCode, ErrorData};
use earful_proto::rpc::{self, Event, Method};
use earful_proto::types::{
    Backend, Config, ConfigSetParams, DeviceLevels, DevicesMonitorParams, DictationCancelParams,
    DictationFinishParams, DictationResult, Empty, EventsSubscribeParams, HelloResult, Level,
    ModelProgress, ModelsCancelParams, ModelsCancelResult, ModelsInstallParams, ModelsRemoveParams,
    ResultCopyParams, ResultDeliverParams, ServiceStopParams, Session, Topic,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use subtle::ConstantTimeEq;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, broadcast, oneshot, watch};
use tokio::task::JoinSet;
use tokio::time::{Instant, sleep_until, timeout};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::handshake::server::{
    ErrorResponse, Request, Response as HsResponse,
};
use tokio_tungstenite::tungstenite::http::{StatusCode, header};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

use crate::config::{self, ConfigError};
use crate::events::{ClientConnection, ConnectionId, Hub, STATE_INTERVAL};
use crate::jsonrpc::{
    self, INVALID_PARAMS, INVALID_REQUEST, METHOD_NOT_FOUND, Response, RpcError, parse_hello,
};
use crate::models::catalogue::Catalogue;
use crate::models::download::Fetch;
use crate::models::{ModelError, Models};
use crate::paths::Paths;
use crate::runtime::ConnectionInfo;
use crate::session::{self, Deps, DeviceTestGuard, Engine};
use crate::sink::text::label;

/// The largest message (and frame) a client may send.
pub const MAX_MESSAGE_BYTES: usize = 1024 * 1024;
/// Outgoing bytes collected before tungstenite writes them to the socket (its default, set explicitly).
pub const WRITE_BUFFER_BYTES: usize = 128 * 1024;
/// The most outgoing bytes tungstenite holds for one connection; a message that would go past it fails, which
/// closes the connection. tungstenite's default is unbounded. Each message is flushed before the next, so the
/// buffer holds at most one message (up to [`MAX_MESSAGE_BYTES`], the most a client accepts) and a pending
/// control frame; this keeps that true if that ever changes.
pub const MAX_WRITE_BUFFER_BYTES: usize = 2 * MAX_MESSAGE_BYTES;
// tungstenite needs room for the write buffer and one whole message (it panics otherwise).
const _: () = assert!(MAX_WRITE_BUFFER_BYTES >= WRITE_BUFFER_BYTES + MAX_MESSAGE_BYTES);
/// How long a new connection has to complete the WebSocket handshake and send `hello`. A real client does both
/// in milliseconds; a short limit keeps idle sockets from holding the pre-hello slots.
pub const HELLO_TIMEOUT: Duration = Duration::from_millis(500);
pub use crate::jsonrpc::MAX_HELLO_BYTES;
/// The longest client name and version kept from `hello`; longer ones are cut.
pub const MAX_CLIENT_LABEL_CHARS: usize = 64;
/// How long a stopping service waits for cancelled installs to end.
const INSTALLS_END_TIMEOUT: Duration = Duration::from_secs(2);
/// How long stopping at once waits for a cancelled session to end.
const SESSION_END_TIMEOUT: Duration = Duration::from_secs(2);
/// How long stopping waits for connections to close.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(1);
/// The most connections that have not sent `hello` yet. Anyone on the machine can open these, so they have their
/// own, smaller cap and never take the slots of clients that proved the token. When all are taken, the oldest is
/// closed to make room, so idle sockets cannot keep a real client out (harden-dependency-use design 5).
pub const MAX_PENDING: usize = 16;
/// The most connections past `hello`; another `hello` is answered by closing.
pub const MAX_CLIENTS: usize = 64;
/// How long the whole send of one message to a client may take; a client that has not taken in all of it by then
/// (one that stopped reading, or reads too slowly) is disconnected, so it cannot hold its slot or make the service
/// buffer events for it without end.
pub const WRITE_TIMEOUT: Duration = Duration::from_secs(10);

/// What the service offers, as `hello` reports it, and where it keeps its settings and models.
#[derive(Debug, Clone)]
pub struct Options {
    /// The settings at start.
    pub config: Config,
    /// Where `config.set` writes; `None` keeps changes in memory.
    pub config_file: Option<PathBuf>,
    /// The models folder; `None` runs without models (`models.*` then fail and `State.needs` is left alone).
    pub models_dir: Option<PathBuf>,
    /// The models that may be installed.
    pub catalogue: Catalogue,
    /// How models are downloaded.
    pub fetch: Fetch,
    /// Earful's own version.
    pub service_version: String,
    /// The Whisper backend `hello` reports until the transcriber knows its own: the CPU. The service never lists GPUs
    /// itself, so it loads no Vulkan driver (isolate-speech-engine design 2a, 8); the worker does.
    pub backend: Backend,
    /// The backends this Earful can run on, as `hello` lists them ([`crate::variant::backends`]).
    pub backends: Vec<Backend>,
    /// What dictations record from, transcribe with and deliver to; `hello` reports its sinks.
    pub engine: Deps,
    /// How long the whole send of one message to a client may take ([`WRITE_TIMEOUT`]); a client that has not
    /// taken it in by then is disconnected. Tests shorten it.
    pub write_timeout: Duration,
    /// How long a connection may take from accept to a `hello` with the right token ([`HELLO_TIMEOUT`]). Tests
    /// lengthen it where the timeout is not what they test.
    pub hello_timeout: Duration,
    /// Watches each connection's requests and events; test mode logs them ([`Traffic`]). `None` in releases.
    pub traffic: Option<Arc<dyn Traffic>>,
}

/// Watches the protocol traffic of the connections past `hello`. Test mode logs it, so journeys can check which
/// calls and events a client's own connection used (storyboards-as-artifacts design 3).
pub trait Traffic: Send + Sync + std::fmt::Debug {
    /// A request on `connection` that reached its handler: not an unknown method, invalid params or a second `hello`.
    fn request(&self, connection: &ClientConnection, method: &str);
    /// An event sent to `connection`.
    fn event(&self, connection: &ClientConnection, event: &str);
}

/// True when a reply is from the method's handler, whatever it answered, and not a refusal before it.
fn reached_handler(reply: &Result<Value, RpcError>) -> bool {
    !matches!(reply, Err(e) if [METHOD_NOT_FOUND, INVALID_PARAMS, INVALID_REQUEST].contains(&e.code))
}

impl Options {
    /// The options for this build with `config`: kept in memory and without models (so a start fails with
    /// `error_model`), the real microphone, Whisper and sinks, and the last result in memory.
    pub fn new(config: Config) -> Options {
        Options {
            config,
            config_file: None,
            models_dir: None,
            catalogue: Catalogue::builtin(),
            fetch: Fetch::default(),
            service_version: crate::version::reported(),
            backend: Backend::Cpu,
            backends: crate::variant::backends(),
            engine: Deps::system(None),
            write_timeout: WRITE_TIMEOUT,
            hello_timeout: HELLO_TIMEOUT,
            traffic: None,
        }
    }

    /// The options the service runs with: `config` stored in the config file, models in the models folder.
    pub fn for_paths(config: Config, paths: &Paths) -> Options {
        Options {
            config_file: Some(paths.config_file.clone()),
            models_dir: Some(paths.models_dir.clone()),
            ..Options::new(config)
        }
    }
}

/// A stop request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    /// Keep running.
    None,
    /// Stop once no session is active.
    AfterSessions,
    /// Stop at once; engines watching [`Handle::stopping`] cancel their sessions.
    Now,
}

/// Why the service stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Exit {
    /// No session for the idle time.
    Idle,
    /// A `service.stop` request.
    Stopped,
    /// The caller's shutdown future ended (a signal).
    Shutdown,
}

/// Controls a running server from inside the service.
#[derive(Debug, Clone)]
pub struct Handle {
    stop: watch::Sender<Stop>,
}

impl Handle {
    /// Asks the service to stop.
    pub fn request_stop(&self, now: bool) {
        let want = if now { Stop::Now } else { Stop::AfterSessions };
        self.stop.send_if_modified(|stop| {
            let more = matches!(
                (*stop, want),
                (Stop::None, _) | (Stop::AfterSessions, Stop::Now)
            );
            if more {
                *stop = want;
            }
            more
        });
    }

    /// Watches stop requests.
    pub fn stopping(&self) -> watch::Receiver<Stop> {
        self.stop.subscribe()
    }
}

struct Shared {
    hub: Hub,
    /// What `hello` answers; its `backend` is the build's, which [`Shared::hello`] replaces with the transcriber's.
    handle: Handle,
    engine: Engine,
    hello: HelloResult,
    config: config::Store,
    models: Option<Models>,
    token: String,
    port: u16,
    closing: watch::Receiver<bool>,
    /// Connections that have not sent `hello`, oldest first.
    pending: Pending,
    /// Slots for connections past `hello`.
    clients: Arc<Semaphore>,
    /// [`Options::write_timeout`].
    write_timeout: Duration,
    /// [`Options::hello_timeout`].
    hello_timeout: Duration,
    /// [`Options::traffic`].
    traffic: Option<Arc<dyn Traffic>>,
}

impl Shared {
    /// What `hello` answers now.
    fn hello(&self) -> HelloResult {
        let mut hello = self.hello.clone();
        if let Some(backend) = self.engine.backend() {
            hello.backend = backend;
        }
        hello
    }
}

/// A bound server, ready to run.
pub struct Server {
    listener: TcpListener,
    shared: Arc<Shared>,
    closing: watch::Sender<bool>,
}

/// A new 256-bit token from the OS, as hex.
pub fn new_token() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|err| io::Error::other(err.to_string()))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Compares two tokens in constant time (for equal lengths; the length is not secret).
pub fn token_matches(expected: &str, given: &str) -> bool {
    expected.len() == given.len() && bool::from(expected.as_bytes().ct_eq(given.as_bytes()))
}

fn parse_version(text: &str) -> Option<(u64, u64)> {
    let mut parts = text.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    match (parts.next(), parts.next()) {
        (None, _) => {}
        (Some(patch), None) => {
            patch.parse::<u64>().ok()?;
        }
        _ => return None,
    }
    Some((major, minor))
}

/// Checks the protocol a client asks for against the one the service speaks (ADR 0010): the same major and at
/// most the service's minor. Patch versions change only descriptions, so they are not compared.
pub fn negotiate(service: &str, client: &str) -> Result<(), RpcError> {
    let Some((smaj, smin)) = parse_version(service) else {
        return Err(RpcError::standard(
            jsonrpc::INTERNAL_ERROR,
            "The service's protocol version is invalid",
        ));
    };
    let Some((cmaj, cmin)) = parse_version(client) else {
        return Err(RpcError::standard(
            INVALID_PARAMS,
            "protocol must be MAJOR.MINOR or MAJOR.MINOR.PATCH",
        ));
    };
    let code = if cmaj > smaj || (cmaj == smaj && cmin > smin) {
        ErrorCode::ProtocolTooOld
    } else if cmaj < smaj {
        ErrorCode::ProtocolTooNew
    } else {
        return Ok(());
    };
    let mut data = ErrorData::new(code);
    data.service_protocol = Some(service.into());
    data.client_protocol = Some(client.into());
    data.detail = Some(format!(
        "this service speaks protocol {service}; the client asked for {client}"
    ));
    Err(RpcError::protocol(data))
}

/// Checks the handshake's `Host` and `Origin` (ADR 0009): `Host` must be the loopback address with our port, and
/// an `Origin`, when present, must be in `allowed_origins` (compared ignoring ASCII case).
pub fn check_headers(
    request: &Request,
    port: u16,
    allowed_origins: &[String],
) -> Result<(), &'static str> {
    let headers = request.headers();
    let mut hosts = headers.get_all(header::HOST).iter();
    let host = match (hosts.next(), hosts.next()) {
        (Some(host), None) => host.to_str().ok(),
        (Some(_), Some(_)) => return Err("more than one Host"),
        (None, _) => None,
    };
    if host != Some(format!("127.0.0.1:{port}").as_str()) {
        return Err("Host must be the service's loopback address and port");
    }
    let mut origins = headers.get_all(header::ORIGIN).iter();
    match (origins.next(), origins.next()) {
        (None, _) => Ok(()),
        (Some(origin), None) => {
            let origin = origin.to_str().map_err(|_| "Origin is not allowed")?;
            if allowed_origins
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(origin))
            {
                Ok(())
            } else {
                Err("Origin is not allowed; add it to clients.allowed_origins in the config")
            }
        }
        _ => Err("more than one Origin"),
    }
}

impl Server {
    /// Binds `127.0.0.1:0` and makes a new token.
    pub async fn bind(options: Options) -> io::Result<Server> {
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).await?;
        let port = listener.local_addr()?.port();
        let (closing_tx, closing_rx) = watch::channel(false);
        let hub = Hub::default();
        let handle = Handle {
            stop: watch::Sender::new(Stop::None),
        };
        let store = config::Store::new(options.config, options.config_file, options.catalogue);
        let models = options
            .models_dir
            .map(|dir| Models::new(dir, options.fetch, hub.clone(), store.clone()));
        if let Some(models) = &models {
            // What a service that stopped or crashed during a download left.
            models.remove_partials();
            models.refresh_needs();
            // Hash the selected model in the background, so the first dictation need not wait for it.
            models.warm();
        }
        let live = store.clone();
        let mut deps = options.engine;
        let resolver = deps
            .model
            .take()
            .unwrap_or_else(|| session::installed_model(models.clone(), store.clone()));
        let engine = Engine::new(
            hub.clone(),
            deps,
            resolver,
            Arc::new(move || live.get()),
            handle.stopping(),
        );
        // The GPU fallback saves `backend = "cpu"`, as a Save of "Run on" would (isolate-speech-engine design 9).
        let saving = store.clone();
        engine.on_gpu_fallback(Arc::new(move || {
            match saving.set_backend_cpu() {
                Ok(_) => crate::log_line!("earful: info: saved backend = \"cpu\" after the GPU crash"),
                Err(e) => crate::log_line!(
                    "earful: warning: cannot save backend = \"cpu\" after the GPU crash ({e}); Earful still runs \
                     on the CPU until it stops"
                ),
            }
        }));
        let shared = Shared {
            hub,
            handle,
            hello: HelloResult {
                service_version: options.service_version,
                protocol: PROTOCOL_VERSION.into(),
                features: Vec::new(),
                sinks: engine.sinks(),
                backend: options.backend,
                backends: options.backends,
            },
            engine,
            config: store,
            models,
            token: new_token()?,
            port,
            closing: closing_rx,
            pending: Pending::default(),
            clients: Arc::new(Semaphore::new(MAX_CLIENTS)),
            write_timeout: options.write_timeout,
            hello_timeout: options.hello_timeout,
            traffic: options.traffic,
        };
        Ok(Server {
            listener,
            shared: Arc::new(shared),
            closing: closing_tx,
        })
    }

    /// The Whisper backend `hello` reports: the transcriber's when it knows it, else the build's.
    pub fn backend(&self) -> Backend {
        self.shared.hello().backend
    }

    /// What `connection.json` holds for this server.
    pub fn connection_info(&self) -> ConnectionInfo {
        ConnectionInfo {
            url: format!("ws://127.0.0.1:{}", self.shared.port),
            token: self.shared.token.clone(),
            pid: std::process::id(),
        }
    }

    /// The event hub engines publish to.
    pub fn hub(&self) -> Hub {
        self.shared.hub.clone()
    }

    /// The stop control.
    pub fn handle(&self) -> Handle {
        self.shared.handle.clone()
    }

    /// The settings. The session engine reads the config here at each start.
    pub fn config(&self) -> config::Store {
        self.shared.config.clone()
    }

    /// The models, when the service has a models folder. The transcriber loads
    /// [`Models::selected_path`].
    pub fn models(&self) -> Option<Models> {
        self.shared.models.clone()
    }

    /// Serves until a stop request, the idle time or `shutdown`. `before_close` runs once the decision to stop
    /// is made and before connections are closed, so a client that sees its connection close finds no
    /// connection file.
    pub async fn run(
        self,
        shutdown: impl Future<Output = ()>,
        before_close: impl FnOnce(),
    ) -> Exit {
        let Server {
            listener,
            shared,
            closing,
        } = self;
        let mut connections = JoinSet::new();
        let mut state = shared.hub.watch_state();
        let mut stop = shared.handle.stopping();
        let mut settings = shared.config.watch();
        let mut downloads = match &shared.models {
            Some(models) => models.watch_active(),
            None => watch::channel(0).1,
        };
        let mut idle_since = Instant::now();
        tokio::pin!(shutdown);
        let exit = loop {
            let (idle, clear_s) = {
                let config = settings.borrow_and_update();
                (
                    Duration::from_secs(config.idle_exit_s.into()),
                    config.clipboard_clear_s,
                )
            };
            shared
                .engine
                .clipboard()
                .set_clear_after(crate::sink::clipboard::clear_after(clear_s));
            // A model download counts as activity, so the service does not exit in the middle of one.
            let no_sessions = state.borrow_and_update().sessions.is_empty()
                && *downloads.borrow_and_update() == 0;
            match *stop.borrow_and_update() {
                Stop::Now => break Exit::Stopped,
                Stop::AfterSessions if no_sessions => break Exit::Stopped,
                _ => {}
            }
            tokio::select! {
                () = &mut shutdown => break Exit::Shutdown,
                () = sleep_until(idle_since + idle), if no_sessions => break Exit::Idle,
                // The idle time counts from the last change: while sessions run it is not counted at all, and
                // the last session ending is a change.
                _ = state.changed() => idle_since = Instant::now(),
                _ = downloads.changed() => idle_since = Instant::now(),
                _ = settings.changed() => {}
                _ = stop.changed() => {}
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else { continue };
                    while connections.try_join_next().is_some() {}
                    let slot = shared.pending.admit();
                    connections.spawn(serve_connection(stream, shared.clone(), slot));
                }
            }
        };
        drop(listener);
        if let Some(models) = &shared.models {
            models.cancel_all();
            // The cancelled installs end at once (their agents are shut down) and delete their partial files;
            // wait a moment for that, so they are not left for the next start.
            let mut active = models.watch_active();
            let _ = timeout(INSTALLS_END_TIMEOUT, active.wait_for(|n| *n == 0)).await;
        }
        // A signal is a stop with `--now`: cancel the session and give it a moment to end, so its outcome is
        // published and its inference stopped before the runtime goes.
        if !state.borrow().sessions.is_empty() {
            shared.engine.cancel_all();
            let _ = timeout(
                SESSION_END_TIMEOUT,
                state.wait_for(|s| s.sessions.is_empty()),
            )
            .await;
        }
        before_close();
        let _ = closing.send(true);
        let _ = timeout(CLOSE_TIMEOUT, async {
            while connections.join_next().await.is_some() {}
        })
        .await;
        connections.abort_all();
        // Text kept for a timed clear goes with the service (harden-dependency-use design 10).
        shared.engine.clipboard().release();
        exit
    }
}

async fn close(ws: &mut WebSocketStream<TcpStream>, code: CloseCode, reason: &'static str) {
    let frame = CloseFrame {
        code,
        reason: reason.into(),
    };
    let _ = timeout(Duration::from_millis(200), ws.close(Some(frame))).await;
}

/// The WebSocket limits of both ends, the service and the CLI's client: messages and frames up to
/// [`MAX_MESSAGE_BYTES`] in, and at most [`MAX_WRITE_BUFFER_BYTES`] buffered out.
pub fn ws_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE_BYTES))
        .max_frame_size(Some(MAX_MESSAGE_BYTES))
        .write_buffer_size(WRITE_BUFFER_BYTES)
        .max_write_buffer_size(MAX_WRITE_BUFFER_BYTES)
}

/// Sends the event `name` to the connection `me` and tells `traffic`.
async fn send_event<T: serde::Serialize>(
    ws: &mut WebSocketStream<TcpStream>,
    traffic: Option<&Arc<dyn Traffic>>,
    me: &ClientConnection,
    name: &str,
    payload: &T,
    limit: Duration,
) -> Result<(), Unsent> {
    send(ws, jsonrpc::notification(name, payload), limit).await?;
    if let Some(traffic) = traffic {
        traffic.event(me, name);
    }
    Ok(())
}

/// Why a message was not sent.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Unsent {
    /// The client did not take it in within the write timeout: it reads too slowly, or not at all.
    TimedOut,
    /// Writing failed (the connection broke).
    Failed(String),
}

/// Sends one message and waits until it is written to the socket, for at most `limit` in all. On an error the
/// caller drops the connection with whatever it buffered.
async fn send(
    ws: &mut WebSocketStream<TcpStream>,
    text: String,
    limit: Duration,
) -> Result<(), Unsent> {
    match timeout(limit, ws.send(Message::text(text))).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(err)) => Err(Unsent::Failed(err.to_string())),
        Err(_) => Err(Unsent::TimedOut),
    }
}

/// The connections that have not sent `hello` yet, oldest first, each with the sender that closes it.
#[derive(Default)]
struct Pending {
    inner: Mutex<PendingInner>,
}

#[derive(Default)]
struct PendingInner {
    next: u64,
    queue: VecDeque<(u64, oneshot::Sender<()>)>,
}

/// A pending connection's place: `evicted` fires when a newer connection needs it. Dropping it frees the place.
struct PendingSlot<'a> {
    id: u64,
    evicted: oneshot::Receiver<()>,
    pending: &'a Pending,
}

impl Pending {
    /// A place for a new connection, closing the oldest pending one when all [`MAX_PENDING`] are taken.
    fn admit(&self) -> (u64, oneshot::Receiver<()>) {
        let (tx, rx) = oneshot::channel();
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while inner.queue.len() >= MAX_PENDING {
            if let Some((_, oldest)) = inner.queue.pop_front() {
                let _ = oldest.send(());
            }
        }
        let id = inner.next;
        inner.next += 1;
        inner.queue.push_back((id, tx));
        (id, rx)
    }

    fn leave(&self, id: u64) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        inner.queue.retain(|(i, _)| *i != id);
    }

    /// How many connections are waiting for `hello`.
    #[cfg(test)]
    fn len(&self) -> usize {
        self.inner.lock().unwrap().queue.len()
    }
}

impl Drop for PendingSlot<'_> {
    fn drop(&mut self) {
        self.pending.leave(self.id);
    }
}

/// One connection: handshake, `hello`, then requests and events until either side closes. The pre-hello part
/// holds a pending place, and gives up when a newer connection takes that place or the service starts stopping.
async fn serve_connection(
    stream: TcpStream,
    shared: Arc<Shared>,
    (id, evicted): (u64, oneshot::Receiver<()>),
) {
    let mut closing = shared.closing.clone();
    let mut slot = PendingSlot {
        id,
        evicted,
        pending: &shared.pending,
    };
    let accepted = tokio::select! {
        biased;
        () = async { drop(closing.wait_for(|c| *c).await) } => return,
        // A dropped sender (the service going away) closes it too.
        _ = &mut slot.evicted => return,
        accepted = timeout(shared.hello_timeout, accept(stream, &shared)) => accepted,
    };
    // The token is proved: the pending place goes now, before the reply is written, so no newer connection can
    // evict this client while it waits for its reply.
    drop(slot);
    let Ok(Some(proved)) = accepted else {
        return;
    };
    let Some((ws, client, slot)) = admit(proved, &shared).await else {
        return;
    };
    let me = ClientConnection {
        id: ConnectionId::next(),
        client,
    };
    if let Some(traffic) = &shared.traffic {
        traffic.request(&me, rpc::Hello::NAME);
    }
    let _listed = shared.hub.register(me.clone());
    let mut connection = Connection::new(me.clone(), shared);
    let ended = connection.run(ws).await;
    // Only a connection that followed events: one-shot calls (the CLI's) need no line each.
    if connection.subscribed()
        && let Some(why) = ended.reason()
    {
        crate::log_line!(
            "earful: connection {} ({}) ended: {why}",
            me.id.0,
            me.client
        );
    }
    drop(slot);
}

/// How a connection past `hello` ended, for the log line each one leaves (#47).
#[derive(Debug, Clone, PartialEq, Eq)]
enum Ended {
    /// The service is stopping; it closed the connection.
    Stopping,
    /// The client sent a close frame, with this code if it gave one.
    ClientClosed(Option<CloseCode>),
    /// The connection broke or ended without a close frame.
    ClientGone(String),
    /// A message could not be sent: it timed out ([`Options::write_timeout`]) or the write failed.
    Unsent(Unsent),
    /// The client sent something the protocol does not allow; the service closed the connection.
    Refused(&'static str),
}

impl Ended {
    /// What the log says, or `None` when the service stopping ended it, which needs no line per connection.
    fn reason(&self) -> Option<String> {
        match self {
            Ended::Stopping => None,
            Ended::ClientClosed(Some(code)) => Some(format!("the client closed it (code {})", u16::from(*code))),
            Ended::ClientClosed(None) => Some("the client closed it (no code)".into()),
            Ended::ClientGone(why) => Some(format!("the client went away without closing it ({why})")),
            Ended::Unsent(Unsent::TimedOut) => Some(
                "a message was not taken in time; the client reads too slowly, so the service dropped it".into(),
            ),
            Ended::Unsent(Unsent::Failed(why)) => Some(format!("sending failed ({why})")),
            Ended::Refused(what) => Some(format!("the client sent {what}; the service closed it")),
        }
    }
}

/// A connection whose `hello` carried the right token, not answered yet: the WebSocket, the request id, the reply
/// and the client's name.
type Proved = (WebSocketStream<TcpStream>, Value, Value, String);

/// The handshake and `hello`, up to the token check. Returns the connection once the token is proved, or `None`
/// when it was refused (and closed). A protocol mismatch is answered here, as before.
async fn accept(stream: TcpStream, shared: &Shared) -> Option<Proved> {
    let ws_config = ws_config();
    let port = shared.port;
    let origins = shared.config.get().clients.allowed_origins;
    let callback =
        move |request: &Request, response: HsResponse| -> Result<HsResponse, ErrorResponse> {
            check_headers(request, port, &origins)
                .map(|()| response)
                .map_err(|why| {
                    let mut refusal = ErrorResponse::new(Some(why.to_string()));
                    *refusal.status_mut() = StatusCode::FORBIDDEN;
                    refusal
                })
        };
    let mut ws = tokio_tungstenite::accept_hdr_async_with_config(stream, callback, Some(ws_config))
        .await
        .ok()?;
    let text = match ws.next().await {
        Some(Ok(Message::Text(text))) if text.len() <= MAX_HELLO_BYTES => text,
        Some(Ok(Message::Text(_)) | Err(WsError::Capacity(_))) => {
            close(&mut ws, CloseCode::Size, "message too large").await;
            return None;
        }
        _ => {
            close(&mut ws, CloseCode::Policy, "hello expected").await;
            return None;
        }
    };
    match hello(&text, shared) {
        Ok((id, result, client)) => Some((ws, id, result, client)),
        Err(HelloFailure::Reply(response)) => {
            let _ = send(&mut ws, response.to_text(), shared.write_timeout).await;
            close(&mut ws, CloseCode::Policy, "protocol mismatch").await;
            None
        }
        Err(HelloFailure::Close) => {
            close(
                &mut ws,
                CloseCode::Policy,
                "hello with a valid token expected",
            )
            .await;
            None
        }
    }
}

/// Gives a proved connection its client slot and its `hello` reply, within the write timeout. `None` when all client
/// slots are taken (closed with "try again later") or the reply could not be written.
async fn admit(
    (mut ws, id, result, client): Proved,
    shared: &Shared,
) -> Option<(WebSocketStream<TcpStream>, String, OwnedSemaphorePermit)> {
    let Ok(slot) = shared.clients.clone().try_acquire_owned() else {
        close(&mut ws, CloseCode::Again, "too many clients").await;
        return None;
    };
    if send(
        &mut ws,
        Response::ok(id, result).to_text(),
        shared.write_timeout,
    )
    .await
    .is_err()
    {
        return None;
    }
    Some((ws, client, slot))
}

enum HelloFailure {
    /// Not a `hello` with the right token: close without a reply.
    Close,
    /// A valid token but a protocol the service does not speak: reply, then close.
    Reply(Box<Response>),
}

fn hello(text: &str, shared: &Shared) -> Result<(Value, Value, String), HelloFailure> {
    let (id, params) = parse_hello(text).ok_or(HelloFailure::Close)?;
    if !token_matches(&shared.token, &params.token) {
        return Err(HelloFailure::Close);
    }
    negotiate(&shared.hello.protocol, &params.protocol)
        .map_err(|error| HelloFailure::Reply(Box::new(Response::err(id.clone(), error))))?;
    let result = serde_json::to_value(shared.hello()).map_err(|_| HelloFailure::Close)?;
    Ok((
        id,
        result,
        label(&params.client.name, MAX_CLIENT_LABEL_CHARS),
    ))
}

/// Waits for the state to change; pends for ever without a subscription.
async fn state_changed(
    rx: &mut Option<watch::Receiver<earful_proto::types::State>>,
) -> Result<(), watch::error::RecvError> {
    match rx {
        Some(receiver) => receiver.changed().await,
        None => std::future::pending().await,
    }
}

/// Waits for the next message on an optional broadcast subscription; pends for ever when there is none.
async fn next_event<T: Clone>(rx: &mut Option<broadcast::Receiver<T>>) -> Option<T> {
    let Some(receiver) = rx else {
        return std::future::pending().await;
    };
    loop {
        match receiver.recv().await {
            Ok(value) => return Some(value),
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(broadcast::error::RecvError::Closed) => {
                *rx = None;
                return None;
            }
        }
    }
}

struct Connection {
    me: ClientConnection,
    shared: Arc<Shared>,
    state: Option<watch::Receiver<earful_proto::types::State>>,
    level: Option<broadcast::Receiver<Level>>,
    models: Option<broadcast::Receiver<ModelProgress>>,
    results: Option<broadcast::Receiver<(ConnectionId, DictationResult)>>,
    devices: Option<broadcast::Receiver<(ConnectionId, DeviceLevels)>>,
    /// Ends this connection's device test when the connection goes.
    _device_test: DeviceTestGuard,
    /// A state change waits to be sent.
    state_pending: bool,
    /// When the next `event.state` may go out.
    state_next: Instant,
}

impl Connection {
    fn new(me: ClientConnection, shared: Arc<Shared>) -> Connection {
        let device_test = shared.engine.device_test_guard(me.id);
        Connection {
            me,
            shared,
            state: None,
            level: None,
            models: None,
            results: None,
            devices: None,
            _device_test: device_test,
            state_pending: false,
            state_next: Instant::now(),
        }
    }

    async fn run(&mut self, mut ws: WebSocketStream<TcpStream>) -> Ended {
        let mut closing = self.shared.closing.clone();
        let limit = self.shared.write_timeout;
        loop {
            let state_armed = self.state.is_some() && !self.state_pending;
            tokio::select! {
                biased;
                () = async { drop(closing.wait_for(|c| *c).await) } => {
                    // A result that ended just before the stop, then the last state (a session cancelled by the
                    // stop), still reach the client, in that order. The state is taken first: a result published
                    // before it is then in the channel for the drain (see `send_published_results`).
                    let changed = self.state_pending
                        || self.state.as_ref().is_some_and(|rx| rx.has_changed().unwrap_or(false));
                    let state = if changed { self.state.as_mut().map(|rx| rx.borrow_and_update().clone()) } else { None };
                    let _ = self.send_published_results(&mut ws, limit.min(CLOSE_TIMEOUT)).await;
                    if let Some(state) = state {
                        let _ = send_event(&mut ws, self.shared.traffic.as_ref(), &self.me, rpc::EventState::NAME, &state, limit.min(CLOSE_TIMEOUT)).await;
                    }
                    close(&mut ws, CloseCode::Away, "service stopping").await;
                    return Ended::Stopping;
                }
                message = ws.next() => match message {
                    Some(Ok(Message::Text(text))) => {
                        if let Some(reply) = self.handle(&text).await && let Err(unsent) = send(&mut ws, reply.to_text(), limit).await {
                            return Ended::Unsent(unsent);
                        }
                    }
                    Some(Ok(Message::Binary(_))) => {
                        close(&mut ws, CloseCode::Unsupported, "text frames only").await;
                        return Ended::Refused("a binary frame");
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_))) => {}
                    Some(Err(WsError::Capacity(_))) => {
                        close(&mut ws, CloseCode::Size, "message too large").await;
                        return Ended::Refused("a message too large");
                    }
                    Some(Ok(Message::Close(frame))) => return Ended::ClientClosed(frame.map(|f| f.code)),
                    Some(Err(err)) => return Ended::ClientGone(err.to_string()),
                    None => return Ended::ClientGone("end of stream".into()),
                },
                changed = state_changed(&mut self.state), if state_armed => {
                    if changed.is_err() {
                        self.state = None;
                    } else {
                        self.state_pending = true;
                    }
                }
                () = sleep_until(self.state_next), if self.state_pending => {
                    self.state_pending = false;
                    // Take the state, then send the results published before it, then the state: it may end their
                    // session. Taken in the other order, a session on another thread could publish its result and
                    // end between the two, and the state would go first.
                    let state = self.state.as_mut().map(|rx| rx.borrow_and_update().clone());
                    #[cfg(test)]
                    tests::between_the_two_steps(self.me.id);
                    if let Err(unsent) = self.send_published_results(&mut ws, limit).await {
                        return Ended::Unsent(unsent);
                    }
                    if let Some(state) = state
                        && let Err(unsent) = send_event(&mut ws, self.shared.traffic.as_ref(), &self.me, rpc::EventState::NAME, &state, limit).await
                    {
                        return Ended::Unsent(unsent);
                    }
                    // The gap counts from when the event went out, so a send that a busy machine delays cannot
                    // bring the next one closer than the interval.
                    self.state_next = Instant::now() + STATE_INTERVAL;
                }
                Some(level) = next_event(&mut self.level) => {
                    if let Err(unsent) = send_event(&mut ws, self.shared.traffic.as_ref(), &self.me, rpc::EventLevel::NAME, &level, limit).await {
                        return Ended::Unsent(unsent);
                    }
                }
                Some(progress) = next_event(&mut self.models) => {
                    if let Err(unsent) = send_event(&mut ws, self.shared.traffic.as_ref(), &self.me, rpc::EventModels::NAME, &progress, limit).await {
                        return Ended::Unsent(unsent);
                    }
                }
                Some((to, result)) = next_event(&mut self.results) => {
                    if to == self.me.id
                        && let Err(unsent) = send_event(&mut ws, self.shared.traffic.as_ref(), &self.me, rpc::EventResult::NAME, &result, limit).await
                    {
                        return Ended::Unsent(unsent);
                    }
                }
                Some((to, levels)) = next_event(&mut self.devices) => {
                    if to == self.me.id
                        && let Err(unsent) = send_event(&mut ws, self.shared.traffic.as_ref(), &self.me, rpc::EventDevices::NAME, &levels, limit).await
                    {
                        return Ended::Unsent(unsent);
                    }
                }
            }
        }
    }

    /// Sends this connection's results that are already published, so that none reaches the client after a state
    /// that ends its session. A session publishes its result before it ends, so a result published before a state
    /// that was taken is in the channel by then (the watch's and the channel's locks order the two).
    async fn send_published_results(
        &mut self,
        ws: &mut WebSocketStream<TcpStream>,
        limit: Duration,
    ) -> Result<(), Unsent> {
        let me = self.me.clone();
        let Some(rx) = self.results.as_mut() else {
            return Ok(());
        };
        loop {
            match rx.try_recv() {
                Ok((to, result)) if to == me.id => {
                    send_event(
                        ws,
                        self.shared.traffic.as_ref(),
                        &me,
                        rpc::EventResult::NAME,
                        &result,
                        limit,
                    )
                    .await?;
                }
                Ok(_) | Err(broadcast::error::TryRecvError::Lagged(_)) => {}
                Err(_) => return Ok(()),
            }
        }
    }

    /// Handles one message; returns the reply, or `None` for a notification.
    async fn handle(&mut self, text: &str) -> Option<Response> {
        let request = match jsonrpc::parse_request(text) {
            Ok(request) => request,
            Err(response) => return Some(*response),
        };
        let id = request.id?;
        let reply = self.dispatch(&request.method, request.params).await;
        if reached_handler(&reply)
            && let Some(traffic) = &self.shared.traffic
        {
            traffic.request(&self.me, &request.method);
        }
        Some(match reply {
            Ok(result) => Response::ok(id, result),
            Err(error) => Response::err(id, error),
        })
    }

    /// The dispatch table. Methods whose engines are not built yet fail with the standard "method not found"
    /// code and a message that says so; no protocol error code fits "not in this build". Calls that wait on
    /// the microphone, a sink or the clipboard hold only this connection's loop.
    async fn dispatch(&mut self, method: &str, params: Option<Value>) -> Result<Value, RpcError> {
        let engine = self.shared.engine.clone();
        match method {
            rpc::Hello::NAME => Err(RpcError::standard(
                INVALID_REQUEST,
                "hello was already sent on this connection",
            )),
            rpc::EventsSubscribe::NAME => {
                call::<rpc::EventsSubscribe>(params, |p| self.subscribe(p))
            }
            rpc::DictationStatus::NAME => call::<rpc::DictationStatus>(params, |_| {
                if let Some(models) = &self.shared.models {
                    models.refresh_needs();
                }
                Ok(engine.status())
            }),
            rpc::DictationStart::NAME => {
                let params = decode::<rpc::DictationStart>(params)?;
                encode::<rpc::DictationStart>(engine.start(&self.me, params).await?)
            }
            rpc::DictationFinish::NAME => {
                call::<rpc::DictationFinish>(params, |p: DictationFinishParams| {
                    engine.finish(&p.id)
                })
            }
            rpc::DictationCancel::NAME => {
                call::<rpc::DictationCancel>(params, |p: DictationCancelParams| {
                    engine.cancel(&p.id)
                })
            }
            rpc::DevicesList::NAME => {
                decode::<rpc::DevicesList>(params)?;
                encode::<rpc::DevicesList>(engine.devices().await?)
            }
            rpc::DevicesMonitor::NAME => {
                let params: DevicesMonitorParams = decode::<rpc::DevicesMonitor>(params)?;
                encode::<rpc::DevicesMonitor>(engine.test_devices(self.me.id, params).await?)
            }
            rpc::DevicesUnmonitor::NAME => {
                decode::<rpc::DevicesUnmonitor>(params)?;
                encode::<rpc::DevicesUnmonitor>(engine.stop_device_test(Some(self.me.id)).await?)
            }
            rpc::ResultLast::NAME => call::<rpc::ResultLast>(params, |_| Ok(engine.last())),
            rpc::ResultCopy::NAME => {
                let params: ResultCopyParams = decode::<rpc::ResultCopy>(params)?;
                encode::<rpc::ResultCopy>(engine.copy(params).await?)
            }
            rpc::ResultDeliver::NAME => {
                let params: ResultDeliverParams = decode::<rpc::ResultDeliver>(params)?;
                encode::<rpc::ResultDeliver>(engine.deliver(params).await?)
            }
            rpc::ResultClear::NAME => call::<rpc::ResultClear>(params, |_| engine.clear()),
            rpc::ConfigGet::NAME => {
                call::<rpc::ConfigGet>(params, |_| Ok(self.shared.config.get()))
            }
            rpc::ConfigSet::NAME => {
                call::<rpc::ConfigSet>(params, |p: ConfigSetParams| self.config_set(p))
            }
            rpc::ModelsList::NAME => call::<rpc::ModelsList>(params, |_| Ok(self.models()?.list())),
            rpc::ModelsInstall::NAME => {
                call::<rpc::ModelsInstall>(params, |p: ModelsInstallParams| {
                    self.models()?
                        .install(&p.id)
                        .map_err(|e| self.model_error(e))?;
                    Ok(Empty {})
                })
            }
            rpc::ModelsRemove::NAME => {
                call::<rpc::ModelsRemove>(params, |p: ModelsRemoveParams| {
                    self.models()?
                        .remove(&p.id)
                        .map_err(|e| self.model_error(e))?;
                    Ok(Empty {})
                })
            }
            rpc::ModelsCancel::NAME => {
                call::<rpc::ModelsCancel>(params, |p: ModelsCancelParams| {
                    let cancelled = self
                        .models()?
                        .cancel(&p.id)
                        .map_err(|e| self.model_error(e))?;
                    Ok(ModelsCancelResult { cancelled })
                })
            }
            rpc::ServiceStop::NAME => call::<rpc::ServiceStop>(params, |p: ServiceStopParams| {
                self.shared.handle.request_stop(p.now);
                Ok(Empty {})
            }),
            name if rpc::METHODS.iter().any(|m| m.name == name) => Err(RpcError::standard(
                METHOD_NOT_FOUND,
                format!("{name} is not implemented in this Earful build yet"),
            )),
            _ => Err(RpcError::standard(METHOD_NOT_FOUND, "Method not found")),
        }
    }

    /// `busy` naming the active dictation's owner and target. The session engine drives this through the hub's
    /// state: a dictation is active while `State.sessions` lists it.
    fn busy(session: &Session, detail: &str) -> RpcError {
        let mut data = ErrorData::new(ErrorCode::Busy);
        data.owner = Some(session.owner.clone());
        data.target_label = Some(session.target_label.clone());
        data.detail = Some(detail.into());
        RpcError::protocol(data)
    }

    fn config_set(&self, params: ConfigSetParams) -> Result<Config, RpcError> {
        let changes_model = params.patch.model.is_some();
        // Checked and written under the hub's state lock, so no dictation starts in between.
        let set = self
            .shared
            .hub
            .while_idle(|| self.shared.config.set(params.patch))
            .map_err(|session| {
                Self::busy(
                    &session,
                    "settings cannot change while a dictation is active; try again once it ends",
                )
            })?;
        let config = set.map_err(|err| match err {
            ConfigError::Invalid(invalid) => {
                let mut data = ErrorData::new(ErrorCode::InvalidConfig);
                data.detail = Some(invalid.to_string());
                RpcError::protocol(data)
            }
            ConfigError::Io(err) => RpcError::standard(
                jsonrpc::INTERNAL_ERROR,
                format!("The config could not be written: {err}"),
            ),
        })?;
        if let Some(models) = &self.shared.models {
            models.refresh_needs();
            // A newly selected model is hashed in the background, so its first dictation does not wait.
            if changes_model {
                models.warm();
            }
        }
        Ok(config)
    }

    fn models(&self) -> Result<&Models, RpcError> {
        self.shared.models.as_ref().ok_or_else(|| {
            RpcError::standard(METHOD_NOT_FOUND, "This Earful runs without a models folder")
        })
    }

    fn model_error(&self, err: ModelError) -> RpcError {
        match err {
            ModelError::NotFound(id) => {
                let mut data = ErrorData::new(ErrorCode::ModelNotFound);
                data.detail = Some(format!(
                    "no model has the id `{id}`; see `earful models list`"
                ));
                RpcError::protocol(data)
            }
            ModelError::Busy(session) => Self::busy(
                &session,
                "the selected model cannot be removed while a dictation is active",
            ),
            ModelError::Downloading(id) => {
                let mut data = ErrorData::new(ErrorCode::Busy);
                data.detail = Some(format!(
                    "{id} is downloading; cancel it first with models.cancel"
                ));
                RpcError::protocol(data)
            }
            ModelError::Io(err) => RpcError::standard(
                jsonrpc::INTERNAL_ERROR,
                format!("The models folder cannot be used: {err}"),
            ),
        }
    }

    /// Whether the connection subscribed to any events.
    fn subscribed(&self) -> bool {
        self.state.is_some()
            || self.level.is_some()
            || self.models.is_some()
            || self.results.is_some()
            || self.devices.is_some()
    }

    fn subscribe(&mut self, params: EventsSubscribeParams) -> Result<Empty, RpcError> {
        let hub = &self.shared.hub;
        for topic in params.topics {
            match topic {
                Topic::State => {
                    if self.state.is_none() {
                        let mut rx = hub.watch_state();
                        rx.mark_unchanged();
                        self.state = Some(rx);
                    }
                }
                Topic::Level => {
                    self.level.get_or_insert_with(|| hub.subscribe_level());
                }
                Topic::Models => {
                    self.models.get_or_insert_with(|| hub.subscribe_models());
                }
                Topic::Result => {
                    self.results.get_or_insert_with(|| hub.subscribe_results());
                }
                Topic::Devices => {
                    self.devices.get_or_insert_with(|| hub.subscribe_devices());
                }
            }
        }
        Ok(Empty {})
    }
}

/// Decodes the params of `M` (absent params count as `{}`), runs `f` and encodes its result.
fn call<M: Method>(
    params: Option<Value>,
    f: impl FnOnce(M::Params) -> Result<M::Result, RpcError>,
) -> Result<Value, RpcError> {
    encode::<M>(f(decode::<M>(params)?)?)
}

/// Decodes the params of `M`; absent params count as `{}`.
fn decode<M: Method>(params: Option<Value>) -> Result<M::Params, RpcError> {
    let params = params.unwrap_or_else(|| Value::Object(Default::default()));
    serde_json::from_value(params)
        .map_err(|err| RpcError::standard(INVALID_PARAMS, format!("Invalid params: {err}")))
}

/// Encodes the result of `M`.
fn encode<M: Method>(result: M::Result) -> Result<Value, RpcError> {
    serde_json::to_value(result)
        .map_err(|_| RpcError::standard(jsonrpc::INTERNAL_ERROR, "Internal error"))
}

#[cfg(test)]
mod tests {
    use super::*;

    type Hook = Box<dyn FnMut(ConnectionId) + Send>;

    /// What runs on a connection between taking the state and sending the published results, when it sends a
    /// state event: where a session on another thread can publish its result and end.
    static BETWEEN: std::sync::Mutex<Option<Hook>> = std::sync::Mutex::new(None);

    pub(super) fn between_the_two_steps(me: ConnectionId) {
        if let Some(hook) = BETWEEN.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            hook(me);
        }
    }

    /// Held by each test that sets [`BETWEEN`], which every connection of every test calls.
    static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    /// When each event went out, as [`Traffic`] hears of it.
    #[derive(Debug, Default)]
    struct SentAt(std::sync::Mutex<Vec<(String, std::time::Instant)>>);

    impl Traffic for SentAt {
        fn request(&self, _: &ClientConnection, _: &str) {}
        fn event(&self, _: &ClientConnection, event: &str) {
            let mut sent = self.0.lock().unwrap();
            sent.push((event.to_owned(), std::time::Instant::now()));
        }
    }

    /// A transcriber that says what it runs on, as the worker's does once its GPU worker passed the probe.
    struct OnBackend(std::sync::Mutex<Option<Backend>>);

    impl crate::transcribe::Transcriber for OnBackend {
        fn preload(&self, _: &crate::transcribe::CheckedFile) {}
        fn transcribe(
            &self,
            _: crate::transcribe::Request,
        ) -> Result<crate::transcribe::Transcript, crate::transcribe::TranscribeError> {
            Ok(crate::transcribe::Transcript::NoSpeech)
        }
        fn backend(&self) -> Option<Backend> {
            *self.0.lock().unwrap()
        }
    }

    /// `hello`'s `backend` is the transcriber's when it knows it (isolate-speech-engine task 4.3), so a later
    /// connection hears of a change; else the build's.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn hello_reports_the_backend_the_transcriber_runs_on() {
        let transcriber = Arc::new(OnBackend(std::sync::Mutex::new(None)));
        let mut options = Options::new(config::defaults());
        options.backend = Backend::Cpu;
        options.engine.transcriber = transcriber.clone();
        let server = Server::bind(options).await.unwrap();
        assert_eq!(server.backend(), Backend::Cpu);
        let said = |server: &Server| {
            let token = server.shared.token.clone();
            let text = serde_json::json!({"jsonrpc": "2.0", "id": 1, "method": "hello", "params": {
                "token": token, "protocol": "1.0", "client": {"name": "test", "version": "0"}}})
            .to_string();
            let (_, result, _) = hello(&text, &server.shared).ok().unwrap();
            result["backend"].clone()
        };
        assert_eq!(said(&server), "cpu");
        *transcriber.0.lock().unwrap() = Some(Backend::Vulkan);
        assert_eq!(server.backend(), Backend::Vulkan);
        assert_eq!(said(&server), "vulkan");
        *transcriber.0.lock().unwrap() = Some(Backend::Cpu);
        assert_eq!(said(&server), "cpu");
    }

    /// A transcriber that keeps the GPU fallback hook the server gives it, for the test to call.
    #[derive(Default)]
    struct KeepsHook(std::sync::Mutex<Option<crate::transcribe::FallbackHook>>);

    impl crate::transcribe::Transcriber for KeepsHook {
        fn preload(&self, _: &crate::transcribe::CheckedFile) {}
        fn transcribe(
            &self,
            _: crate::transcribe::Request,
        ) -> Result<crate::transcribe::Transcript, crate::transcribe::TranscribeError> {
            Ok(crate::transcribe::Transcript::NoSpeech)
        }
        fn on_gpu_fallback(&self, hook: crate::transcribe::FallbackHook) {
            *self.0.lock().unwrap() = Some(hook);
        }
    }

    /// The GPU fallback saves `backend = "cpu"` as a Save of "Run on" would: in the file and in the service's config,
    /// which `config.get` then returns (isolate-speech-engine design 9).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_gpu_fallback_saves_backend_cpu() {
        let dir = crate::scratch::Scratch::new("server-gpu-fallback");
        let file = dir.join("config.toml");
        let transcriber = Arc::new(KeepsHook::default());
        let mut options = Options::new(config::defaults());
        options.config_file = Some(file.clone());
        options.engine.transcriber = transcriber.clone();
        let server = Server::bind(options).await.unwrap();
        let hook = transcriber
            .0
            .lock()
            .unwrap()
            .clone()
            .expect("the server gave a hook");
        let changed = server.shared.config.watch();
        hook();
        assert!(changed.has_changed().unwrap());
        assert_eq!(server.shared.config.get(), config::load(&file).unwrap());
        let saved = std::fs::read_to_string(&file).unwrap();
        assert!(saved.contains("backend = \"cpu\""), "{saved}");
    }

    /// A state event that goes out late (a busy machine, here 100 ms between taking the state and sending it)
    /// does not bring the next one closer than [`STATE_INTERVAL`]: the gap counts from when an event went out.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_late_state_event_does_not_shorten_the_gap_to_the_next() {
        let _serial = SERIAL.lock().await;
        let sent = Arc::new(SentAt::default());
        let mut options = Options::new(config::defaults());
        options.traffic = Some(sent.clone());
        let server = Server::bind(options).await.unwrap();
        let info = server.connection_info();
        let hub = server.hub();
        tokio::spawn(server.run(std::future::pending(), || {}));
        let mut client = crate::client::Client::connect(&info).await.unwrap();
        client
            .call::<rpc::EventsSubscribe>(&EventsSubscribeParams {
                topics: vec![earful_proto::types::Topic::State],
            })
            .await
            .unwrap();
        let me = hub.connections()[0].id;
        let mut delayed = false;
        *BETWEEN.lock().unwrap() = Some(Box::new(move |connection| {
            if connection == me && !delayed {
                delayed = true;
                std::thread::sleep(Duration::from_millis(100));
            }
        }));
        hub.update_state(|s| s.needs = vec![earful_proto::types::Need::Model]);
        let first = client.next_event(Duration::from_secs(2)).await;
        assert!(first.is_some_and(|(method, _)| method == rpc::EventState::NAME));
        // Due as soon as the gap allows.
        hub.update_state(|s| s.needs = vec![]);
        let second = client.next_event(Duration::from_secs(2)).await;
        *BETWEEN.lock().unwrap() = None;
        assert!(second.is_some_and(|(_, params)| params.get("needs").is_none()));
        // The service records a send once the write is done, which the client need not wait for.
        let recorded = async {
            while sent.0.lock().unwrap().len() < 2 {
                // timing: a poll interval, not a limit
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        };
        assert!(
            tokio::time::timeout(crate::hang::HANG, recorded)
                .await
                .is_ok(),
            "the send was never recorded"
        );
        let at: Vec<_> = sent.0.lock().unwrap().iter().map(|(_, at)| *at).collect();
        assert_eq!(at.len(), 2);
        assert!(
            at[1] - at[0] >= STATE_INTERVAL,
            "state events sent {:?} apart",
            at[1] - at[0]
        );
    }

    /// A session on another thread publishes its result and ends exactly between the connection's two steps for a
    /// state event. The owner still gets the result before the state that ends the session.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_that_ends_between_the_two_steps_still_has_its_result_first() {
        use earful_proto::types::{Outcome, OutcomeCode, Sink};
        let _serial = SERIAL.lock().await;
        let server = Server::bind(Options::new(config::defaults()))
            .await
            .unwrap();
        let info = server.connection_info();
        let hub = server.hub();
        tokio::spawn(server.run(std::future::pending(), || {}));
        let mut client = crate::client::Client::connect(&info).await.unwrap();
        client
            .call::<rpc::EventsSubscribe>(&EventsSubscribeParams {
                topics: vec![
                    earful_proto::types::Topic::State,
                    earful_proto::types::Topic::Result,
                ],
            })
            .await
            .unwrap();
        let me = hub.connections()[0].id;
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
        let session = hub.clone();
        let mut fired = false;
        *BETWEEN.lock().unwrap() = Some(Box::new(move |connection| {
            if connection == me && !fired {
                fired = true;
                let (session, result, outcome) = (session.clone(), result.clone(), outcome.clone());
                // On another thread, finished before the connection goes on.
                std::thread::spawn(move || {
                    session.publish_result(me, result);
                    session.update_state(|s| s.last_outcome = Some(outcome));
                })
                .join()
                .unwrap();
            }
        }));
        // Any change makes the connection send a state event, and so take the two steps.
        hub.update_state(|s| s.needs = vec![earful_proto::types::Need::Model]);
        let mut order = Vec::new();
        while let Some((method, params)) = client.next_event(Duration::from_secs(2)).await {
            order.push(method.clone());
            if method == rpc::EventState::NAME && params["last_outcome"]["id"] == "s1" {
                break;
            }
        }
        *BETWEEN.lock().unwrap() = None;
        let result_at = order.iter().position(|m| m == rpc::EventResult::NAME);
        let end_at = order.len() - 1;
        assert!(result_at.is_some_and(|at| at < end_at), "{order:?}");
    }

    fn code_of(result: Result<(), RpcError>) -> Option<ErrorCode> {
        result.err().and_then(|e| e.error_data()).map(|d| d.code)
    }

    #[test]
    fn every_end_of_a_connection_but_the_stop_says_who_closed_it_and_why() {
        assert_eq!(Ended::Stopping.reason(), None);
        // herdr-app's WebSocket drops a mod that falls behind with a close frame without a code (#47).
        assert_eq!(
            Ended::ClientClosed(None).reason().unwrap(),
            "the client closed it (no code)"
        );
        assert_eq!(
            Ended::ClientClosed(Some(CloseCode::Normal))
                .reason()
                .unwrap(),
            "the client closed it (code 1000)"
        );
        assert!(
            Ended::ClientGone("end of stream".into())
                .reason()
                .unwrap()
                .contains("without closing it (end of stream)")
        );
        assert!(
            Ended::Unsent(Unsent::TimedOut)
                .reason()
                .unwrap()
                .contains("reads too slowly")
        );
        assert!(
            Ended::Unsent(Unsent::Failed("broken pipe".into()))
                .reason()
                .unwrap()
                .contains("broken pipe")
        );
        assert!(
            Ended::Refused("a binary frame")
                .reason()
                .unwrap()
                .contains("the service closed it")
        );
    }

    #[test]
    fn websocket_limits_are_explicit_and_bounded() {
        let config = ws_config();
        assert_eq!(config.max_message_size, Some(MAX_MESSAGE_BYTES));
        assert_eq!(config.max_frame_size, Some(MAX_MESSAGE_BYTES));
        assert_eq!(config.write_buffer_size, WRITE_BUFFER_BYTES);
        assert_eq!(config.max_write_buffer_size, MAX_WRITE_BUFFER_BYTES);
    }

    #[test]
    fn negotiation() {
        assert!(negotiate("1.0.0", "1.0").is_ok());
        assert!(negotiate("1.3.0", "1.2.9").is_ok());
        assert_eq!(
            code_of(negotiate("1.0.0", "1.1")),
            Some(ErrorCode::ProtocolTooOld)
        );
        assert_eq!(
            code_of(negotiate("1.0.0", "2.0.0")),
            Some(ErrorCode::ProtocolTooOld)
        );
        let err = negotiate("2.0.0", "1.3").unwrap_err();
        let data = err.error_data().unwrap();
        assert_eq!(data.code, ErrorCode::ProtocolTooNew);
        assert_eq!(data.service_protocol.as_deref(), Some("2.0.0"));
        assert_eq!(data.client_protocol.as_deref(), Some("1.3"));
        assert_eq!(negotiate("1.0.0", "one").unwrap_err().code, INVALID_PARAMS);
        assert_eq!(
            negotiate("1.0.0", "1.0.0.0").unwrap_err().code,
            INVALID_PARAMS
        );
    }

    #[test]
    fn hello_is_read_into_its_types_or_refused() {
        let hello = |members: &str| {
            format!(
                r#"{{"jsonrpc":"2.0",{members}"method":"hello","params":{{"token":"t","client":{{"name":"n","version":"1"}},"protocol":"1.0"}}}}"#
            )
        };
        let (id, params) = parse_hello(&hello(r#""id":7,"#)).unwrap();
        assert_eq!((id, params.token.as_str()), (Value::from(7), "t"));
        // JSON-RPC allows a null id; a missing one makes a notification, which hello is not.
        assert_eq!(parse_hello(&hello(r#""id":null,"#)).unwrap().0, Value::Null);
        assert!(parse_hello(&hello("")).is_none());
        assert!(parse_hello(&hello(r#""id":{},"#)).is_none());
        assert!(parse_hello(&hello(r#""id":1,"extra":[[[]]],"#)).is_none());
        assert!(parse_hello(&hello(r#""id":1,"#).replace("hello", "dictation.status")).is_none());
        assert!(parse_hello(&hello(r#""id":1,"#).replace("2.0", "1.0")).is_none());
        let long_token = hello(r#""id":1,"#).replace(r#""t""#, &format!(r#""{}""#, "a".repeat(65)));
        assert!(parse_hello(&long_token).is_none());
        let padded = format!("{}{}", hello(r#""id":1,"#), " ".repeat(MAX_HELLO_BYTES));
        assert!(parse_hello(&padded).is_none());
    }

    #[test]
    fn a_full_pending_queue_closes_its_oldest() {
        let pending = Pending::default();
        let mut slots: Vec<_> = (0..MAX_PENDING).map(|_| pending.admit()).collect();
        assert_eq!(pending.len(), MAX_PENDING);
        assert!(slots.iter_mut().all(|(_, rx)| rx.try_recv().is_err()));
        let _newest = pending.admit();
        assert_eq!(pending.len(), MAX_PENDING);
        assert!(slots[0].1.try_recv().is_ok(), "the oldest was not closed");
        assert!(slots[1].1.try_recv().is_err());
        // One that leaves frees its place without closing anyone.
        pending.leave(slots[1].0);
        let _another = pending.admit();
        assert!(slots[2].1.try_recv().is_err());
    }

    #[test]
    fn tokens() {
        let token = new_token().unwrap();
        assert_eq!(token.len(), 64);
        assert_ne!(token, new_token().unwrap());
        assert!(token_matches(&token, &token.clone()));
        assert!(!token_matches(&token, &token[..63]));
        assert!(!token_matches(&token, ""));
    }

    fn request(host: Option<&str>, origins: &[&str]) -> Request {
        let mut builder = Request::builder().uri("/");
        if let Some(host) = host {
            builder = builder.header(header::HOST, host);
        }
        for origin in origins {
            builder = builder.header(header::ORIGIN, *origin);
        }
        builder.body(()).unwrap()
    }

    #[test]
    fn headers() {
        let allowed = vec!["https://app.example".to_string()];
        assert!(check_headers(&request(Some("127.0.0.1:4000"), &[]), 4000, &[]).is_ok());
        assert!(check_headers(&request(Some("127.0.0.1:4001"), &[]), 4000, &[]).is_err());
        assert!(check_headers(&request(Some("evil.example:4000"), &[]), 4000, &[]).is_err());
        assert!(check_headers(&request(Some("localhost:4000"), &[]), 4000, &[]).is_err());
        assert!(check_headers(&request(None, &[]), 4000, &[]).is_err());
        assert!(
            check_headers(
                &request(Some("127.0.0.1:4000"), &["https://example.com"]),
                4000,
                &[]
            )
            .is_err()
        );
        assert!(check_headers(&request(Some("127.0.0.1:4000"), &["null"]), 4000, &[]).is_err());
        assert!(
            check_headers(
                &request(Some("127.0.0.1:4000"), &["https://APP.example"]),
                4000,
                &allowed
            )
            .is_ok()
        );
        let mut dup = request(Some("127.0.0.1:4000"), &[]);
        dup.headers_mut()
            .append(header::HOST, "evil.example".parse().unwrap());
        assert!(check_headers(&dup, 4000, &[]).is_err());
        let two = request(
            Some("127.0.0.1:4000"),
            &["https://app.example", "https://x.example"],
        );
        assert!(check_headers(&two, 4000, &allowed).is_err());
    }

    /// Remembers what a [`Traffic`] saw, as `client request|event name`.
    #[derive(Debug, Default)]
    struct Recorded(std::sync::Mutex<Vec<String>>);

    impl Traffic for Recorded {
        fn request(&self, connection: &ClientConnection, method: &str) {
            self.0
                .lock()
                .unwrap()
                .push(format!("{} request {method}", connection.client));
        }
        fn event(&self, connection: &ClientConnection, event: &str) {
            self.0
                .lock()
                .unwrap()
                .push(format!("{} event {event}", connection.client));
        }
    }

    #[test]
    fn only_replies_from_a_handler_count_as_reaching_it() {
        assert!(reached_handler(&Ok(Value::Null)));
        let busy = RpcError::protocol(ErrorData::new(ErrorCode::Busy));
        assert!(reached_handler(&Err(busy)));
        for code in [METHOD_NOT_FOUND, INVALID_PARAMS, INVALID_REQUEST] {
            assert!(
                !reached_handler(&Err(RpcError::standard(code, "no"))),
                "{code}"
            );
        }
    }

    /// The traffic of a connection, named by its client: `hello`, calls that reached a handler, and events sent.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn traffic_sees_hello_handled_calls_and_events_per_client() {
        let recorded = Arc::new(Recorded::default());
        let options = Options {
            traffic: Some(recorded.clone()),
            ..Options::new(config::defaults())
        };
        let server = Server::bind(options).await.unwrap();
        let info = server.connection_info();
        let hub = server.hub();
        tokio::spawn(server.run(std::future::pending(), || {}));
        let mut client = crate::client::Client::connect(&info).await.unwrap();
        client
            .call::<rpc::EventsSubscribe>(&EventsSubscribeParams {
                topics: vec![Topic::Models],
            })
            .await
            .unwrap();
        client
            .call::<rpc::DictationStatus>(&Empty {})
            .await
            .unwrap();
        // No such session: the handler answers with an error, which still counts.
        let _ = client
            .call::<rpc::DictationFinish>(&DictationFinishParams { id: "none".into() })
            .await;
        // Without a models folder `models.*` is "not found", which does not.
        let _ = client
            .call::<rpc::ModelsInstall>(&ModelsInstallParams { id: "base".into() })
            .await;
        hub.publish_models(earful_proto::types::ModelProgress {
            id: "base".into(),
            state: earful_proto::types::ModelProgressState::Downloading,
            received_bytes: 0,
            total_bytes: 1,
            detail: None,
        });
        assert!(client.next_event(Duration::from_secs(5)).await.is_some());
        // The event is told after its send returns, which may be after the client read it.
        let told = async {
            while recorded.0.lock().unwrap().len() < 5 {
                // timing: a poll interval, not a limit
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        let _ = tokio::time::timeout(crate::hang::HANG, told).await;
        let seen = recorded.0.lock().unwrap().clone();
        assert_eq!(
            seen,
            [
                "cli request hello",
                "cli request events.subscribe",
                "cli request dictation.status",
                "cli request dictation.finish",
                "cli event event.models",
            ]
        );
    }
}
