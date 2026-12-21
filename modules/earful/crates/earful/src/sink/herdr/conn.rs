//! A framed connection to herdr-core: `hc connect` over stdin and stdout, `hello {framed: true}`, then JSON-RPC
//! on channel 0 and attach streams on their own channels.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::io::{self, BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::wire::{self, Incoming, Outgoing};

/// How long `hc connect` may take to answer `hello`.
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
/// How long `hc connect` may take to exit after its stdin closed, before it is killed.
const EXIT_TIMEOUT: Duration = Duration::from_secs(1);
/// How long one write to `hc connect` may block (it stopped reading) before the connection counts as broken.
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
/// The most stream frames, and bytes, kept while a call waits for its reply; later ones are dropped. Only
/// output that arrives after the paste is written can pile up, and the sink does not read it.
const STASH_FRAMES: usize = 256;
const STASH_BYTES: usize = 1024 * 1024;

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

/// Starts `hc connect`, but only when a core is already running: every `hc` command starts a core when none
/// runs, and a core started by Earful would be one the person never asked for, and could resume or replace the
/// target's program under the same id (ADR 0012). By default it inherits Earful's environment, so it reaches the
/// core of the herdr session that started Earful (`HC_SESSION`, `HC_SOCKET`). Tests point it at an isolated core
/// instead. The child always gets `HERDR_TELEMETRY=0` and `DO_NOT_TRACK=1` (ADR 0013).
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

impl HcConnector {
    /// A variable as the child will see it.
    fn var(&self, name: &str) -> Option<OsString> {
        let set = self
            .env
            .iter()
            .rev()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.clone());
        if set.is_some() || self.clear_env {
            set
        } else {
            std::env::var_os(name)
        }
    }

    /// The socket of the core `hc` would reach, by herdr-core's rules (herdr-core `paths.rs`, Unix).
    pub fn core_socket(&self) -> PathBuf {
        core_socket(|name| self.var(name).filter(|v| !v.is_empty()))
    }
}

/// herdr-core's client socket (Unix): `HC_SOCKET`; else `socket` in `$XDG_CONFIG_HOME/herdr-core/config.toml`;
/// else `<session>.sock` in `$XDG_RUNTIME_DIR/herdr-core/`, in `/run/user/<uid>/herdr-core/` when that folder
/// exists, or in the session's state folder (`$XDG_STATE_HOME/herdr-core/<session>/`). The session is
/// `HC_SESSION`, trimmed, or `default`.
pub fn core_socket(var: impl Fn(&str) -> Option<OsString>) -> PathBuf {
    if let Some(socket) = var("HC_SOCKET") {
        return socket.into();
    }
    let home = || var("HOME").map_or_else(|| PathBuf::from("/"), PathBuf::from);
    let config = var("XDG_CONFIG_HOME").map_or_else(|| home().join(".config"), PathBuf::from);
    let configured = std::fs::read_to_string(config.join("herdr-core/config.toml"))
        .ok()
        .and_then(|text| text.parse::<toml::Table>().ok())
        .and_then(|table| table.get("socket")?.as_str().map(PathBuf::from));
    if let Some(socket) = configured {
        return socket;
    }
    let session = var("HC_SESSION")
        .map(|s| s.to_string_lossy().trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "default".into());
    let run = var("XDG_RUNTIME_DIR").map(PathBuf::from).or_else(|| {
        let dir = PathBuf::from(format!("/run/user/{}", rustix::process::getuid().as_raw()));
        dir.is_dir().then_some(dir)
    });
    let dir = match run {
        Some(run) => run.join("herdr-core"),
        None => var("XDG_STATE_HOME")
            .map_or_else(|| home().join(".local/state"), PathBuf::from)
            .join("herdr-core")
            .join(&session),
    };
    dir.join(format!("{session}.sock"))
}

/// Whether a core listens on `socket`. Connecting and closing at once is all a check costs; a socket file left
/// by a crash does not count.
pub fn core_running(socket: &std::path::Path) -> bool {
    std::os::unix::net::UnixStream::connect(socket).is_ok()
}

impl Connector for HcConnector {
    fn connect(&self) -> Result<Box<dyn Transport>, ConnectError> {
        let socket = self.core_socket();
        if !core_running(&socket) {
            return Err(ConnectError::NoCore(format!(
                "no herdr-core at {}",
                socket.display()
            )));
        }
        let mut command = Command::new(&self.program);
        if self.clear_env {
            command.env_clear();
        }
        command
            .arg("connect")
            .env("HERDR_TELEMETRY", "0")
            .env("DO_NOT_TRACK", "1")
            .envs(self.env.iter().map(|(k, v)| (k, v)));
        Ok(Box::new(HcTransport::start(command, WRITE_TIMEOUT)?))
    }
}

