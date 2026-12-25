//! `config.toml` (design 8, architecture §4.6): the defaults, validation with errors that name the setting, atomic
//! writes (a private temporary file in the same folder, then a rename, mode 0600) and the [`Store`] the service
//! reads its settings from. Earful is the only writer of the file; clients change it with `config.set`.
//! A missing file means the defaults.

use std::fmt;
use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use earful_proto::types::{BackendChoice, ClientsConfig, Config, ConfigPatch};
use tokio::sync::watch;

use crate::models::catalogue::Catalogue;

/// The largest config file read, so a stray large file cannot fill memory.
const MAX_CONFIG_BYTES: u64 = 1024 * 1024;

/// The most vocabulary terms (speech-transcription spec, "Vocabulary hints").
pub const MAX_VOCABULARY: usize = 100;
/// The longest vocabulary term, in characters.
pub const MAX_TERM_CHARS: usize = 80;
/// The most replacement rules.
pub const MAX_RULES: usize = 100;
/// The longest `from` of a rule, in characters.
pub const MAX_RULE_FROM_CHARS: usize = 80;
/// The longest `to` of a rule, in characters.
pub const MAX_RULE_TO_CHARS: usize = 200;
/// The recording limit's range, in seconds.
pub const LIMIT_S: std::ops::RangeInclusive<u32> = 1..=1800;
/// The idle time's range, in seconds.
pub const IDLE_EXIT_S: std::ops::RangeInclusive<u32> = 1..=86_400;
/// The allowed `clipboard_clear_s`: 0 (keep) up to a day.
pub const CLIPBOARD_CLEAR_S: std::ops::RangeInclusive<u32> = 0..=86_400;
/// The longest device name, in characters.
pub const MAX_DEVICE_CHARS: usize = 200;
/// The most allowed origins.
pub const MAX_ORIGINS: usize = 32;
/// The longest origin, in characters.
pub const MAX_ORIGIN_CHARS: usize = 200;

/// The languages Whisper knows that have an ISO 639-1 code, as whisper.cpp names them (`jw` is its name for
/// Javanese). Whisper's other languages (Hawaiian, Cantonese) have no two-letter code.
pub const LANGUAGES: &[&str] = &[
    "af", "am", "ar", "as", "az", "ba", "be", "bg", "bn", "bo", "br", "bs", "ca", "cs", "cy", "da",
    "de", "el", "en", "es", "et", "eu", "fa", "fi", "fo", "fr", "gl", "gu", "ha", "he", "hi", "hr",
    "ht", "hu", "hy", "id", "is", "it", "ja", "jw", "ka", "kk", "km", "kn", "ko", "la", "lb", "ln",
    "lo", "lt", "lv", "mg", "mi", "mk", "ml", "mn", "mr", "ms", "mt", "my", "ne", "nl", "nn", "no",
    "oc", "pa", "pl", "ps", "pt", "ro", "ru", "sa", "sd", "si", "sk", "sl", "sn", "so", "sq", "sr",
    "su", "sv", "sw", "ta", "te", "tg", "th", "tk", "tl", "tr", "tt", "uk", "ur", "uz", "vi", "yi",
    "yo", "zh",
];

/// The settings when the file sets nothing.
pub fn defaults() -> Config {
    Config {
        model: "base".into(),
        language: "auto".into(),
        vocabulary: Vec::new(),
        rules: Vec::new(),
        limit_s: 300,
        device: "system".into(),
        idle_exit_s: 600,
        clipboard_clear_s: earful_proto::types::CLIPBOARD_CLEAR_S_DEFAULT,
        backend: BackendChoice::Auto,
        clients: ClientsConfig::default(),
    }
}

/// Applies a patch: fields it sets replace the current ones.
pub fn apply(config: &mut Config, patch: ConfigPatch) {
    let ConfigPatch {
        model,
        language,
        vocabulary,
        rules,
        limit_s,
        device,
        idle_exit_s,
        clipboard_clear_s,
        backend,
        clients,
    } = patch;
    if let Some(v) = model {
        config.model = v;
    }
    if let Some(v) = language {
        config.language = v;
    }
    if let Some(v) = vocabulary {
        config.vocabulary = v;
    }
    if let Some(v) = rules {
        config.rules = v;
    }
    if let Some(v) = limit_s {
        config.limit_s = v;
    }
    if let Some(v) = device {
        config.device = v;
    }
    if let Some(v) = idle_exit_s {
        config.idle_exit_s = v;
    }
    if let Some(v) = clipboard_clear_s {
        config.clipboard_clear_s = v;
    }
    if let Some(v) = backend {
        config.backend = v;
    }
    if let Some(v) = clients.and_then(|c| c.allowed_origins) {
        config.clients.allowed_origins = v;
    }
}

