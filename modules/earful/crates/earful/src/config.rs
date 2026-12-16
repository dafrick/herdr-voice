//! Reading `config.toml`. The service shell needs only `idle_exit_s` and `clients.allowed_origins`; validation,
//! `config.set` and atomic writes come with task 3.1. A missing file means the defaults.

use std::fs;
use std::io;
use std::path::Path;

use earful_proto::types::{ClientsConfig, Config, ConfigPatch};

/// The largest config file read, so a stray large file cannot fill memory.
const MAX_CONFIG_BYTES: u64 = 1024 * 1024;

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
    if let Some(v) = clients.and_then(|c| c.allowed_origins) {
        config.clients.allowed_origins = v;
    }
}

/// Reads the config file over the defaults.
pub fn load(path: &Path) -> io::Result<Config> {
    let mut config = defaults();
    let meta = match fs::metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(config),
        Err(err) => return Err(err),
    };
    if meta.len() > MAX_CONFIG_BYTES {
        return Err(io::Error::other(format!(
            "{} is larger than 1 MiB",
            path.display()
        )));
    }
    let text = fs::read_to_string(path)?;
    let patch: ConfigPatch = toml::from_str(&text).map_err(|err| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{}: {err}", path.display()),
        )
    })?;
    apply(&mut config, patch);
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_file_gives_defaults() {
        assert_eq!(
            load(Path::new("/nonexistent/svc-config.toml")).unwrap(),
            defaults()
        );
    }

    #[test]
    fn file_overrides_defaults() {
        let path = std::env::temp_dir().join(format!("svc-config-{}.toml", std::process::id()));
        fs::write(
            &path,
            "idle_exit_s = 5\n[clients]\nallowed_origins = [\"https://app.example\"]\n",
        )
        .unwrap();
        let config = load(&path).unwrap();
        fs::remove_file(&path).unwrap();
        assert_eq!(config.idle_exit_s, 5);
        assert_eq!(
            config.clients.allowed_origins,
            vec!["https://app.example".to_string()]
        );
        assert_eq!(config.model, "base");
    }
}
