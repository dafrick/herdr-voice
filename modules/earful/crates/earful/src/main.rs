//! The `earful` binary: the CLI, and the service with `earful serve`.
#![forbid(unsafe_code)]

fn main() -> std::process::ExitCode {
    // `serve` with the speech engine's variables starts again without them, before anything else (earful::variant).
    if let Some(code) = earful::variant::start() {
        return code;
    }
    earful::cli::main()
}