enum Reader {
    Hello(io::Result<String>),
    Frame(io::Result<Option<Incoming>>),
}

/// `hc connect` as a [`Transport`].
pub struct HcTransport {
    child: Child,
    /// To the writer thread; `None` once the connection broke.
    writes: Option<mpsc::Sender<Vec<u8>>>,
    acks: mpsc::Receiver<io::Result<()>>,
    frames: mpsc::Receiver<Reader>,
    write_timeout: Duration,
}

impl HcTransport {
    /// Start `command` (an `hc connect`) and say `hello {framed: true}`. Writes that block longer than
    /// `write_timeout` fail.
    pub fn start(
        mut command: Command,
        write_timeout: Duration,
    ) -> Result<HcTransport, ConnectError> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(ConnectError::NoHc)?;
        let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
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
        // The writer owns stdin, so a write that blocks (hc stopped reading) cannot block us past the timeout.
        let (writes, queue) = mpsc::channel::<Vec<u8>>();
        let (acks_tx, acks) = mpsc::channel();
        std::thread::spawn(move || {
            for bytes in queue {
                let result = stdin.write_all(&bytes).and_then(|()| stdin.flush());
                let failed = result.is_err();
                if acks_tx.send(result).is_err() || failed {
                    return;
                }
            }
        });
        let mut transport = HcTransport {
            child,
            writes: Some(writes),
            acks,
            frames: rx,
            write_timeout,
        };
        transport.hello().map_err(ConnectError::NoCore)?;
        Ok(transport)
    }

    fn hello(&mut self) -> Result<(), String> {
        let hello =
            json!({"jsonrpc": "2.0", "id": 0, "method": "hello", "params": {"framed": true}});
        self.write(format!("{hello}\n").into_bytes())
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

    /// Write `bytes` to hc, waiting at most the write timeout; after a timeout or error hc is killed and every
    /// later write fails.
    fn write(&mut self, bytes: Vec<u8>) -> io::Result<()> {
        let writes = self
            .writes
            .as_ref()
            .ok_or_else(|| io::Error::from(io::ErrorKind::BrokenPipe))?;
        let result = match writes.send(bytes) {
            Err(_) => Err(io::Error::from(io::ErrorKind::BrokenPipe)),
            Ok(()) => match self.acks.recv_timeout(self.write_timeout) {
                Ok(result) => result,
                Err(_) => Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "hc stopped reading",
                )),
            },
        };
        if result.is_err() {
            self.writes = None;
            let _ = self.child.kill();
        }
        result
    }
}

