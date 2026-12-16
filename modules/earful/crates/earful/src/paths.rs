//! Where Earful keeps its files (`docs/architecture.md` §4.6). Every path comes from the XDG variables, so tests
//! and `.dev/` runs never touch the person's real folders.

use std::env;
use std::path::PathBuf;

/// The folders Earful uses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Paths {
    /// `$XDG_RUNTIME_DIR/earful`: connection file, lock and last result (0700).
    pub runtime_dir: PathBuf,
    /// `$XDG_CONFIG_HOME/earful/config.toml`.
    pub config_file: PathBuf,
    /// `$XDG_DATA_HOME/earful/models/`: the Whisper models.
    pub models_dir: PathBuf,
}

/// Why the paths could not be worked out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PathsError {
    /// `XDG_RUNTIME_DIR` is unset or not absolute.
    NoRuntimeDir,
    /// Neither `XDG_CONFIG_HOME` nor `HOME` is set to an absolute path.
    NoConfigDir,
    /// Neither `XDG_DATA_HOME` nor `HOME` is set to an absolute path.
    NoDataDir,
}

impl std::fmt::Display for PathsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PathsError::NoRuntimeDir => write!(f, "XDG_RUNTIME_DIR is not set to an absolute path"),
            PathsError::NoConfigDir => write!(
                f,
                "neither XDG_CONFIG_HOME nor HOME is set to an absolute path"
            ),
            PathsError::NoDataDir => write!(
                f,
                "neither XDG_DATA_HOME nor HOME is set to an absolute path"
            ),
        }
    }
}

impl std::error::Error for PathsError {}

fn absolute_var(name: &str) -> Option<PathBuf> {
    let value = PathBuf::from(env::var_os(name)?);
    value.is_absolute().then_some(value)
}

impl Paths {
    /// The paths from the environment. XDG says to ignore relative values, so they count as unset.
    pub fn from_env() -> Result<Paths, PathsError> {
        let runtime = absolute_var("XDG_RUNTIME_DIR").ok_or(PathsError::NoRuntimeDir)?;
        let config = absolute_var("XDG_CONFIG_HOME")
            .or_else(|| absolute_var("HOME").map(|home| home.join(".config")))
            .ok_or(PathsError::NoConfigDir)?;
        let data = absolute_var("XDG_DATA_HOME")
            .or_else(|| absolute_var("HOME").map(|home| home.join(".local").join("share")))
            .ok_or(PathsError::NoDataDir)?;
        Ok(Paths {
            runtime_dir: runtime.join("earful"),
            config_file: config.join("earful").join("config.toml"),
            models_dir: data.join("earful").join("models"),
        })
    }

    /// `connection.json` in the runtime folder.
    pub fn connection_file(&self) -> PathBuf {
        self.runtime_dir.join(crate::runtime::CONNECTION_FILE)
    }

    /// `last.json` in the runtime folder.
    pub fn last_file(&self) -> PathBuf {
        self.runtime_dir.join(crate::session::LAST_FILE)
    }

    /// `earful.lock` in the runtime folder.
    pub fn lock_file(&self) -> PathBuf {
        self.runtime_dir.join(crate::runtime::LOCK_FILE)
    }
}
