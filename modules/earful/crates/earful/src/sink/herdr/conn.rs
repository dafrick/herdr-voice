//! A framed connection to herdr-core: `hc connect` over stdin and stdout, `hello {framed: true}`, then JSON-RPC
//! on channel 0 and attach streams on their own channels.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::io::{self, BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::wire::{self, Incoming, Outgoing};

/// How long `hc connect` may take to answer `hello`.
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
/// How long `hc connect` may take to exit after its stdin closed, before it is killed.
const EXIT_TIMEOUT: Duration = Duration::from_secs(1);

/// Why receiving a frame failed.
#[derive(Debug)]
pub enum RecvError {
    /// Nothing arrived before the deadline.
    Timeout,
    /// The connection ended or broke.
    Closed,
}

/// A framed connection's frames, in and out. [`HcTransport`] is the real one; tests use a fake terminal.
pub trait Transport: Send {
    /// Send one frame.
    fn send(&mut self, frame: &Outgoing) -> io::Result<()>;
    /// The next frame, waiting until `deadline`.
    fn recv(&mut self, deadline: Instant) -> Result<Incoming, RecvError>;
}

/// Opens framed connections.
pub trait Connector: Send + Sync {
    /// A framed connection, after `hello`.
    fn connect(&self) -> Result<Box<dyn Transport>, ConnectError>;
}

/// Why a connection could not be opened.
#[derive(Debug)]
pub enum ConnectError {
    /// `hc` could not be started (not installed).
    NoHc(io::Error),
    /// `hc` started but no core answered `hello` in framed mode.
    NoCore(String),
}

/// Starts `hc connect`. By default it inherits Earful's environment, so it reaches the core of the herdr session
/// that started Earful (`HC_SESSION`, `HC_SOCKET`). Tests point it at an isolated core instead. The child always
/// gets `HERDR_TELEMETRY=0` and `DO_NOT_TRACK=1` (ADR 0013).
#[derive(Debug, Clone)]
pub struct HcConnector {
    /// The `hc` program; `hc` from PATH by default.
    pub program: PathBuf,
    /// Start the child with only [`HcConnector::env`], not Earful's environment.
    pub clear_env: bool,
    /// Variables set for the child.
    pub env: Vec<(OsString, OsString)>,
}

impl Default for HcConnector {
    fn default() -> Self {
        HcConnector {
            program: "hc".into(),
            clear_env: false,
            env: Vec::new(),
        }
    }
}

impl Connector for HcConnector {
    fn connect(&self) -> Result<Box<dyn Transport>, ConnectError> {
        let mut command = Command::new(&self.program);
        if self.clear_env {
            command.env_clear();
        }
        let mut child = command
            .arg("connect")
            .env("HERDR_TELEMETRY", "0")
            .env("DO_NOT_TRACK", "1")
            .envs(self.env.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(ConnectError::NoHc)?;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(ConnectError::NoCore("no pipes to hc".into()));
        };
        let (tx, rx) = mpsc::channel();
        // The reader owns stdout: the hello line, then frames until the end. It ends when hc exits.
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            let hello = reader.read_line(&mut line).map(|_| line);
            if tx.send(Reader::Hello(hello)).is_err() {
                return;
            }
            loop {
                let frame = wire::read_frame(&mut reader);
                let stop = !matches!(frame, Ok(Some(_)));
                if tx.send(Reader::Frame(frame)).is_err() || stop {
                    return;
                }
            }
        });
        let mut transport = HcTransport {
            child,
            stdin: Some(stdin),
            frames: rx,
        };
        transport.hello().map_err(ConnectError::NoCore)?;
        Ok(Box::new(transport))
    }
}

enum Reader {
    Hello(io::Result<String>),
    Frame(io::Result<Option<Incoming>>),
}

/// `hc connect` as a [`Transport`].
pub struct HcTransport {
    child: Child,
    stdin: Option<ChildStdin>,
    frames: mpsc::Receiver<Reader>,
}