/// A setting that is not valid. `field` is its path as the file and `config.set` name it (`limit_s`,
/// `vocabulary[3]`, `rules[0].from`, `clients.allowed_origins[1]`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invalid {
    /// The setting.
    pub field: String,
    /// What is wrong with it and what is allowed.
    pub message: String,
}

impl fmt::Display for Invalid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.field, self.message)
    }
}

impl std::error::Error for Invalid {}

fn invalid(field: impl Into<String>, message: impl Into<String>) -> Invalid {
    Invalid {
        field: field.into(),
        message: message.into(),
    }
}

/// Checks free text: not longer than `max` characters and free of control characters.
fn check_text(field: &str, value: &str, max: usize, empty_ok: bool) -> Result<(), Invalid> {
    if !empty_ok && value.trim().is_empty() {
        return Err(invalid(field, "must not be empty"));
    }
    let chars = value.chars().count();
    if chars > max {
        return Err(invalid(
            field,
            format!("is {chars} characters long; at most {max} are allowed"),
        ));
    }
    if value.chars().any(char::is_control) {
        return Err(invalid(field, "must not contain control characters"));
    }
    Ok(())
}

/// Checks a web origin: `http://` or `https://`, a host (DNS name, IPv4 or bracketed IPv6), an optional port
/// from 1 to 65535, nothing else.
fn check_origin(field: &str, origin: &str) -> Result<(), Invalid> {
    check_text(field, origin, MAX_ORIGIN_CHARS, false)?;
    let bad = || {
        invalid(
            field,
            format!(
                "`{origin}` is not an origin; write http:// or https://, a host and an optional port from 1 to 65535, such as `https://app.example`"
            ),
        )
    };
    let rest = origin
        .strip_prefix("https://")
        .or_else(|| origin.strip_prefix("http://"))
        .ok_or_else(bad)?;
    let (host, port) = if let Some(v6) = rest.strip_prefix('[') {
        let (addr, after) = v6.split_once(']').ok_or_else(bad)?;
        addr.parse::<std::net::Ipv6Addr>().map_err(|_| bad())?;
        let port = match after {
            "" => None,
            _ => Some(after.strip_prefix(':').ok_or_else(bad)?),
        };
        (None, port)
    } else {
        let (host, port) = match rest.split_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (rest, None),
        };
        (Some(host), port)
    };
    if let Some(host) = host {
        let labels_ok = !host.is_empty()
            && host.split('.').all(|label| {
                !label.is_empty()
                    && label.len() <= 63
                    && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
                    && !label.starts_with('-')
                    && !label.ends_with('-')
            });
        if !labels_ok {
            return Err(bad());
        }
    }
    if let Some(port) = port {
        let ok = !port.is_empty()
            && port.chars().all(|c| c.is_ascii_digit())
            && port.parse::<u16>().is_ok_and(|p| p > 0);
        if !ok {
            return Err(bad());
        }
    }
    Ok(())
}

/// The keys `config.toml` may hold, and those of its tables.
const FILE_KEYS: &[&str] = &[
    "model",
    "language",
    "vocabulary",
    "rules",
    "limit_s",
    "device",
    "idle_exit_s",
    "clipboard_clear_s",
    "backend",
    "clients",
];
const CLIENTS_KEYS: &[&str] = &["allowed_origins"];
const RULE_KEYS: &[&str] = &["from", "to"];

