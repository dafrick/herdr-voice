//! Downloading one model file (design 6): HTTPS through `ureq` with `rustls` (TLS 1.3 only, X25519 + ML-KEM
//! preferred, Mozilla's root store; ADR 0005) into `<file>.partial`. Redirects are followed by hand and only to
//! Hugging Face's hosts. A cut connection resumes with `Range` and `If-Range` (the validator of the first
//! response), or starts again when the server sends the whole file; the `Content-Range` total and the
//! `Content-Length` must match the catalogue's size. When every byte is in, the file is checked against its
//! SHA-256. Blocking: run it on its own thread.

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

use super::catalogue::Entry;

/// The most redirects followed for one request.
const MAX_REDIRECTS: usize = 5;

/// The stall watchdog (harden-dependency-use design 7): an attempt that receives less than this many bytes in
/// [`Fetch::stall_window`] is cut and counts as a broken transfer, so a server that drips a byte now and then
/// (each read inside the read timeout) cannot hold an install for ever.
const STALL_BYTES: u64 = 64 * 1024;

/// Stops an install: the flag every loop checks, and the agent of the transfer in progress. Cancelling shuts that
/// agent down, which makes a read blocked on the network fail at once instead of after the read timeout. Name
/// resolution and connecting are not interrupted (they are bounded by [`Fetch::timeout`]). It reads as the flag.
#[derive(Debug, Default)]
pub struct Cancel {
    flag: AtomicBool,
    agent: Mutex<Option<ureq::Agent>>,
}

impl Cancel {
    /// Cancels: sets the flag and shuts the current agent down.
    pub fn cancel(&self) {
        self.flag.store(true, Ordering::Relaxed);
        let agent = self.agent.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(agent) = agent {
            agent.shutdown();
        }
    }

    /// Makes `agent` the one [`Cancel::cancel`] shuts down. `Cancelled` when that already happened: the flag is
    /// read under the same lock, so a cancel can never miss the agent.
    fn attach(&self, agent: &ureq::Agent) -> Result<(), DownloadError> {
        let mut slot = self.agent.lock().unwrap_or_else(|e| e.into_inner());
        if self.flag.load(Ordering::Relaxed) {
            return Err(DownloadError::Cancelled);
        }
        *slot = Some(agent.clone());
        Ok(())
    }

    /// Forgets the agent of a download that ended.
    fn detach(&self) {
        self.agent.lock().unwrap_or_else(|e| e.into_inner()).take();
    }
}

impl std::ops::Deref for Cancel {
    type Target = AtomicBool;
    fn deref(&self) -> &AtomicBool {
        &self.flag
    }
}

/// How a download behaves. [`Fetch::default`] is what the service uses; tests shorten the waits.
#[derive(Debug, Clone)]
pub struct Fetch {
    /// How many times a cut or failed transfer is tried in all.
    pub attempts: u32,
    /// The wait before the second attempt; it doubles for each later one.
    pub retry_delay: Duration,
    /// The shortest gap between two progress reports.
    pub progress_interval: Duration,
    /// How long resolving the host name, connecting, the response head and each read may take.
    pub timeout: Duration,
    /// The stall watchdog's window: less than 64 KiB in this long cuts the attempt.
    pub stall_window: Duration,
    /// Allows `http://127.0.0.1:<port>` URLs as well as Hugging Face's hosts, for the fixture server of the tests.
    /// Exists only in `test-mode` builds, never in a release.
    #[cfg(feature = "test-mode")]
    pub allow_loopback_http: bool,
    /// A proxy for the tests' fake proxy, used instead of the environment's. Exists only in `test-mode` builds.
    #[cfg(feature = "test-mode")]
    pub proxy: Option<String>,
}

impl Default for Fetch {
    fn default() -> Self {
        Fetch {
            attempts: 4,
            retry_delay: Duration::from_secs(1),
            progress_interval: Duration::from_millis(250),
            timeout: Duration::from_secs(30),
            stall_window: Duration::from_secs(60),
            #[cfg(feature = "test-mode")]
            allow_loopback_http: false,
            #[cfg(feature = "test-mode")]
            proxy: None,
        }
    }
}

