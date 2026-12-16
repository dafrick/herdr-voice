//! A local HTTP CONNECT proxy for the download tests (design 6, "Proxies"), so no test needs the internet or a real
//! proxy. It records the target and the `Proxy-Authorization` of every CONNECT, tunnels to `127.0.0.1` targets (the
//! fixture server) and answers every other target 403, so nothing leaves the machine.

use std::io::{self, BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::{Arc, Mutex};

/// One CONNECT the proxy saw.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Connect {
    /// `host:port`.
    pub target: String,
    /// The `Proxy-Authorization` header, if any.
    pub authorization: Option<String>,
}

/// A running proxy.
pub struct Proxy {
    /// `127.0.0.1:<port>`.
    pub addr: String,
    seen: Arc<Mutex<Vec<Connect>>>,
}

impl Proxy {
    /// Every CONNECT so far, in order.
    pub fn seen(&self) -> Vec<Connect> {
        self.seen.lock().unwrap().clone()
    }

    /// The targets of every CONNECT so far, in order.
    pub fn targets(&self) -> Vec<String> {
        self.seen().into_iter().map(|c| c.target).collect()
    }
}

/// Starts a proxy on a free loopback port. It runs until the test process ends.
pub fn serve() -> Proxy {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            let log = log.clone();
            std::thread::spawn(move || {
                let _ = tunnel(stream, &log);
            });
        }
    });
    Proxy { addr, seen }
}

fn tunnel(mut client: TcpStream, log: &Mutex<Vec<Connect>>) -> io::Result<()> {
    let mut reader = BufReader::new(client.try_clone()?);
    let mut request_line = String::new();
    reader.read_line(&mut request_line)?;
    let mut parts = request_line.split_whitespace();
    let (method, target) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    let target = target.to_string();
    let mut authorization = None;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            return Ok(());
        }
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("proxy-authorization")
        {
            authorization = Some(value.trim().to_string());
        }
    }
    log.lock().unwrap().push(Connect {
        target: target.clone(),
        authorization,
    });
    let refuse = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    if method != "CONNECT" || !target.starts_with("127.0.0.1:") {
        return client.write_all(refuse.as_bytes());
    }
    let Ok(upstream) = TcpStream::connect(&target) else {
        return client.write_all(refuse.as_bytes());
    };
    client.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")?;
    // Copying from the reader also sends what the client wrote right after the CONNECT head, already buffered.
    let mut up_writer = upstream.try_clone()?;
    let mut down_reader = upstream;
    let mut down_writer = client;
    let upward = std::thread::spawn(move || {
        let _ = io::copy(&mut reader, &mut up_writer);
        let _ = up_writer.shutdown(Shutdown::Write);
    });
    let _ = io::copy(&mut down_reader, &mut down_writer);
    let _ = down_writer.shutdown(Shutdown::Write);
    let _ = upward.join();
    Ok(())
}
