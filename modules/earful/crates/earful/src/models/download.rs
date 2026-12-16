//! Downloading one model file (design 6): HTTPS through `ureq` with `rustls` (TLS 1.3 only, X25519 + ML-KEM
//! preferred, Mozilla's root store; ADR 0005) into `<file>.partial`, hashed while it arrives. A cut connection
//! resumes with a `Range` request, or starts again when the server ignores it. The caller renames the file
//! once [`download`] returns `Ok`. Blocking: run it on its own thread.

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use sha2::{Digest, Sha256};

use super::catalogue::Entry;

/// How a download behaves. [`Fetch::default`] is what the service uses; tests shorten the waits and allow plain
/// HTTP to a fixture server on the loopback address.
#[derive(Debug, Clone)]
pub struct Fetch {
    /// How many times a cut or failed transfer is tried in all.
    pub attempts: u32,
    /// The wait before the second attempt; it doubles for each later one.
    pub retry_delay: Duration,
    /// The shortest gap between two progress reports.
    pub progress_interval: Duration,
    /// Allows `http://127.0.0.1` URLs, for tests only. Every other plain HTTP URL is refused either way.
    pub allow_loopback_http: bool,
    /// How long connecting, the response head and each read may take.
    pub timeout: Duration,
}

impl Default for Fetch {
    fn default() -> Self {
        Fetch {
            attempts: 4,
            retry_delay: Duration::from_secs(1),
            progress_interval: Duration::from_millis(250),
            allow_loopback_http: false,
            timeout: Duration::from_secs(30),
        }
    }
}

/// Why a download failed.
#[derive(Debug)]
pub enum DownloadError {
    /// It was cancelled.
    Cancelled,
    /// The file arrived complete but its SHA-256 is not the catalogue's.
    Checksum,
    /// The server sent more bytes than the catalogue's size.
    TooLarge,
    /// The URL is not one Earful may fetch.
    Refused(String),
    /// The server or network failed on every attempt.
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
/// negotiated, and its key exchange groups, which put X25519MLKEM768 first.
fn crypto_provider() -> Arc<rustls::crypto::CryptoProvider> {
    let mut provider = rustls::crypto::aws_lc_rs::default_provider();
    provider
        .cipher_suites
        .retain(|suite| matches!(suite, rustls::SupportedCipherSuite::Tls13(_)));
    Arc::new(provider)
}

fn agent(fetch: &Fetch) -> ureq::Agent {
    let tls = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::Rustls)
        .root_certs(ureq::tls::RootCerts::WebPki)
        .unversioned_rustls_crypto_provider(crypto_provider())
        .build();
    let mut config = ureq::Agent::config_builder()
        .tls_config(tls)
        .https_only(!fetch.allow_loopback_http)
        .http_status_as_error(false)
        .max_redirects(5)
        .user_agent(concat!("earful/", env!("CARGO_PKG_VERSION")))
        .timeout_connect(Some(fetch.timeout))
        .timeout_recv_response(Some(fetch.timeout))
        .timeout_per_read(Some(fetch.timeout));
    if fetch.allow_loopback_http {
        config = config.proxy(None);
    }
    config.build().new_agent()
}

/// Refuses every URL but `https://…`, and `http://127.0.0.1…` when the fetch allows it.
fn check_url(url: &str, fetch: &Fetch) -> Result<(), DownloadError> {
    if url.starts_with("https://")
        || (fetch.allow_loopback_http && url.starts_with("http://127.0.0.1:"))
    {
        Ok(())
    } else {
        Err(DownloadError::Refused(format!(
            "refusing to download from {url}: only HTTPS is allowed"
        )))
    }
}

/// Hex of a digest.
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// What one attempt ended with.
enum Attempt {
    /// The whole file is in the partial file.
    Complete,
    /// The transfer broke; another attempt may resume it.
    Retry(String),
}