impl Fetch {
    #[cfg(feature = "test-mode")]
    fn loopback_allowed(&self) -> bool {
        self.allow_loopback_http
    }

    #[cfg(not(feature = "test-mode"))]
    fn loopback_allowed(&self) -> bool {
        false
    }
}

/// Why a download failed.
#[derive(Debug)]
pub enum DownloadError {
    /// It was cancelled.
    Cancelled,
    /// The file arrived complete but its SHA-256 is not the catalogue's.
    Checksum,
    /// The server sent, or announced, more bytes than the catalogue's size.
    TooLarge,
    /// The URL, or a redirect, is not one Earful may fetch.
    Refused(String),
    /// The server or network failed on every attempt, or the server's file is not the catalogue's.
    Network(String),
    /// Writing the file failed.
    Io(io::Error),
}

impl fmt::Display for DownloadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DownloadError::Cancelled => write!(f, "the download was cancelled"),
            DownloadError::Checksum => write!(
                f,
                "the download does not match its SHA-256 checksum, so it was deleted"
            ),
            DownloadError::TooLarge => {
                write!(f, "the server sent more data than the model's size")
            }
            DownloadError::Refused(why) => write!(f, "{why}"),
            DownloadError::Network(why) => write!(f, "the download failed: {why}"),
            DownloadError::Io(err) => write!(f, "cannot write the model file: {err}"),
        }
    }
}

impl From<io::Error> for DownloadError {
    fn from(err: io::Error) -> Self {
        DownloadError::Io(err)
    }
}

/// The TLS settings: the aws-lc-rs provider with only its TLS 1.3 cipher suites, so no older version can be
/// negotiated, and only two groups for the handshake (harden-dependency-use design 7): the hybrid
/// X25519MLKEM768 first, then plain X25519. The NIST curves and the other hybrids are never offered.
fn crypto_provider() -> Arc<rustls::crypto::CryptoProvider> {
    use rustls::crypto::aws_lc_rs::kx_group;
    let mut provider = rustls::crypto::aws_lc_rs::default_provider();
    provider
        .cipher_suites
        .retain(|suite| matches!(suite, rustls::SupportedCipherSuite::Tls13(_)));
    provider.kx_groups = vec![kx_group::X25519MLKEM768, kx_group::X25519];
    Arc::new(provider)
}

/// The variables a proxy is read from, in ureq's order (`Proxy::try_from_env`).
const PROXY_VARS: [&str; 6] = [
    "ALL_PROXY",
    "all_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
];

/// The proxy downloads go through (design 6, "Proxies"), from the environment. Test builds use [`Fetch::proxy`]
/// instead, and no proxy for the loopback fixture server.
fn proxy(fetch: &Fetch) -> Result<Option<ureq::Proxy>, DownloadError> {
    #[cfg(feature = "test-mode")]
    if let Some(proxy) = &fetch.proxy {
        return proxy_from(|name| (name == "HTTPS_PROXY").then(|| proxy.clone()));
    }
    if fetch.loopback_allowed() {
        return Ok(None);
    }
    proxy_from(|name| std::env::var(name).ok())
}