/// Refuses keys the file may not hold, so a typo (`limit = 60`, `[client]`) is reported instead of ignored.
fn check_keys(table: &toml::Table) -> Result<(), Invalid> {
    let unknown = |field: String, known: &[&str]| {
        invalid(
            field,
            format!(
                "is not a setting; the settings here are {}",
                known.join(", ")
            ),
        )
    };
    for (key, value) in table {
        if !FILE_KEYS.contains(&key.as_str()) {
            return Err(unknown(key.clone(), FILE_KEYS));
        }
        if key == "clients"
            && let toml::Value::Table(clients) = value
            && let Some(inner) = clients.keys().find(|k| !CLIENTS_KEYS.contains(&k.as_str()))
        {
            return Err(unknown(format!("clients.{inner}"), CLIENTS_KEYS));
        }
        if key == "rules"
            && let toml::Value::Array(rules) = value
        {
            for (i, rule) in rules.iter().enumerate() {
                if let toml::Value::Table(rule) = rule
                    && let Some(inner) = rule.keys().find(|k| !RULE_KEYS.contains(&k.as_str()))
                {
                    return Err(unknown(format!("rules[{i}].{inner}"), RULE_KEYS));
                }
            }
        }
    }
    Ok(())
}

/// Checks every setting; the first problem found is returned.
pub fn validate(config: &Config, catalogue: &Catalogue) -> Result<(), Invalid> {
    if catalogue.get(&config.model).is_none() {
        return Err(invalid(
            "model",
            format!(
                "`{}` is not a known model; choose one of {} (`earful models list`)",
                config.model,
                catalogue.ids().join(", ")
            ),
        ));
    }
    if config.language != "auto" && !LANGUAGES.contains(&config.language.as_str()) {
        return Err(invalid(
            "language",
            format!(
                "`{}` is not a language Whisper knows; use `auto` or an ISO 639-1 code such as `en` or `de`",
                config.language
            ),
        ));
    }
    if config.vocabulary.len() > MAX_VOCABULARY {
        return Err(invalid(
            "vocabulary",
            format!(
                "has {} terms; at most {MAX_VOCABULARY} are allowed",
                config.vocabulary.len()
            ),
        ));
    }
    for (i, term) in config.vocabulary.iter().enumerate() {
        check_text(&format!("vocabulary[{i}]"), term, MAX_TERM_CHARS, false)?;
    }
    if config.rules.len() > MAX_RULES {
        return Err(invalid(
            "rules",
            format!(
                "has {} rules; at most {MAX_RULES} are allowed",
                config.rules.len()
            ),
        ));
    }
    for (i, rule) in config.rules.iter().enumerate() {
        check_text(
            &format!("rules[{i}].from"),
            &rule.from,
            MAX_RULE_FROM_CHARS,
            false,
        )?;
        check_text(&format!("rules[{i}].to"), &rule.to, MAX_RULE_TO_CHARS, true)?;
    }
    if !LIMIT_S.contains(&config.limit_s) {
        return Err(invalid(
            "limit_s",
            format!(
                "is {}; it must be between {} and {} seconds",
                config.limit_s,
                LIMIT_S.start(),
                LIMIT_S.end()
            ),
        ));
    }
    check_text("device", &config.device, MAX_DEVICE_CHARS, false)?;
    if !IDLE_EXIT_S.contains(&config.idle_exit_s) {
        return Err(invalid(
            "idle_exit_s",
            format!(
                "is {}; it must be between {} and {} seconds",
                config.idle_exit_s,
                IDLE_EXIT_S.start(),
                IDLE_EXIT_S.end()
            ),
        ));
    }
    if !CLIPBOARD_CLEAR_S.contains(&config.clipboard_clear_s) {
        return Err(invalid(
            "clipboard_clear_s",
            format!(
                "is {}; it must be between {} (keep the text) and {} seconds",
                config.clipboard_clear_s,
                CLIPBOARD_CLEAR_S.start(),
                CLIPBOARD_CLEAR_S.end()
            ),
        ));
    }
    if config.backend == BackendChoice::Unknown {
        return Err(invalid(
            "backend",
            "is not a backend; use `auto`, `cpu` or `gpu`",
        ));
    }
    let origins = &config.clients.allowed_origins;
    if origins.len() > MAX_ORIGINS {
        return Err(invalid(
            "clients.allowed_origins",
            format!(
                "has {} origins; at most {MAX_ORIGINS} are allowed",
                origins.len()
            ),
        ));
    }
    for (i, origin) in origins.iter().enumerate() {
        check_origin(&format!("clients.allowed_origins[{i}]"), origin)?;
    }
    Ok(())
}

