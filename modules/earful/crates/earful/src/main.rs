//! The `earful` binary: the CLI, and the service with `earful serve`.
#![forbid(unsafe_code)]

fn main() -> std::process::ExitCode {
    // A release picks its CPU or Vulkan build before anything else (earful::variant).
    if let Some(code) = earful::variant::start() {
        return code;
    }
    earful::cli::main()
}