/// The first HTTP CONNECT proxy (`http://` or `https://`) in [`PROXY_VARS`] whose value parses, with the hosts of
/// `NO_PROXY` (or `no_proxy`) exempt: ureq's own choice, except that SOCKS proxies are skipped. This build has no
/// SOCKS, and ureq would pick one and then connect directly. When only SOCKS proxies are set, the download fails
/// and says so rather than bypass the proxy. A proxy only carries the connection: TLS still runs to the model's
/// host and every URL is checked by [`check_url`] first.
fn proxy_from(var: impl Fn(&str) -> Option<String>) -> Result<Option<ureq::Proxy>, DownloadError> {
    use ureq::ProxyProtocol;
    let mut socks = Vec::new();
    for name in PROXY_VARS {
        let Some(parsed) = var(name).and_then(|value| ureq::Proxy::new(&value).ok()) else {
            continue;
        };
        let protocol = parsed.protocol();
        if !matches!(protocol, ProxyProtocol::Http | ProxyProtocol::Https) {
            socks.push(name);
            continue;
        }
        let mut builder = ureq::Proxy::builder(protocol)
            .host(parsed.host())
            .port(parsed.port());
        if let Some(user) = parsed.username() {
            builder = builder.username(user);
        }
        if let Some(password) = parsed.password() {
            builder = builder.password(password);
        }
        if let Some(exempt) = var("NO_PROXY").or_else(|| var("no_proxy")) {
            for entry in exempt.split(',') {
                builder = builder.no_proxy(entry.trim());
            }
        }
        // The value is not repeated: it may hold a password.
        return builder.build().map(Some).map_err(|_| {
            DownloadError::Refused(format!("cannot use the proxy that {name} names"))
        });
    }
    if socks.is_empty() {
        Ok(None)
    } else {
        Err(DownloadError::Refused(format!(
            "{vars} {verb} a SOCKS proxy, which Earful cannot use; set HTTPS_PROXY to an HTTP proxy, or unset \
             {vars} to download directly",
            vars = socks.join(" and "),
            verb = if socks.len() == 1 { "names" } else { "name" },
        )))
    }
}

/// How the log names a proxy: its host and port, never the user name or password it may carry.
fn proxy_name(proxy: &ureq::Proxy) -> String {
    format!("{}:{}", proxy.host(), proxy.port())
}

/// The proxy that will carry a request to `url`, unless `NO_PROXY` exempts its host.
fn proxy_for<'p>(proxy: Option<&'p ureq::Proxy>, url: &str) -> Option<&'p ureq::Proxy> {
    let uri: ureq::http::Uri = url.parse().ok()?;
    proxy.filter(|p| !p.is_no_proxy(&uri))
}

fn agent(fetch: &Fetch, proxy: Option<ureq::Proxy>) -> ureq::Agent {
    let tls = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::Rustls)
        .root_certs(ureq::tls::RootCerts::WebPki)
        .unversioned_rustls_crypto_provider(crypto_provider())
        .build();
    let config = ureq::Agent::config_builder()
        .tls_config(tls)
        .https_only(!fetch.loopback_allowed())
        .http_status_as_error(false)
        // Redirects are followed by `get`, which checks every host.
        .max_redirects(0)
        .max_redirects_will_error(false)
        .user_agent(concat!("earful/", env!("CARGO_PKG_VERSION")))
        // Resolution is not interrupted by `Agent::shutdown`, so it gets its own limit.
        .timeout_resolve(Some(fetch.timeout))
        .timeout_connect(Some(fetch.timeout))
        .timeout_recv_response(Some(fetch.timeout))
        .timeout_per_read(Some(fetch.timeout))
        .proxy(proxy);
    config.build().new_agent()
}

/// Whether `host` is one of Hugging Face's: `huggingface.co` or its CDN (`*.hf.co`, where the pinned URLs redirect
/// as of 2026-12). The older `cdn-lfs*.huggingface.co` no longer resolves and is refused (harden-dependency-use
/// design 7).
fn hugging_face_host(host: &str) -> bool {
    host == "huggingface.co" || (host.ends_with(".hf.co") && host.len() > ".hf.co".len())
}