impl HcTransport {
    fn hello(&mut self) -> Result<(), String> {
        let hello =
            json!({"jsonrpc": "2.0", "id": 0, "method": "hello", "params": {"framed": true}});
        let stdin = self.stdin.as_mut().ok_or("no stdin")?;
        writeln!(stdin, "{hello}")
            .and_then(|()| stdin.flush())
            .map_err(|e| format!("hello: {e}"))?;
        let line = match self.frames.recv_timeout(HELLO_TIMEOUT) {
            Ok(Reader::Hello(Ok(line))) if !line.is_empty() => line,
            Ok(Reader::Hello(Ok(_))) => return Err("hc connect ended before hello".into()),
            Ok(Reader::Hello(Err(e))) => return Err(format!("hello: {e}")),
            Ok(Reader::Frame(_)) => return Err("frame before hello".into()),
            Err(_) => return Err("no answer to hello".into()),
        };
        let reply: Value = serde_json::from_str(&line).map_err(|e| format!("hello: {e}"))?;
        if reply["result"]["framed"] != json!(true) {
            return Err(format!("hello refused framed mode: {}", reply["error"]));
        }
        Ok(())
    }
}

impl Transport for HcTransport {
    fn send(&mut self, frame: &Outgoing) -> io::Result<()> {
        let bytes = frame.encode()?;
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| io::Error::from(io::ErrorKind::BrokenPipe))?;
        stdin.write_all(&bytes)?;
        stdin.flush()
    }

    fn recv(&mut self, deadline: Instant) -> Result<Incoming, RecvError> {
        let wait = deadline.saturating_duration_since(Instant::now());
        match self.frames.recv_timeout(wait) {
            Ok(Reader::Frame(Ok(Some(frame)))) => Ok(frame),
            Ok(_) => Err(RecvError::Closed),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(RecvError::Timeout),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(RecvError::Closed),
        }
    }
}

impl Drop for HcTransport {
    /// Closes stdin, which ends `hc connect`; kills it if it lingers.
    fn drop(&mut self) {
        drop(self.stdin.take());
        let deadline = Instant::now() + EXIT_TIMEOUT;
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A JSON-RPC error from herdr-core: its stable `data.kind` and message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RpcError {
    /// `data.kind`, such as `not_found`; empty when the error had none.
    pub kind: String,
    /// The message.
    pub message: String,
}

/// Why a call failed.
#[derive(Debug)]
pub enum CallError {
    /// herdr-core answered with an error.
    Rpc(RpcError),
    /// No answer in time.
    Timeout,
    /// The connection broke.
    Closed,
}

/// JSON-RPC over channel 0 of a framed [`Transport`]; stream frames that arrive meanwhile are kept for
/// [`Conn::next_stream_frame`].
pub struct Conn {
    transport: Box<dyn Transport>,
    next_id: u64,
    stash: VecDeque<Incoming>,
}

impl Conn {
    /// Calls over this transport.
    pub fn new(transport: Box<dyn Transport>) -> Conn {
        Conn {
            transport,
            next_id: 1,
            stash: VecDeque::new(),
        }
    }

    /// Send a frame.
    pub fn send(&mut self, frame: &Outgoing) -> io::Result<()> {
        self.transport.send(frame)
    }

    /// Call `method` and wait up to `timeout` for its result.
    pub fn call(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, CallError> {
        let id = self.next_id;
        self.next_id += 1;
        let request = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        let payload = request.to_string().into_bytes();
        self.transport
            .send(&Outgoing::Data {
                channel: 0,
                payload,
            })
            .map_err(|_| CallError::Closed)?;
        let deadline = Instant::now() + timeout;
        loop {
            let frame = self.transport.recv(deadline).map_err(|e| match e {
                RecvError::Timeout => CallError::Timeout,
                RecvError::Closed => CallError::Closed,
            })?;
            if frame.channel != 0 {
                self.stash.push_back(frame);
                continue;
            }
            if frame.kind != wire::DATA {
                continue;
            }
            let Ok(mut reply) = serde_json::from_slice::<Value>(&frame.payload) else {
                continue;
            };
            if reply["id"] != json!(id) {
                continue;
            }
            if let Some(error) = reply.get("error") {
                let kind = error["data"]["kind"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                let message = error["message"].as_str().unwrap_or_default().to_owned();
                return Err(CallError::Rpc(RpcError { kind, message }));
            }
            return Ok(reply["result"].take());
        }
    }

    /// The next frame on a stream channel (kept from earlier calls first), waiting until `deadline`. Frames on
    /// channel 0 (notifications, late replies) are skipped.
    pub fn next_stream_frame(&mut self, deadline: Instant) -> Result<Incoming, RecvError> {
        if let Some(frame) = self.stash.pop_front() {
            return Ok(frame);
        }
        loop {
            let frame = self.transport.recv(deadline)?;
            if frame.channel != 0 {
                return Ok(frame);
            }
        }
    }
}
