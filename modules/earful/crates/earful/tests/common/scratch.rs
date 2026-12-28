//! A test's own folder in TMPDIR, removed when it is dropped: when the test ends, also when it fails (#219). Shared
//! by the service tests (`common`) and the unit tests in `src/` (`crate::scratch`).

use std::ops::Deref;
use std::path::Path;

/// A new empty folder named after the test; it derefs to its path.
pub struct Scratch(tempfile::TempDir);

impl Scratch {
    /// A folder whose name starts with `name`, so a leftover names its test.
    pub fn new(name: &str) -> Scratch {
        Scratch(
            tempfile::Builder::new()
                .prefix(&format!("{name}-"))
                .tempdir()
                .unwrap(),
        )
    }
}

impl Deref for Scratch {
    type Target = Path;
    fn deref(&self) -> &Path {
        self.0.path()
    }
}

impl AsRef<Path> for Scratch {
    fn as_ref(&self) -> &Path {
        self.0.path()
    }
}