/// Refuses every URL but `https://` to a Hugging Face host on the default port (and `http://127.0.0.1:<port>` in
/// tests). User names, other ports and other schemes are refused.
pub(crate) fn check_url(url: &str, fetch: &Fetch) -> Result<(), DownloadError> {
    let refused = |why: &str| {
        Err(DownloadError::Refused(format!(
            "refusing to download from {url}: {why}"
        )))
    };
    let (scheme, rest) = match url.split_once("://") {
        Some(parts) => parts,
        None => return refused("not an absolute URL"),
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.contains('@') {
        return refused("a URL with a user name");
    }
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    let host = host.to_ascii_lowercase();
    if fetch.loopback_allowed()
        && scheme == "http"
        && host == "127.0.0.1"
        && port.is_some_and(|p| p.parse::<u16>().is_ok_and(|p| p > 0))
    {
        return Ok(());
    }
    if scheme != "https" {
        return refused("only HTTPS is allowed");
    }
    if port.is_some_and(|p| p != "443") {
        return refused("only the default HTTPS port is allowed");
    }
    if !hugging_face_host(&host) {
        return refused("only Hugging Face's hosts are allowed");
    }
    Ok(())
}

/// The target of a redirect from `from`: absolute, scheme-relative or a path on the same origin.
fn resolve(from: &str, location: &str) -> Option<String> {
    if location.starts_with("https://") || location.starts_with("http://") {
        return Some(location.to_string());
    }
    let (scheme, rest) = from.split_once("://")?;
    if let Some(rest) = location.strip_prefix("//") {
        return Some(format!("{scheme}://{rest}"));
    }
    if location.starts_with('/') {
        let authority = rest.split(['/', '?', '#']).next()?;
        return Some(format!("{scheme}://{authority}{location}"));
    }
    None
}

/// What one attempt ended with.
enum Attempt {
    /// The whole file is in the partial file.
    Complete,
    /// The transfer broke; another attempt may resume it.
    Retry(String),
}

/// Downloads `entry` into `partial` and checks its SHA-256. Calls `progress` with the bytes held so far, at most
/// once per `fetch.progress_interval`, and always once every byte is in (before the check). A partial file is
/// resumed only within one call, where the server's validator is known; one left by an earlier run is started
/// again. On `Checksum` and `TooLarge` the partial file is deleted; on other errors the caller deletes it.
pub fn download(
    entry: &Entry,
    partial: &Path,
    fetch: &Fetch,
    cancel: &Cancel,
    progress: &mut dyn FnMut(u64),
) -> Result<(), DownloadError> {
    check_url(&entry.url, fetch)?;
    let proxy = proxy(fetch)?;
    if let Some(proxy) = proxy_for(proxy.as_ref(), &entry.url) {
        eprintln!(
            "earful: info: downloading {} through the proxy {}",
            entry.file,
            proxy_name(proxy)
        );
    }
    let agent = agent(fetch, proxy);
    cancel.attach(&agent)?;
    let result = attempts(&agent, entry, partial, fetch, cancel, progress);
    cancel.detach();
    result
}

/// [`download`]'s attempts, with backoff between them.
fn attempts(
    agent: &ureq::Agent,
    entry: &Entry,
    partial: &Path,
    fetch: &Fetch,
    cancel: &Cancel,
    progress: &mut dyn FnMut(u64),
) -> Result<(), DownloadError> {
    let mut delay = fetch.retry_delay;
    let mut last_error = String::from("no attempt was made");
    let mut validator: Option<String> = None;
    for attempt in 0..fetch.attempts.max(1) {
        if attempt > 0 {
            sleep_unless_cancelled(delay, cancel)?;
            delay = delay.saturating_mul(2);
        }
        let outcome = one_attempt(
            agent,
            entry,
            partial,
            fetch,
            cancel,
            progress,
            &mut validator,
        );
        // A read that failed because a cancel shut the agent down is a cancel, not a network error.
        if cancel.load(Ordering::Relaxed) {
            return Err(DownloadError::Cancelled);
        }
        match outcome {
            Ok(Attempt::Complete) => return finish(entry, partial, cancel),
            Ok(Attempt::Retry(why)) => last_error = why,
            Err(err) => {
                if matches!(err, DownloadError::TooLarge) {
                    let _ = fs::remove_file(partial);
                }
                return Err(err);
            }
        }
    }
    Err(DownloadError::Network(last_error))
}

fn sleep_unless_cancelled(total: Duration, cancel: &AtomicBool) -> Result<(), DownloadError> {
    let step = Duration::from_millis(20);
    let mut waited = Duration::ZERO;
    while waited < total {
        if cancel.load(Ordering::Relaxed) {
            return Err(DownloadError::Cancelled);
        }
        std::thread::sleep(step.min(total - waited));
        waited += step;
    }
    Ok(())
}

/// Checks the complete partial file against the catalogue's SHA-256, deleting it on a mismatch.
fn finish(entry: &Entry, partial: &Path, cancel: &AtomicBool) -> Result<(), DownloadError> {
    let digest = hash_file(partial, cancel)?;
    if digest.eq_ignore_ascii_case(&entry.sha256) {
        Ok(())
    } else {
        let _ = fs::remove_file(partial);
        Err(DownloadError::Checksum)
    }
}

/// The SHA-256 of a file, as lowercase hex.
pub(crate) fn hash_file(path: &Path, cancel: &AtomicBool) -> Result<String, DownloadError> {
    hash_open(&mut File::open(path)?, cancel)
}

/// The SHA-256 of an open file, from where it is to its end, as lowercase hex.
pub(crate) fn hash_open(file: &mut File, cancel: &AtomicBool) -> Result<String, DownloadError> {
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(DownloadError::Cancelled);
        }
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

/// The start and total of a `Content-Range` header (`bytes START-END/TOTAL`).
fn content_range(header: Option<&str>) -> Option<(u64, u64)> {
    let rest = header?.strip_prefix("bytes ")?;
    let (range, total) = rest.split_once('/')?;
    let (start, _) = range.split_once('-')?;
    Some((start.trim().parse().ok()?, total.trim().parse().ok()?))
}

fn header<'a>(response: &'a ureq::http::Response<ureq::Body>, name: &str) -> Option<&'a str> {
    response.headers().get(name).and_then(|v| v.to_str().ok())
}