/// Why the config could not be read or written.
#[derive(Debug)]
pub enum ConfigError {
    /// A setting is not valid.
    Invalid(Invalid),
    /// The file could not be read, parsed or written.
    Io(io::Error),
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ConfigError::Invalid(err) => write!(f, "{err}"),
            ConfigError::Io(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for ConfigError {}

impl From<io::Error> for ConfigError {
    fn from(err: io::Error) -> Self {
        ConfigError::Io(err)
    }
}

/// Reads the config file over the defaults and validates it against `catalogue`.
pub fn load_with(path: &Path, catalogue: &Catalogue) -> Result<Config, ConfigError> {
    let mut config = defaults();
    let meta = match fs::metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(config),
        Err(err) => return Err(err.into()),
    };
    if meta.len() > MAX_CONFIG_BYTES {
        return Err(io::Error::other(format!("{} is larger than 1 MiB", path.display())).into());
    }
    let text = fs::read_to_string(path)?;
    let parse_error = |err: toml::de::Error| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{}: {err}", path.display()),
        )
    };
    let table: toml::Table = toml::from_str(&text).map_err(parse_error)?;
    check_keys(&table).map_err(|err| {
        ConfigError::Invalid(Invalid {
            field: err.field,
            message: format!("{} (in {})", err.message, path.display()),
        })
    })?;
    let patch: ConfigPatch = toml::Value::Table(table).try_into().map_err(parse_error)?;
    apply(&mut config, patch);
    validate(&config, catalogue).map_err(|err| {
        ConfigError::Invalid(Invalid {
            field: err.field,
            message: format!("{} (in {})", err.message, path.display()),
        })
    })?;
    Ok(config)
}

/// Reads the config file over the defaults and validates it against the built-in model catalogue.
pub fn load(path: &Path) -> Result<Config, ConfigError> {
    load_with(path, &Catalogue::builtin())
}

/// What the file starts with.
const HEADER: &str =
    "# Earful's settings. Earful writes this file; change it with `earful config set`.\n\n";

/// Writes `config` to `path` atomically: a temporary file in the same folder (mode 0600), synced, then renamed
/// over the old file, then the folder synced. The folder is made 0700 if it is missing. A reader sees the old
/// file or the new one, never a part.
pub fn save(path: &Path, config: &Config) -> io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("the config path has no folder"))?;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    let mut table = toml::Table::try_from(config).map_err(io::Error::other)?;
    // Written only when it differs from the default: Earful 0.1.0-rc.2 refuses a file with a key it does not
    // know, so a config this version saved stays readable after a downgrade unless the person changed it.
    if config.clipboard_clear_s == earful_proto::types::CLIPBOARD_CLEAR_S_DEFAULT {
        table.remove("clipboard_clear_s");
    }
    // The same for 0.1.0-rc.3, which does not know `backend`.
    if config.backend == BackendChoice::Auto {
        table.remove("backend");
    }
    let text = toml::to_string(&table).map_err(io::Error::other)?;
    let mut file = tempfile::Builder::new()
        .prefix(".config.toml.")
        .suffix(".tmp")
        .tempfile_in(dir)?;
    file.as_file()
        .set_permissions(fs::Permissions::from_mode(0o600))?;
    file.write_all(HEADER.as_bytes())?;
    file.write_all(text.as_bytes())?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|err| err.error)?;
    fs::File::open(dir)?.sync_all()
}

/// Refuses a `config.set` patch that names `clients`. An allowed origin is fully trusted: a web page from it that
/// gets the token can do whatever the token allows. So no client of the service may add one; only the config
/// file sets them, by hand or with `earful config set`, which writes the file itself.
pub fn refuse_clients(patch: &ConfigPatch) -> Result<(), Invalid> {
    match patch.clients {
        Some(_) => Err(invalid(
            "clients.allowed_origins",
            "a client cannot change it; set it in the config file or with `earful config set`, and it applies when Earful next starts",
        )),
        None => Ok(()),
    }
}

/// The service's settings: the current config, where it is stored, and who watches it. Cheap to clone. The
/// server, the model installer and (later) the session engine read the config here, so a `config.set` takes
/// effect for the next dictation without a restart.
#[derive(Debug, Clone)]
pub struct Store {
    inner: Arc<StoreInner>,
}

#[derive(Debug)]
struct StoreInner {
    config: watch::Sender<Config>,
    /// Where changes are written; `None` keeps them in memory (tests of the service shell).
    file: Option<PathBuf>,
    catalogue: Catalogue,
    /// Serialises writers, so two changes never interleave between validating and writing.
    write: Mutex<()>,
}