/// Downloads `entry` into `partial`, resuming what is already there. Calls `progress` with the bytes held so far,
/// at most once per `fetch.progress_interval` (and always at the end). On `Checksum` or `TooLarge` the partial
/// file is deleted; on other errors it is left for the caller to delete or resume.
pub fn download(
    entry: &Entry,
    partial: &Path,
    fetch: &Fetch,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64),
) -> Result<(), DownloadError> {
    check_url(&entry.url, fetch)?;
    let agent = agent(fetch);
    let mut delay = fetch.retry_delay;
    let mut last_error = String::from("no attempt was made");
    for attempt in 0..fetch.attempts.max(1) {
        if attempt > 0 {
            sleep_unless_cancelled(delay, cancel)?;
            delay = delay.saturating_mul(2);
        }
        match one_attempt(&agent, entry, partial, fetch, cancel, progress) {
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

fn hash_file(path: &Path, cancel: &AtomicBool) -> Result<String, DownloadError> {
    let mut file = File::open(path)?;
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
    Ok(hex(&hasher.finalize()))
}

/// Whether a `Content-Range` header (`bytes START-END/TOTAL`) starts at `start`.
fn range_starts_at(header: Option<&str>, start: u64) -> bool {
    header
        .and_then(|v| v.strip_prefix("bytes "))
        .and_then(|v| v.split_once('-'))
        .and_then(|(from, _)| from.trim().parse::<u64>().ok())
        == Some(start)
}

fn one_attempt(
    agent: &ureq::Agent,
    entry: &Entry,
    partial: &Path,
    fetch: &Fetch,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64),
) -> Result<Attempt, DownloadError> {
    let mut file = OpenOptions::new()
        .create(true)
        .append(false)
        .write(true)
        .truncate(false)
        .open(partial)?;
    let mut have = file.metadata()?.len();
    if have > entry.size_bytes {
        file.set_len(0)?;
        have = 0;
    }
    if have == entry.size_bytes {
        progress(have);
        return Ok(Attempt::Complete);
    }
    let mut request = agent.get(&entry.url);
    if have > 0 {
        request = request.header("Range", &format!("bytes={have}-"));
    }
    let response = match request.call() {
        Ok(response) => response,
        Err(ureq::Error::Timeout(_)) => {
            return Ok(Attempt::Retry("the server did not answer in time".into()));
        }
        Err(ureq::Error::RequireHttpsOnly(_)) => {
            return Err(DownloadError::Refused(
                "the server redirected to a plain HTTP address".into(),
            ));
        }
        Err(err) => return Ok(Attempt::Retry(err.to_string())),
    };
    let status = response.status().as_u16();
    match status {
        206 if have > 0
            && range_starts_at(
                response
                    .headers()
                    .get("content-range")
                    .and_then(|v| v.to_str().ok()),
                have,
            ) => {}
        200 => {
            // The server sends the whole file: start again.
            file.set_len(0)?;
            have = 0;
        }
        206 => {
            file.set_len(0)?;
            return Ok(Attempt::Retry(
                "the server sent the wrong part of the file".into(),
            ));
        }
        416 => {
            file.set_len(0)?;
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
    loop {
        if cancel.load(Ordering::Relaxed) {
            file.flush()?;
            return Err(DownloadError::Cancelled);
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
    fn only_https_is_fetched() {
        let fetch = Fetch::default();
        assert!(check_url("https://huggingface.co/x", &fetch).is_ok());
        assert!(check_url("http://huggingface.co/x", &fetch).is_err());
        assert!(check_url("http://127.0.0.1:80/x", &fetch).is_err());
        let test = Fetch {
            allow_loopback_http: true,
            ..Fetch::default()
        };
        assert!(check_url("http://127.0.0.1:80/x", &test).is_ok());
        assert!(check_url("http://example.com/x", &test).is_err());
        assert!(check_url("file:///etc/passwd", &test).is_err());
    }

    #[test]
    fn tls_is_1_3_only_with_hybrid_key_exchange_first() {
        let provider = crypto_provider();
        assert!(!provider.cipher_suites.is_empty());
        assert!(
            provider
                .cipher_suites
                .iter()
                .all(|s| matches!(s, rustls::SupportedCipherSuite::Tls13(_)))
        );
        assert_eq!(
            provider.kx_groups[0].name(),
            rustls::NamedGroup::X25519MLKEM768
        );
    }

    #[test]
    fn content_range() {
        assert!(range_starts_at(Some("bytes 100-199/200"), 100));
        assert!(!range_starts_at(Some("bytes 0-199/200"), 100));
        assert!(!range_starts_at(None, 100));
        assert!(!range_starts_at(Some("items 100-199/200"), 100));
    }
}