/// Sends the request, following redirects to allowed hosts only.
fn get(
    agent: &ureq::Agent,
    entry: &Entry,
    fetch: &Fetch,
    range: Option<(u64, &str)>,
) -> Result<Result<ureq::http::Response<ureq::Body>, String>, DownloadError> {
    let mut url = entry.url.clone();
    for _ in 0..=MAX_REDIRECTS {
        check_url(&url, fetch)?;
        let mut request = agent.get(&url);
        if let Some((have, validator)) = range {
            request = request
                .header("Range", &format!("bytes={have}-"))
                .header("If-Range", validator);
        }
        let response = match request.call() {
            Ok(response) => response,
            Err(ureq::Error::RequireHttpsOnly(_)) => {
                return Err(DownloadError::Refused(format!(
                    "refusing to download from {url}: only HTTPS is allowed"
                )));
            }
            Err(ureq::Error::Timeout(_)) => {
                return Ok(Err("the server did not answer in time".into()));
            }
            Err(err) => return Ok(Err(err.to_string())),
        };
        if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            return Ok(Ok(response));
        }
        let Some(next) = header(&response, "location").and_then(|l| resolve(&url, l)) else {
            return Err(DownloadError::Network(format!(
                "{url} redirected without a usable Location"
            )));
        };
        url = next;
    }
    Err(DownloadError::Network(format!(
        "more than {MAX_REDIRECTS} redirects from {}",
        entry.url
    )))
}