impl Store {
    /// A store holding `config`, writing changes to `file` when given.
    pub fn new(config: Config, file: Option<PathBuf>, catalogue: Catalogue) -> Store {
        Store {
            inner: Arc::new(StoreInner {
                config: watch::Sender::new(config),
                file,
                catalogue,
                write: Mutex::new(()),
            }),
        }
    }

    /// The current config.
    pub fn get(&self) -> Config {
        self.inner.config.borrow().clone()
    }

    /// Watches the config.
    pub fn watch(&self) -> watch::Receiver<Config> {
        self.inner.config.subscribe()
    }

    /// The model catalogue settings are checked against.
    pub fn catalogue(&self) -> &Catalogue {
        &self.inner.catalogue
    }

    /// Applies `patch`, validates the result, writes it and then publishes it. Nothing changes when the result
    /// is not valid or cannot be written. Whether a dictation is active is the caller's check.
    ///
    /// A patch that names `clients` is refused ([`refuse_clients`]). The file keeps the `clients` it holds, which
    /// may be newer than the service's (written by `earful config set` or by hand); they apply at the next start.
    pub fn set(&self, patch: ConfigPatch) -> Result<Config, ConfigError> {
        refuse_clients(&patch).map_err(ConfigError::Invalid)?;
        let _guard = self
            .inner
            .write
            .lock()
            .map_err(|_| io::Error::other("the config lock is poisoned"))?;
        let mut config = self.get();
        apply(&mut config, patch);
        validate(&config, &self.inner.catalogue).map_err(ConfigError::Invalid)?;
        if let Some(file) = &self.inner.file {
            let mut written = config.clone();
            if let Ok(on_disk) = load_with(file, &self.inner.catalogue) {
                written.clients = on_disk.clients;
            }
            save(file, &written)?;
        }
        self.inner.config.send_replace(config.clone());
        Ok(config)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use earful_proto::types::{ClientsPatch, Rule};

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cfg-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn field_of(config: &Config) -> String {
        validate(config, &Catalogue::builtin()).unwrap_err().field
    }

    #[test]
    fn missing_file_gives_defaults() {
        assert_eq!(
            load(Path::new("/nonexistent/cfg-config.toml")).unwrap(),
            defaults()
        );
    }

    #[test]
    fn defaults_are_valid() {
        validate(&defaults(), &Catalogue::builtin()).unwrap();
    }

    #[test]
    fn file_overrides_defaults() {
        let dir = temp_dir("override");
        let path = dir.join("config.toml");
        fs::write(
            &path,
            "idle_exit_s = 5\n[clients]\nallowed_origins = [\"https://app.example\"]\n",
        )
        .unwrap();
        let config = load(&path).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(config.idle_exit_s, 5);
        assert_eq!(
            config.clients.allowed_origins,
            vec!["https://app.example".to_string()]
        );
        assert_eq!(config.model, "base");
    }

    #[test]
    fn invalid_file_names_the_setting_and_the_file() {
        let dir = temp_dir("invalid-file");
        let path = dir.join("config.toml");
        fs::write(&path, "limit_s = 0\n").unwrap();
        let err = load(&path).unwrap_err();
        fs::remove_dir_all(&dir).unwrap();
        let ConfigError::Invalid(err) = err else {
            panic!("{err}")
        };
        assert_eq!(err.field, "limit_s");
        assert!(err.message.contains("config.toml"), "{}", err.message);
    }

    #[test]
    fn invalid_values_name_the_field() {
        let mut c = defaults();
        c.model = "huge".into();
        assert_eq!(field_of(&c), "model");

        let mut c = defaults();
        c.language = "english".into();
        assert_eq!(field_of(&c), "language");
        c.language = "de".into();
        validate(&c, &Catalogue::builtin()).unwrap();

        let mut c = defaults();
        c.vocabulary = (0..=MAX_VOCABULARY).map(|i| format!("term{i}")).collect();
        assert_eq!(field_of(&c), "vocabulary");
        c.vocabulary.truncate(MAX_VOCABULARY);
        validate(&c, &Catalogue::builtin()).unwrap();
        c.vocabulary[3] = "x".repeat(MAX_TERM_CHARS + 1);
        assert_eq!(field_of(&c), "vocabulary[3]");
        c.vocabulary[3] = "x".repeat(MAX_TERM_CHARS);
        validate(&c, &Catalogue::builtin()).unwrap();
        c.vocabulary[4] = "  ".into();
        assert_eq!(field_of(&c), "vocabulary[4]");
        c.vocabulary[4] = "a\u{7}b".into();
        assert_eq!(field_of(&c), "vocabulary[4]");

        let mut c = defaults();
        c.rules = vec![
            Rule {
                from: "cloud code".into(),
                to: "Claude Code".into(),
            },
            Rule {
                from: "".into(),
                to: "x".into(),
            },
        ];
        assert_eq!(field_of(&c), "rules[1].from");
        c.rules[1] = Rule {
            from: "drop me".into(),
            to: "".into(),
        };
        validate(&c, &Catalogue::builtin()).unwrap();
        c.rules[1].to = "line\nbreak".into();
        assert_eq!(field_of(&c), "rules[1].to");

        let mut c = defaults();
        c.limit_s = 0;
        assert_eq!(field_of(&c), "limit_s");
        c.limit_s = *LIMIT_S.end() + 1;
        assert_eq!(field_of(&c), "limit_s");

        let mut c = defaults();
        c.idle_exit_s = 0;
        assert_eq!(field_of(&c), "idle_exit_s");

        let mut c = defaults();
        c.device = "".into();
        assert_eq!(field_of(&c), "device");

        let mut c = defaults();
        for bad in [
            "*",
            "app.example",
            "https://app.example/path",
            "null",
            "https://",
            "http://:",
            "http://..",
            "http://a..b",
            "http://a:99999",
            "http://a:0",
            "http://a:",
            "http://a:80x",
            "https://-a.example",
            "https://[::1",
            "https://[nope]:1",
            "https://[::1]x",
            "ftp://app.example",
        ] {
            c.clients.allowed_origins = vec!["https://ok.example:8443".into(), bad.into()];
            assert_eq!(field_of(&c), "clients.allowed_origins[1]", "{bad}");
        }
        c.clients.allowed_origins = vec!["http://127.0.0.1:3000".into(), "https://[::1]:1".into()];
        validate(&c, &Catalogue::builtin()).unwrap();
    }

    #[test]
    fn the_backend_is_auto_cpu_or_gpu() {
        let dir = temp_dir("backend");
        let path = dir.join("config.toml");
        fs::write(&path, "backend = \"cpu\"\n").unwrap();
        assert_eq!(load(&path).unwrap().backend, BackendChoice::Cpu);
        fs::write(&path, "backend = \"fast\"\n").unwrap();
        match load(&path) {
            Err(ConfigError::Invalid(err)) => {
                assert_eq!(err.field, "backend");
                assert!(
                    err.message.contains("`auto`, `cpu` or `gpu`"),
                    "{}",
                    err.message
                );
            }
            other => panic!("{other:?}"),
        }
        fs::remove_dir_all(&dir).unwrap();
        let mut c = defaults();
        c.backend = BackendChoice::Unknown;
        assert_eq!(field_of(&c), "backend");
    }

    #[test]
    fn the_backend_is_saved_only_when_not_auto_so_0_1_0_rc_3_can_still_read_the_file() {
        let dir = temp_dir("rc3");
        let path = dir.join("earful").join("config.toml");
        let mut config = defaults();
        save(&path, &config).unwrap();
        assert!(!fs::read_to_string(&path).unwrap().contains("backend"));
        config.backend = BackendChoice::Gpu;
        save(&path, &config).unwrap();
        assert!(
            fs::read_to_string(&path)
                .unwrap()
                .contains("backend = \"gpu\"")
        );
        assert_eq!(load(&path).unwrap(), config);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn unknown_keys_in_the_file_are_named() {
        let dir = temp_dir("unknown-keys");
        let path = dir.join("config.toml");
        for (text, field) in [
            ("limit = 60\n", "limit"),
            ("[client]\nallowed_origins = []\n", "client"),
            ("[clients]\nallowed_origin = []\n", "clients.allowed_origin"),
            ("rules = [{from = \"a\", too = \"b\"}]\n", "rules[0].too"),
        ] {
            fs::write(&path, text).unwrap();
            match load(&path) {
                Err(ConfigError::Invalid(err)) => assert_eq!(err.field, field, "{text}"),
                other => panic!("{text}: {other:?}"),
            }
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_clear_delay_is_saved_only_when_changed_so_0_1_0_rc_2_can_still_read_the_file() {
        // rc.2 refuses a key it does not know ("is not a setting"); it reads this version's file unless the person
        // set a delay of their own.
        let dir = temp_dir("rc2");
        let path = dir.join("earful").join("config.toml");
        let mut config = defaults();
        config.limit_s = 90;
        save(&path, &config).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains("clipboard_clear_s"), "{text}");
        assert_eq!(load(&path).unwrap(), config);
        config.clipboard_clear_s = 0;
        save(&path, &config).unwrap();
        assert!(
            fs::read_to_string(&path)
                .unwrap()
                .contains("clipboard_clear_s = 0")
        );
        assert_eq!(load(&path).unwrap(), config);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn save_is_private_and_round_trips() {
        let dir = temp_dir("save");
        let path = dir.join("earful").join("config.toml");
        let mut config = defaults();
        config.vocabulary = vec!["PostgreSQL".into(), "Kubernetes".into()];
        config.rules = vec![Rule {
            from: "cloud code".into(),
            to: "Claude Code".into(),
        }];
        config.clients.allowed_origins = vec!["https://app.example".into()];
        save(&path, &config).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(path.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert_eq!(load(&path).unwrap(), config);
        // Overwriting leaves no temporary file behind.
        config.limit_s = 60;
        save(&path, &config).unwrap();
        let names: Vec<_> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names, vec![std::ffi::OsString::from("config.toml")]);
        assert_eq!(load(&path).unwrap().limit_s, 60);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn store_rejects_invalid_patches_and_keeps_the_file() {
        let dir = temp_dir("store");
        let path = dir.join("config.toml");
        let store = Store::new(defaults(), Some(path.clone()), Catalogue::builtin());
        let mut rx = store.watch();
        rx.mark_unchanged();
        let err = store
            .set(ConfigPatch {
                limit_s: Some(0),
                ..ConfigPatch::default()
            })
            .unwrap_err();
        assert!(matches!(err, ConfigError::Invalid(ref i) if i.field == "limit_s"));
        assert!(!path.exists());
        assert!(!rx.has_changed().unwrap());
        assert_eq!(store.get(), defaults());

        // Who may connect is not the service's to change.
        let err = store
            .set(ConfigPatch {
                clients: Some(ClientsPatch {
                    allowed_origins: Some(vec!["https://app.example".into()]),
                }),
                ..ConfigPatch::default()
            })
            .unwrap_err();
        assert!(matches!(err, ConfigError::Invalid(ref i) if i.field == "clients.allowed_origins"));
        assert!(!path.exists());
        assert!(!rx.has_changed().unwrap());

        let config = store
            .set(ConfigPatch {
                language: Some("de".into()),
                ..ConfigPatch::default()
            })
            .unwrap();
        assert_eq!(config.language, "de");
        assert_eq!(config.model, "base");
        assert!(rx.has_changed().unwrap());
        assert_eq!(load(&path).unwrap(), config);

        // Origins in the file stay there, and are not the service's until it starts again.
        let mut edited = load(&path).unwrap();
        edited.clients.allowed_origins = vec!["https://app.example".into()];
        save(&path, &edited).unwrap();
        let config = store
            .set(ConfigPatch {
                limit_s: Some(60),
                ..ConfigPatch::default()
            })
            .unwrap();
        assert!(config.clients.allowed_origins.is_empty());
        let on_disk = load(&path).unwrap();
        assert_eq!(on_disk.limit_s, 60);
        assert_eq!(on_disk.clients.allowed_origins, ["https://app.example"]);

        // A file that does not read as valid is written over with the service's settings, its origins included.
        fs::write(
            &path,
            "limit_s = \"long\"\n[clients]\nallowed_origins = [\"https://app.example\"]\n",
        )
        .unwrap();
        store
            .set(ConfigPatch {
                limit_s: Some(90),
                ..ConfigPatch::default()
            })
            .unwrap();
        let on_disk = load(&path).unwrap();
        assert_eq!(on_disk.limit_s, 90);
        assert!(on_disk.clients.allowed_origins.is_empty());
        fs::remove_dir_all(&dir).unwrap();
    }
}
