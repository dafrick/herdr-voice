//! A local HTTP/1.1 server for model download tests, so no test needs the internet. It serves one body at every
//! path, honours `Range: bytes=N-` when asked to, and can cut a response short, slow it down or ignore ranges.

use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// How the server answers.
#[derive(Debug, Clone, Default)]
pub struct Behaviour {
    /// The file served.
    pub body: Vec<u8>,
    /// Whether `Range` requests get a 206; otherwise every answer is the whole file (200).
    pub ranges: bool,
    /// For the n-th request (from 0), close the connection after this many body bytes.
    pub cut_after: Vec<Option<usize>>,
    /// Bytes per write.
    pub chunk: usize,
    /// The pause after each write.
    pub chunk_delay: Duration,
}

/// A running fixture server.
pub struct Fixture {
    /// `http://127.0.0.1:<port>`.
    pub base: String,
    ranges_seen: Arc<Mutex<Vec<Option<String>>>>,
}

impl Fixture {
    /// The `Range` header of every request so far, in order.
    pub fn requests(&self) -> Vec<Option<String>> {
        self.ranges_seen.lock().unwrap().clone()
    }
}

/// Starts a server on a free loopback port. It runs until the test process ends.
pub fn serve(behaviour: Behaviour) -> Fixture {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let ranges_seen = Arc::new(Mutex::new(Vec::new()));
    let seen = ranges_seen.clone();
    let behaviour = Arc::new(behaviour);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            let seen = seen.clone();
            let behaviour = behaviour.clone();
            std::thread::spawn(move || answer(stream, &behaviour, &seen));
        }
    });
    Fixture { base, ranges_seen }
}

fn answer(mut stream: TcpStream, behaviour: &Behaviour, seen: &Mutex<Vec<Option<String>>>) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut range = None;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("range")
        {
            range = Some(value.trim().to_string());
        }
    }
    let index = {
        let mut seen = seen.lock().unwrap();
        seen.push(range.clone());
        seen.len() - 1
    };
    let len = behaviour.body.len();
    let start = range
        .as_deref()
        .filter(|_| behaviour.ranges)
        .and_then(|r| r.strip_prefix("bytes="))
        .and_then(|r| r.strip_suffix('-'))
        .and_then(|n| n.parse::<usize>().ok());
    let head = match start {
        Some(start) if start < len => format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{}/{len}\r\nConnection: close\r\n\r\n",
            len - start,
            len - 1
        ),
        Some(_) => {
            let _ = stream.write_all(
                format!("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{len}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes(),
            );
            return;
        }
        None => format!("HTTP/1.1 200 OK\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n"),
    };
    if stream.write_all(head.as_bytes()).is_err() {
        return;
    }
    let body = &behaviour.body[start.unwrap_or(0)..];
    let limit = behaviour
        .cut_after
        .get(index)
        .copied()
        .flatten()
        .unwrap_or(usize::MAX)
        .min(body.len());
    let chunk = behaviour.chunk.max(1);
    let mut sent = 0;
    while sent < limit {
        let end = (sent + chunk).min(limit);
        if stream.write_all(&body[sent..end]).is_err() {
            return;
        }
        sent = end;
        if !behaviour.chunk_delay.is_zero() {
            std::thread::sleep(behaviour.chunk_delay);
        }
    }
    let _ = stream.flush();
    let _ = stream.shutdown(Shutdown::Both);
}