fn one_attempt(
    agent: &ureq::Agent,
    entry: &Entry,
    partial: &Path,
    fetch: &Fetch,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64),
    validator: &mut Option<String>,
) -> Result<Attempt, DownloadError> {
    let mut file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(partial)?;
    let mut have = file.metadata()?.len();
    // Resume only bytes whose source is known: a partial file from an earlier run, or one larger than the model,
    // starts again.
    if have > entry.size_bytes || validator.is_none() {
        file.set_len(0)?;
        have = 0;
    }
    if have == entry.size_bytes {
        progress(have);
        return Ok(Attempt::Complete);
    }
    let range = validator.as_deref().filter(|_| have > 0).map(|v| (have, v));
    let response = match get(agent, entry, fetch, range)? {
        Ok(response) => response,
        Err(why) => return Ok(Attempt::Retry(why)),
    };
    let status = response.status().as_u16();
    match status {
        206 => {
            let Some((start, total)) = content_range(header(&response, "content-range")) else {
                file.set_len(0)?;
                return Ok(Attempt::Retry(
                    "the server sent a part without its range".into(),
                ));
            };
            if total > entry.size_bytes {
                return Err(DownloadError::TooLarge);
            }
            if total != entry.size_bytes {
                return Err(DownloadError::Network(format!(
                    "the server's file has {total} bytes; the model has {}",
                    entry.size_bytes
                )));
            }
            if start != have {
                file.set_len(0)?;
                *validator = None;
                return Ok(Attempt::Retry(
                    "the server sent the wrong part of the file".into(),
                ));
            }
        }
        200 => {
            if let Some(length) =
                header(&response, "content-length").and_then(|l| l.parse::<u64>().ok())
            {
                if length > entry.size_bytes {
                    return Err(DownloadError::TooLarge);
                }
                if length != entry.size_bytes {
                    return Err(DownloadError::Network(format!(
                        "the server's file has {length} bytes; the model has {}",
                        entry.size_bytes
                    )));
                }
            }
            // The whole file, from the start: a first request, or a changed file (If-Range did not match).
            file.set_len(0)?;
            have = 0;
        }
        416 => {
            file.set_len(0)?;
            *validator = None;
            return Ok(Attempt::Retry(
                "the server refused to resume the download".into(),
            ));
        }
        500..=599 | 408 | 429 => {
            return Ok(Attempt::Retry(format!("the server answered HTTP {status}")));
        }
        _ => {
            return Err(DownloadError::Network(format!(
                "the server answered HTTP {status}"
            )));
        }
    }
    if let Some(v) = header(&response, "etag")
        .filter(|v| !v.starts_with("W/"))
        .or_else(|| header(&response, "last-modified"))
    {
        *validator = Some(v.to_string());
    }
    file.seek(SeekFrom::Start(have))?;
    let mut body = response.into_body().into_reader();
    let mut buf = vec![0u8; 64 * 1024];
    let mut last_report: Option<std::time::Instant> = None;
    let mut report = |have: u64, force: bool| {
        let now = std::time::Instant::now();
        if force || last_report.is_none_or(|at| now - at >= fetch.progress_interval) {
            last_report = Some(now);
            progress(have);
        }
    };
    report(have, false);
    let mut window = (Instant::now(), have);
    loop {
        if cancel.load(Ordering::Relaxed) {
            file.flush()?;
            return Err(DownloadError::Cancelled);
        }
        if window.0.elapsed() >= fetch.stall_window {
            if have - window.1 < STALL_BYTES {
                file.flush()?;
                report(have, true);
                return Ok(Attempt::Retry(format!(
                    "the transfer stalled (less than 64 KiB in {} s)",
                    fetch.stall_window.as_secs()
                )));
            }
            window = (Instant::now(), have);
        }
        let n = match body.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(err) => {
                file.flush()?;
                report(have, true);
                return Ok(Attempt::Retry(err.to_string()));
            }
        };
        if have + n as u64 > entry.size_bytes {
            return Err(DownloadError::TooLarge);
        }
        file.write_all(&buf[..n])?;
        have += n as u64;
        report(have, have == entry.size_bytes);
    }
    file.sync_all()?;
    if have == entry.size_bytes {
        Ok(Attempt::Complete)
    } else {
        Ok(Attempt::Retry(format!(
            "the connection closed after {have} of {} bytes",
            entry.size_bytes
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_hugging_face_over_https_is_fetched() {
        let fetch = Fetch::default();
        for ok in [
            "https://huggingface.co/ggerganov/whisper.cpp/resolve/x/ggml-tiny.bin",
            "https://us.aws.cdn.hf.co/xet-bridge-us/abc?sig=1",
            "https://cas-bridge.xethub.hf.co/x",
            "https://HuggingFace.co:443/x",
        ] {
            assert!(check_url(ok, &fetch).is_ok(), "{ok}");
        }
        for bad in [
            "http://huggingface.co/x",
            "https://huggingface.co.evil.example/x",
            "https://evil.example/huggingface.co",
            "https://hf.co.evil.example/x",
            "https://.hf.co/x",
            "https://user@huggingface.co/x",
            "https://huggingface.co:8443/x",
            "http://127.0.0.1:80/x",
            // The old LFS CDN no longer resolves (2026-12-19), so it is no longer allowed.
            "https://cdn-lfs-us-1.huggingface.co/x",
            "https://cdn-lfs.huggingface.co/x",
            "file:///etc/passwd",
            "huggingface.co/x",
        ] {
            assert!(check_url(bad, &fetch).is_err(), "{bad}");
        }
    }

    #[cfg(feature = "test-mode")]
    #[test]
    fn loopback_http_only_when_a_test_allows_it() {
        let test = Fetch {
            allow_loopback_http: true,
            ..Fetch::default()
        };
        assert!(check_url("http://127.0.0.1:8080/x", &test).is_ok());
        assert!(check_url("http://127.0.0.1/x", &test).is_err());
        assert!(check_url("http://localhost:8080/x", &test).is_err());
        assert!(check_url("http://example.com:8080/x", &test).is_err());
        assert!(check_url("http://127.0.0.1:8080/x", &Fetch::default()).is_err());
    }

    fn select(vars: &[(&str, &str)]) -> Result<Option<ureq::Proxy>, DownloadError> {
        proxy_from(|name| {
            vars.iter()
                .find(|(n, _)| *n == name)
                .map(|(_, v)| (*v).to_string())
        })
    }

    fn selected(vars: &[(&str, &str)]) -> Option<String> {
        select(vars).unwrap().map(|p| proxy_name(&p))
    }

    #[test]
    fn proxies_follow_ureqs_order_among_http_connect_proxies() {
        assert_eq!(selected(&[]), None);
        // ALL_PROXY, then HTTPS_PROXY, then HTTP_PROXY, each before its lowercase form; HTTP_PROXY serves https too.
        let all = [
            ("ALL_PROXY", "http://all:1"),
            ("HTTPS_PROXY", "http://https:2"),
            ("HTTP_PROXY", "http://http:3"),
        ];
        assert_eq!(selected(&all).as_deref(), Some("all:1"));
        assert_eq!(selected(&all[1..]).as_deref(), Some("https:2"));
        assert_eq!(selected(&all[2..]).as_deref(), Some("http:3"));
        assert_eq!(
            selected(&[
                ("https_proxy", "http://lower:4"),
                ("HTTP_PROXY", "http://http:3")
            ])
            .as_deref(),
            Some("lower:4")
        );
        assert_eq!(
            selected(&[("HTTPS_PROXY", "https://tls.example")]).as_deref(),
            Some("tls.example:443")
        );
        // A value that does not parse is skipped, as ureq does.
        assert_eq!(
            selected(&[("ALL_PROXY", "::"), ("HTTPS_PROXY", "http://https:2")]).as_deref(),
            Some("https:2")
        );
    }

    #[test]
    fn socks_proxies_are_skipped_and_never_bypassed_silently() {
        // A common setup: SOCKS in ALL_PROXY for other tools, an HTTP proxy in HTTPS_PROXY. This build has no
        // SOCKS, and ureq would pick ALL_PROXY and then connect directly; the HTTP proxy is used instead.
        let proxy = select(&[
            ("ALL_PROXY", "socks5://127.0.0.1:1080"),
            ("HTTPS_PROXY", "http://someone:secret@proxy.example:3128"),
        ])
        .unwrap()
        .unwrap();
        assert_eq!(proxy_name(&proxy), "proxy.example:3128");
        assert_eq!(proxy.username(), Some("someone"));
        assert_eq!(proxy.password(), Some("secret"));
        // Only SOCKS: the download fails and says why, rather than going direct.
        for socks in ["socks5://127.0.0.1:1080", "socks5h://h:1", "socks4://h:1"] {
            let Err(DownloadError::Refused(why)) = select(&[("ALL_PROXY", socks)]) else {
                panic!("{socks} was not refused");
            };
            assert!(why.contains("ALL_PROXY") && why.contains("SOCKS"), "{why}");
            assert!(
                !why.contains("127.0.0.1"),
                "the refusal does not repeat the value: {why}"
            );
        }
    }

    #[test]
    fn no_proxy_still_applies() {
        let proxy = select(&[
            ("HTTPS_PROXY", "http://proxy.example:3128"),
            ("NO_PROXY", "localhost, .hf.co"),
        ])
        .unwrap()
        .unwrap();
        let cdn = "https://us.aws.cdn.hf.co/x";
        let hub = "https://huggingface.co/x";
        assert!(proxy_for(Some(&proxy), cdn).is_none());
        assert!(proxy_for(Some(&proxy), hub).is_some());
        let lower = select(&[
            ("HTTPS_PROXY", "http://proxy.example:3128"),
            ("no_proxy", "huggingface.co"),
        ])
        .unwrap()
        .unwrap();
        assert!(proxy_for(Some(&lower), hub).is_none());
    }

    #[test]
    fn the_proxy_is_named_without_its_credentials() {
        let proxy = ureq::Proxy::new("http://someone:secret@proxy.example:3128").unwrap();
        assert_eq!(proxy_name(&proxy), "proxy.example:3128");
        let proxy = ureq::Proxy::new("proxy.example").unwrap();
        assert_eq!(proxy_name(&proxy), "proxy.example:80");
    }

    #[test]
    fn redirects_resolve() {
        let from = "https://huggingface.co/a/b";
        assert_eq!(
            resolve(from, "/c?d").as_deref(),
            Some("https://huggingface.co/c?d")
        );
        assert_eq!(
            resolve(from, "//x.hf.co/c").as_deref(),
            Some("https://x.hf.co/c")
        );
        assert_eq!(
            resolve(from, "https://x.hf.co/c").as_deref(),
            Some("https://x.hf.co/c")
        );
        assert_eq!(resolve(from, "c"), None);
    }

    #[test]
    fn tls_is_1_3_only_with_hybrid_key_exchange_first_and_x25519_only_after_it() {
        let provider = crypto_provider();
        assert!(!provider.cipher_suites.is_empty());
        assert!(
            provider
                .cipher_suites
                .iter()
                .all(|s| matches!(s, rustls::SupportedCipherSuite::Tls13(_)))
        );
        let groups: Vec<_> = provider.kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(
            groups,
            [
                rustls::NamedGroup::X25519MLKEM768,
                rustls::NamedGroup::X25519
            ]
        );
    }

    /// The restricted key exchange against the real hosts: the built-in voice activity model (under 1 MiB) from
    /// `huggingface.co`, redirected to its CDN. Needs the internet, so it runs only when asked:
    /// `cargo test -p earful --lib real_download -- --ignored`.
    #[test]
    #[ignore = "downloads from huggingface.co"]
    fn a_real_download_with_the_restricted_key_exchange() {
        let vad = crate::models::catalogue::Catalogue::builtin()
            .vad()
            .cloned()
            .unwrap();
        let dir = tempfile::Builder::new()
            .prefix("real-dl-")
            .tempdir()
            .unwrap();
        let partial = dir.path().join("vad.partial");
        let mut last = 0;
        download(
            &vad,
            &partial,
            &Fetch::default(),
            &Cancel::default(),
            &mut |n| last = n,
        )
        .unwrap();
        assert_eq!(last, vad.size_bytes);
    }

    #[test]
    fn a_cancel_shuts_the_agent_down_and_one_after_it_refuses_the_next() {
        let agent = agent(&Fetch::default(), None);
        let cancel = Cancel::default();
        cancel.attach(&agent).unwrap();
        cancel.cancel();
        assert!(cancel.load(Ordering::Relaxed));
        // Shut down: a clone fails new requests at once, without a network.
        let refused = agent.get("https://huggingface.co/x").call();
        assert!(
            matches!(&refused, Err(ureq::Error::Io(e)) if e.kind() == io::ErrorKind::NotConnected),
            "{refused:?}"
        );
        // A download that starts after the cancel never attaches.
        assert!(matches!(
            cancel.attach(&agent),
            Err(DownloadError::Cancelled)
        ));
    }

    #[test]
    fn content_ranges() {
        assert_eq!(content_range(Some("bytes 100-199/200")), Some((100, 200)));
        assert_eq!(content_range(Some("bytes 0-199/*")), None);
        assert_eq!(content_range(None), None);
        assert_eq!(content_range(Some("items 100-199/200")), None);
    }
}
