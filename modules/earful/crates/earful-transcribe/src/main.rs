#![deny(unsafe_code)]
#![deny(
    clippy::undocumented_unsafe_blocks,
    clippy::multiple_unsafe_ops_per_block
)]
//! `earful-transcribe`: the speech engine worker. The service starts it with its end of the channel as stdin, its
//! own pid as `--service-pid` and the models folder as `--models`; nobody runs it by hand (ADR 0025). It confines
//! itself first (design 2). Exit 0 after `shutdown` or the end of the channel, 1 when it cannot run, cannot confine
//! itself or the service broke the protocol, 2 for a wrong command line.

use std::ffi::OsString;
use std::os::fd::AsFd;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use std::io::Write;

use earful_engine_ipc::FromWorker;
use earful_engine_ipc::message::{Confined, IPC_VERSION, Ready, Sandbox};
use earful_transcribe::landlock_rules::{self, Achieved};
use earful_transcribe::{sandbox, seccomp, serve};

/// What it achieved (design 4): the steps every kernel has, and Landlock as the kernel enforced it.
fn ready(landlock: Achieved) -> Ready {
    let mut confined = vec![Confined::Descriptors, Confined::Privileges, Confined::Dumps];
    confined.extend(landlock.confined);
    confined.extend([Confined::Syscalls, Confined::Writes]);
    Ready {
        version: env!("CARGO_PKG_VERSION").into(),
        ipc: IPC_VERSION,
        devices: vec![],
        sandbox: Sandbox {
            confined,
            landlock_abi: landlock.abi,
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
/// dump, an empty environment, Landlock while it still has one thread (design 2 step 6, design 4), and last the
/// system call filter with the write filter of a CPU build (design 2a).
fn confine(command: &Command) -> Result<Achieved, String> {
    sandbox::tie_to_service(command.service)?;
    sandbox::no_new_privileges()?;
    sandbox::no_core_dumps()?;
    sandbox::clean_environment()?;
    let also_read = command.script_folder();
    let landlock = landlock_rules::apply(
        &command.models,
        also_read.as_slice(),
        command.landlock_cap,
        sandbox::threads_in(Path::new("/proc/self/task")),
    )?;
    seccomp::install(std::process::id(), seccomp::Writes::Refused)?;
    Ok(landlock)
}

fn main() -> ExitCode {
    if let Err(message) = confine_first() {
        eprintln!("earful-transcribe: refusing to run: {message}");
        return ExitCode::from(1);
    }
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let result = match command(&args) {
        Ok(command) => match confine(&command) {
            #[cfg(feature = "test-mode")]
            Ok(_) if command.engine == Engine::SelfTest => {
                return self_test(command.service, &command.models);
            }
            Ok(landlock) if command.engine == Engine::Report => return report(landlock),
            Ok(landlock) => match engine(&command.engine) {
                Ok(mut engine) => std::io::stdin()
                    .as_fd()
                    .try_clone_to_owned()
                    .map_err(|e| format!("its channel: {e}"))
                    .and_then(|channel| {
                        serve(channel, &mut *engine, ready(landlock)).map_err(|e| e.to_string())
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
fn self_test(service: u32, models: &Path) -> ExitCode {
    match std::io::stdin().as_fd().try_clone_to_owned() {
        Ok(channel) => {
            earful_transcribe::self_test::run(&mut std::io::stdout(), service, &channel, models);
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("earful-transcribe: its channel: {e}");
            ExitCode::from(1)
        }
    }
}

/// The report-only mode (design 13): the `ready` it would send, on stdout, then exit, never reading the channel.
fn report(landlock: Achieved) -> ExitCode {
    let body = FromWorker::Ready(ready(landlock)).to_body();
    let mut out = std::io::stdout().lock();
    match out.write_all(&body).and_then(|()| out.write_all(b"\n")) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("earful-transcribe: writing its report: {e}");
            ExitCode::from(1)
        }
    }
}

fn refused(refusal: Refusal) -> ExitCode {
    eprintln!("earful-transcribe: {}", refusal.message);
    ExitCode::from(if refusal.usage { 2 } else { 1 })
}

/// The command line, read whole before any step that needs it: `--service-pid <pid>` first, `--models <folder>`,
/// then in a test-mode build `--landlock-abi <n>` (at most that ABI, design 4) if given, and the engine's arguments.
struct Command {
    service: u32,
    models: PathBuf,
    landlock_cap: Option<u32>,
    engine: Engine,
}

/// What it runs: transcribe.cpp, or in a test-mode build the test script or the self-test; or only its report.
#[derive(Debug, PartialEq, Eq)]
enum Engine {
    Report,
    #[cfg(not(feature = "test-mode"))]
    Transcribe,
    #[cfg(feature = "test-mode")]
    Script(PathBuf),
    #[cfg(feature = "test-mode")]
    SelfTest,
}

impl Command {
    /// What it reads besides the models: the test script's folder, which holds its gates.
    fn script_folder(&self) -> Vec<&Path> {
        match &self.engine {
            #[cfg(feature = "test-mode")]
            Engine::Script(file) => file.parent().into_iter().collect(),
            _ => vec![],
        }
    }
}

const USAGE: &str = if cfg!(feature = "test-mode") {
    concat!(
        "usage: earful-transcribe --service-pid <pid> --models <folder> [--landlock-abi <n>] ",
        "(--test-script <file> | --self-test | --report)"
    )
} else {
    "usage: earful-transcribe --service-pid <pid> --models <folder> [--report]"
};

fn unknown(arg: &OsString) -> Refusal {
    usage(format!("unknown argument {}", arg.to_string_lossy()))
}

fn command(args: &[OsString]) -> Result<Command, Refusal> {
    let [flag, pid, models_flag, models, rest @ ..] = args else {
        return Err(usage(USAGE));
    };
    if flag != "--service-pid" {
        return Err(unknown(flag));
    }
    let service = pid
        .to_str()
        .and_then(|pid| pid.parse::<u32>().ok())
        .filter(|&pid| pid > 0)
        .ok_or_else(|| usage(format!("not a pid: {}", pid.to_string_lossy())))?;
    if models_flag != "--models" {
        return Err(unknown(models_flag));
    }
    let (landlock_cap, rest) = landlock_cap(rest)?;
    Ok(Command {
        service,
        models: PathBuf::from(models),
        landlock_cap,
        engine: engine_args(rest)?,
    })
}

#[cfg(feature = "test-mode")]
fn landlock_cap(args: &[OsString]) -> Result<(Option<u32>, &[OsString]), Refusal> {
    match args {
        [flag, cap, rest @ ..] if flag == "--landlock-abi" => {
            let cap = cap
                .to_str()
                .and_then(|cap| cap.parse::<u32>().ok())
                .ok_or_else(|| usage(format!("not an ABI: {}", cap.to_string_lossy())))?;
            Ok((Some(cap), rest))
        }
        _ => Ok((None, args)),
    }
}

#[cfg(not(feature = "test-mode"))]
fn landlock_cap(args: &[OsString]) -> Result<(Option<u32>, &[OsString]), Refusal> {
    Ok((None, args))
}

#[cfg(feature = "test-mode")]
fn engine_args(args: &[OsString]) -> Result<Engine, Refusal> {
    match args {
        [flag] if flag == "--self-test" => Ok(Engine::SelfTest),
        [flag] if flag == "--report" => Ok(Engine::Report),
        [flag, file] if flag == "--test-script" => script_file(Path::new(file)).map(Engine::Script),
        [arg, ..] => Err(unknown(arg)),
        [] => Err(usage(USAGE)),
    }
}

/// The test script, in its folder as the kernel resolves it. That folder is one Landlock lets the worker read, so it
/// must be a folder of its own: an absolute path (a relative one would be the worker's working folder, `/`) whose
/// folder, through `..` and links, is not the root.
#[cfg(feature = "test-mode")]
fn script_file(file: &Path) -> Result<PathBuf, Refusal> {
    let refuse = || {
        usage(format!(
            "the test script must be an absolute path in a folder of its own: {}",
            file.display()
        ))
    };
    let (Some(folder), Some(name)) = (file.parent(), file.file_name()) else {
        return Err(refuse());
    };
    if !file.is_absolute() {
        return Err(refuse());
    }
    let folder = folder.canonicalize().map_err(|e| Refusal {
        usage: false,
        message: format!(
            "it cannot find the test script's folder {}: {e}",
            folder.display()
        ),
    })?;
    if folder == Path::new("/") {
        return Err(refuse());
    }
    Ok(folder.join(name))
}

#[cfg(not(feature = "test-mode"))]
fn engine_args(args: &[OsString]) -> Result<Engine, Refusal> {
    match args {
        [] => Ok(Engine::Transcribe),
        [flag] if flag == "--report" => Ok(Engine::Report),
        [arg, ..] => Err(unknown(arg)),
    }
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

/// The engine the command line asked for: in a test-mode build the test script's, read now, inside Landlock (its
/// folder is one the worker may read); in a release build transcribe.cpp.
#[cfg(feature = "test-mode")]
fn engine(engine: &Engine) -> Result<Box<dyn earful_transcribe::Engine>, Refusal> {
    let Engine::Script(file) = engine else {
        return Err(usage(USAGE));
    };
    let script = earful_script::Script::load(file).map_err(|message| Refusal {
        usage: false,
        message,
    })?;
    let channel = std::io::stdin()
        .as_fd()
        .try_clone_to_owned()
        .map_err(|e| Refusal {
            usage: false,
            message: format!("its channel: {e}"),
        })?;
    let mut faults =
        earful_transcribe::script::Faults::new(&script.worker, std::fs::File::from(channel));
    // The start's faults and the slow start come before `ready`, which `serve` sends.
    faults.at(earful_script::WorkerStep::Start);
    earful_transcribe::script::start_gate(&script.worker);
    Ok(Box::new(earful_transcribe::script::Scripted::new(
        script.transcripts,
        faults,
    )))
}

#[cfg(not(feature = "test-mode"))]
fn engine(_: &Engine) -> Result<Box<dyn earful_transcribe::Engine>, Refusal> {
    Ok(Box::new(earful_transcribe::Transcribe::new()))
}
