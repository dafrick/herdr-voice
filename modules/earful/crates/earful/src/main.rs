//! The `earful` binary: the CLI, and the service with `earful serve`.
#![forbid(unsafe_code)]

fn main() -> std::process::ExitCode {
    earful::cli::main()
}