impl Transport for HcTransport {
    fn send(&mut self, frame: &Outgoing) -> io::Result<()> {
        let bytes = frame.encode()?;
        self.write(bytes)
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
    /// Ends the writer, which closes stdin and so ends `hc connect`; kills it if it lingers.
    fn drop(&mut self) {
        drop(self.writes.take());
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
    stash_bytes: usize,
    dropped: bool,
}

impl Conn {
    /// Calls over this transport.
    pub fn new(transport: Box<dyn Transport>) -> Conn {
        Conn {
            transport,
            next_id: 1,
            stash: VecDeque::new(),
            stash_bytes: 0,
            dropped: false,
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
                self.keep(frame);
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

    /// Keep a stream frame for later, within the stash limits.
    fn keep(&mut self, frame: Incoming) {
        if self.stash.len() < STASH_FRAMES && self.stash_bytes + frame.payload.len() <= STASH_BYTES
        {
            self.stash_bytes += frame.payload.len();
            self.stash.push_back(frame);
        } else {
            self.dropped = true;
        }
    }

    /// Whether stream frames were dropped because the stash was full.
    pub fn dropped(&self) -> bool {
        self.dropped
    }

    /// The next frame on a stream channel (kept from earlier calls first), waiting until `deadline`. Frames on
    /// channel 0 (notifications, late replies) are skipped.
    pub fn next_stream_frame(&mut self, deadline: Instant) -> Result<Incoming, RecvError> {
        if let Some(frame) = self.stash.pop_front() {
            self.stash_bytes -= frame.payload.len();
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn socket(vars: &[(&str, &str)]) -> PathBuf {
        let vars: HashMap<String, OsString> = vars
            .iter()
            .map(|(k, v)| ((*k).into(), (*v).into()))
            .collect();
        core_socket(|name| vars.get(name).cloned())
    }

    #[test]
    fn hc_socket_wins() {
        assert_eq!(
            socket(&[("HC_SOCKET", "/x/y.sock"), ("XDG_RUNTIME_DIR", "/run/me")]),
            PathBuf::from("/x/y.sock")
        );
    }

    #[test]
    fn the_runtime_folder_holds_the_session_socket() {
        let home = std::env::temp_dir().join(format!("snk-sock-{}", std::process::id()));
        let home = home.to_str().unwrap();
        let base = [("HOME", home), ("XDG_RUNTIME_DIR", "/run/me")];
        assert_eq!(
            socket(&base),
            PathBuf::from("/run/me/herdr-core/default.sock")
        );
        let session = [base[0], base[1], ("HC_SESSION", " test ")];
        assert_eq!(
            socket(&session),
            PathBuf::from("/run/me/herdr-core/test.sock"),
            "trimmed"
        );
    }

    #[test]
    fn the_config_can_name_the_socket() {
        let dir = std::env::temp_dir().join(format!("snk-sockcfg-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("herdr-core")).unwrap();
        std::fs::write(
            dir.join("herdr-core/config.toml"),
            "socket = \"/elsewhere/core.sock\"\n",
        )
        .unwrap();
        let config = dir.to_str().unwrap();
        let got = socket(&[("XDG_CONFIG_HOME", config), ("XDG_RUNTIME_DIR", "/run/me")]);
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(got, PathBuf::from("/elsewhere/core.sock"));
    }

    #[test]
    fn a_missing_socket_is_no_core() {
        assert!(!core_running(
            &std::env::temp_dir().join("snk-no-such-core.sock")
        ));
        let connector = HcConnector {
            program: "/nonexistent/hc".into(),
            clear_env: true,
            env: vec![(
                "HC_SOCKET".into(),
                std::env::temp_dir().join("snk-no-such-core.sock").into(),
            )],
        };
        assert!(
            matches!(connector.connect(), Err(ConnectError::NoCore(_))),
            "hc is not even started"
        );
    }

    fn fake_hc(script: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]);
        command
    }

    #[test]
    fn a_hc_that_stops_reading_fails_the_write_instead_of_hanging() {
        // Answers hello, then never reads again: a large frame fills the pipe.
        let dir = std::env::temp_dir().join(format!("hc-stops-reading-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let fakes = crate::hang::Fakes::new(&dir);
        let hc = fake_hc(&format!(
            r#"read -r _; printf '{{"jsonrpc":"2.0","id":0,"result":{{"framed":true}}}}\n'; exec {}"#,
            fakes.hang()
        ));
        let mut transport = HcTransport::start(hc, Duration::from_millis(300)).unwrap();
        let started = Instant::now();
        let big = Outgoing::Data {
            channel: 1,
            payload: vec![b'a'; 4 * 1024 * 1024],
        };
        assert!(transport.send(&big).is_err());
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(
            transport.send(&Outgoing::Close { channel: 1 }).is_err(),
            "broken from then on"
        );
        drop(fakes);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hello_must_switch_to_framed_mode() {
        let hc = fake_hc(
            r#"read -r _; printf '{"jsonrpc":"2.0","id":0,"result":{"framed":false}}\n'; exec cat"#,
        );
        assert!(matches!(
            HcTransport::start(hc, WRITE_TIMEOUT),
            Err(ConnectError::NoCore(_))
        ));
        let hc = fake_hc("exit 0");
        assert!(matches!(
            HcTransport::start(hc, WRITE_TIMEOUT),
            Err(ConnectError::NoCore(_))
        ));
    }

    /// A transport that delivers `n` stream frames, then times out.
    struct Chatty(usize);

    impl Transport for Chatty {
        fn send(&mut self, _frame: &Outgoing) -> io::Result<()> {
            Ok(())
        }
        fn recv(&mut self, _deadline: Instant) -> Result<Incoming, RecvError> {
            if self.0 == 0 {
                return Err(RecvError::Timeout);
            }
            self.0 -= 1;
            Ok(Incoming {
                channel: 1,
                kind: wire::DATA,
                payload: vec![0; 1024],
            })
        }
    }

    #[test]
    fn frames_kept_while_a_call_waits_are_capped() {
        let mut conn = Conn::new(Box::new(Chatty(10_000)));
        assert!(matches!(
            conn.call("terminal.get", json!({}), Duration::ZERO),
            Err(CallError::Timeout)
        ));
        assert!(conn.dropped());
        let mut kept = 0;
        while conn.next_stream_frame(Instant::now()).is_ok() {
            kept += 1;
        }
        assert_eq!(kept, STASH_FRAMES);
    }
}
