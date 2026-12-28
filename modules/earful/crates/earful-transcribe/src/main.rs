#![deny(unsafe_code)]
#![deny(
    clippy::undocumented_unsafe_blocks,
    clippy::multiple_unsafe_ops_per_block
)]
//! `earful-transcribe`: the speech engine worker. The service starts it with its end of the channel as stdin and its
//! own pid as `--service-pid`; nobody runs it by hand (ADR 0025). It confines itself first (design 2). Exit 0 after
//! `shutdown` or the end of the channel, 1 when it cannot run, cannot confine itself or the service broke the
//! protocol, 2 for a wrong command line.

use std::os::fd::AsFd;
use std::process::ExitCode;

use earful_engine_ipc::message::{Confined, IPC_VERSION, Ready, Sandbox};
use earful_transcribe::{sandbox, seccomp, serve};

/// What it achieved (design 4); Landlock comes later (task 3.2).
fn ready() -> Ready {
    Ready {
        version: env!("CARGO_PKG_VERSION").into(),
        ipc: IPC_VERSION,
        devices: vec![],
        sandbox: Sandbox {
            confined: vec![
                Confined::Descriptors,
                Confined::Privileges,
                Confined::Dumps,
                Confined::Syscalls,
                Confined::Writes,
            ],
            landlock_abi: None,
        },
    }
}

/// Closes every descriptor above stderr, whatever leaked into the service from C libraries without close-on-exec
/// (design 2, step 2). Called once, as `main`'s first step after [`sandbox::one_thread`].
#[expect(
    unsafe_code,
    reason = "ADR 0027: the one close by number, the worker's first step, in its only thread"
)]
fn close_inherited_descriptors() -> Result<(), String> {
    // SAFETY: `close_range` closes descriptors by number behind Rust's back, so an `OwnedFd` that held one of them
    // would be closed twice. None exists: this is `main`'s first step after the one-thread check, which has dropped
    // its listing, in the process's only thread, and std's start-up keeps no descriptor above 2. Code before `main`
    // is the one gap: the C and C++ libraries the worker links (transcribe.cpp, ggml, the Vulkan loader) run static
    // constructors first. This assumes none keeps a descriptor open or starts a thread there; the thread check
    // refuses a second thread, and task 1.2 checked each worker build for both (design 4a). A new native dependency,
    // or a new release of one, is checked the same way.
    let result = unsafe { libc::close_range(3, u32::MAX, 0) };
    if result != 0 {
        return Err(format!(
            "it cannot close its inherited descriptors: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

/// The steps of design 2 that come before the command line: one thread, no inherited descriptor, a session of its
/// own.
fn confine_first() -> Result<(), String> {
    sandbox::one_thread()?;
    close_inherited_descriptors()?;
    sandbox::nothing_above_stderr()?;
    sandbox::own_session()
}

/// The rest that comes before any model, audio or driver code: tied to the service, no new privileges, no core
/// dump, an empty environment, and last the system call filter with the write filter of a CPU build (design 2a).
fn confine(service: u32) -> Result<(), String> {
    sandbox::tie_to_service(service)?;
    sandbox::no_new_privileges()?;
    sandbox::no_core_dumps()?;
    sandbox::clean_environment()?;
    seccomp::install(std::process::id(), seccomp::Writes::Refused)
}

fn main() -> ExitCode {
    if let Err(message) = confine_first() {
        eprintln!("earful-transcribe: refusing to run: {message}");
        return ExitCode::from(1);
    }
    let args: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    let result = match command(&args) {
        Ok((service, rest)) => match confine(service) {
            #[cfg(feature = "test-mode")]
            Ok(()) if rest.first().is_some_and(|arg| arg == "--self-test") => {
                return self_test(service);
            }
            Ok(()) => match engine(rest) {
                Ok(mut engine) => std::io::stdin()
                    .as_fd()
                    .try_clone_to_owned()
                    .map_err(|e| format!("its channel: {e}"))
                    .and_then(|channel| {
                        serve(channel, &mut *engine, ready()).map_err(|e| e.to_string())
                    }),
                Err(refusal) => return refused(refusal),
            },
            Err(message) => Err(format!("refusing to run: {message}")),
        },
        Err(refusal) => return refused(refusal),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("earful-transcribe: {message}");
            ExitCode::from(1)
        }
    }
}

/// The sandbox self-test (design 12): the probes' lines on stdout, then exit without reading the channel.
#[cfg(feature = "test-mode")]
fn self_test(service: u32) -> ExitCode {
    match std::io::stdin().as_fd().try_clone_to_owned() {
        Ok(channel) => {
            earful_transcribe::self_test::run(&mut std::io::stdout(), service, &channel);
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("earful-transcribe: its channel: {e}");
            ExitCode::from(1)
        }
    }
}

fn refused(refusal: Refusal) -> ExitCode {
    eprintln!("earful-transcribe: {}", refusal.message);
    ExitCode::from(if refusal.usage { 2 } else { 1 })
}

/// The service's pid, from `--service-pid <pid>` first on the command line, and the rest.
fn command(args: &[std::ffi::OsString]) -> Result<(u32, &[std::ffi::OsString]), Refusal> {
    let [flag, pid, rest @ ..] = args else {
        return Err(usage("usage: earful-transcribe --service-pid <pid> ..."));
    };
    if flag != "--service-pid" {
        return Err(usage(format!(
            "unknown argument {}",
            flag.to_string_lossy()
        )));
    }
    let pid = pid
        .to_str()
        .and_then(|pid| pid.parse::<u32>().ok())
        .filter(|&pid| pid > 0)
        .ok_or_else(|| usage(format!("not a pid: {}", pid.to_string_lossy())))?;
    Ok((pid, rest))
}

/// Why it cannot start: a wrong command line (`usage`), or a script it cannot read.
struct Refusal {
    usage: bool,
    message: String,
}

fn usage(message: impl Into<String>) -> Refusal {
    Refusal {
        usage: true,
        message: message.into(),
    }
}

/// The engine the command line asks for: a test-mode build takes `--test-script <file>` (or `--self-test`, above), a
/// release build nothing and runs transcribe.cpp.
#[cfg(feature = "test-mode")]
fn engine(args: &[std::ffi::OsString]) -> Result<Box<dyn earful_transcribe::Engine>, Refusal> {
    let [flag, file] = args else {
        return Err(usage(
            "usage: earful-transcribe --service-pid <pid> --test-script <file>",
        ));
    };
    if flag != "--test-script" {
        return Err(usage(format!(
            "unknown argument {}",
            flag.to_string_lossy()
        )));
    }
    let script =
        earful_script::Script::load(std::path::Path::new(file)).map_err(|message| Refusal {
            usage: false,
            message,
        })?;
    Ok(Box::new(earful_transcribe::script::Scripted::new(
        script.transcripts,
    )))
}

#[cfg(not(feature = "test-mode"))]
fn engine(args: &[std::ffi::OsString]) -> Result<Box<dyn earful_transcribe::Engine>, Refusal> {
    if let Some(arg) = args.first() {
        return Err(usage(format!("unknown argument {}", arg.to_string_lossy())));
    }
    Ok(Box::new(earful_transcribe::Transcribe::new()))
}
