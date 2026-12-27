//! A local HTTP/1.1 server for model download tests, so no test needs the internet. It serves one body at every
//! path, honours `Range: bytes=N-` and `If-Range` when asked to, and can cut a response short, slow it down,
//! ignore ranges, send the wrong part, change the file's ETag, omit `Content-Length`, redirect, send a chunked
//! body whose end never comes, or hold the body at a byte until the test lets it go on.

use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::{Arc, Condvar, Mutex};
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
    /// The ETag of the file for the n-th request (the last one repeats); none when empty. A `Range` request whose
    /// `If-Range` differs gets the whole file.
    pub etags: Vec<String>,
    /// For the n-th request, answer a range request with a 206 that starts at byte 0.
    pub wrong_offset: Vec<bool>,
    /// The total a 206's `Content-Range` names, instead of the body's length.
    pub range_total: Option<usize>,
    /// Send no `Content-Length`; the body ends when the connection closes.
    pub no_length: bool,
    /// Requests whose path starts with `/r/` are answered 302 with this `Location`.
    pub redirect_to: Option<String>,
    /// Answer with a chunked body: one chunk of this many bytes of the file, the last chunk, and then a trailer
    /// line every so often, for ever, so the response never ends while each read gets a byte in time.
    pub chunked_then_trailers: Option<(usize, Duration)>,
    /// Stop sending after this many body bytes until the gate opens, then send the rest.
    pub hold_at: Option<(usize, Gate)>,
}

/// Holds a response (see [`Behaviour::hold_at`]) until the test opens it.
#[derive(Debug, Clone, Default)]
pub struct Gate(Arc<(Mutex<bool>, Condvar)>);

impl Gate {
    pub fn open(&self) {
        let (open, wake) = &*self.0;
        *open.lock().unwrap() = true;
        wake.notify_all();
    }

    fn wait(&self) {
        let (open, wake) = &*self.0;
        let _open = wake
            .wait_while(open.lock().unwrap(), |open| !*open)
            .unwrap();
    }
}

/// One request the server saw.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Seen {
    pub path: String,
    pub range: Option<String>,
    pub if_range: Option<String>,
}

/// A running fixture server.
pub struct Fixture {
    /// `http://127.0.0.1:<port>`.
    pub base: String,
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl Fixture {
    /// Every request so far, in order.
    pub fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }

    /// The `Range` header of every request so far, in order.
    pub fn requests(&self) -> Vec<Option<String>> {
        self.seen().into_iter().map(|s| s.range).collect()
    }
}

/// Starts a server on a free loopback port. It runs until the test process ends.
pub fn serve(behaviour: Behaviour) -> Fixture {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let behaviour = Arc::new(behaviour);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            let log = log.clone();
            let behaviour = behaviour.clone();
            std::thread::spawn(move || answer(stream, &behaviour, &log));
        }
    });
    Fixture { base, seen }
}

fn answer(mut stream: TcpStream, behaviour: &Behaviour, log: &Mutex<Vec<Seen>>) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let path = request_line
        .split_whitespace()
        .nth(1)
        .unwrap_or("/")
        .to_string();
    let (mut range, mut if_range) = (None, None);
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("range") {
                range = Some(value.trim().to_string());
            } else if name.eq_ignore_ascii_case("if-range") {
                if_range = Some(value.trim().to_string());
            }
        }
    }
    let index = {
        let mut log = log.lock().unwrap();
        log.push(Seen {
            path: path.clone(),
            range: range.clone(),
            if_range: if_range.clone(),
        });
        log.len() - 1
    };
    if let Some(location) = behaviour
        .redirect_to
        .as_ref()
        .filter(|_| path.starts_with("/r/"))
    {
        let _ = stream.write_all(
            format!("HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .as_bytes(),
        );
        return;
    }
    let etag = behaviour
        .etags
        .get(index)
        .or(behaviour.etags.last())
        .cloned();
    let etag_header = etag
        .as_ref()
        .map(|e| format!("ETag: {e}\r\n"))
        .unwrap_or_default();
    let len = behaviour.body.len();
    let if_range_ok = match (&if_range, &etag) {
        (None, _) => true,
        (Some(given), Some(current)) => given == current,
        (Some(_), None) => false,
    };
    let mut start = range
        .as_deref()
        .filter(|_| behaviour.ranges && if_range_ok)
        .and_then(|r| r.strip_prefix("bytes="))
        .and_then(|r| r.strip_suffix('-'))
        .and_then(|n| n.parse::<usize>().ok());
    if start.is_some() && behaviour.wrong_offset.get(index).copied().unwrap_or(false) {
        start = Some(0);
    }
    if let Some((sent, every)) = behaviour.chunked_then_trailers {
        let part = &behaviour.body[..sent.min(len)];
        let head = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n{etag_header}Connection: close\r\n\r\n"
        );
        let mut out = head.into_bytes();
        out.extend(format!("{:x}\r\n", part.len()).as_bytes());
        out.extend(part);
        out.extend(b"\r\n0\r\n");
        if stream.write_all(&out).is_err() {
            return;
        }
        loop {
            std::thread::sleep(every);
            if stream.write_all(b"X-Wait: 1\r\n").is_err() {
                return;
            }
        }
    }
    let length_header = |n: usize| {
        if behaviour.no_length {
            String::new()
        } else {
            format!("Content-Length: {n}\r\n")
        }
    };
    let head = match start {
        Some(start) if start < len => format!(
            "HTTP/1.1 206 Partial Content\r\n{}Content-Range: bytes {start}-{}/{}\r\n{etag_header}Connection: close\r\n\r\n",
            length_header(len - start),
            len - 1,
            behaviour.range_total.unwrap_or(len),
        ),
        Some(_) => {
            let _ = stream.write_all(
                format!("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{len}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes(),
            );
            return;
        }
        None => format!(
            "HTTP/1.1 200 OK\r\n{}{etag_header}Connection: close\r\n\r\n",
            length_header(len)
        ),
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
        let mut end = (sent + chunk).min(limit);
        if let Some((at, gate)) = &behaviour.hold_at {
            if sent == *at {
                let _ = stream.flush();
                gate.wait();
            } else if sent < *at {
                end = end.min(*at);
            }
        }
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
