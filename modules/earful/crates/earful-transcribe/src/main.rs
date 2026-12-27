#![deny(unsafe_code)]
//! `earful-transcribe`: the speech engine worker. The service starts it with its end of the channel as stdin; nobody
//! runs it by hand (ADR 0025). Exit 0 after `shutdown` or the end of the channel, 1 when it cannot run or the
//! service broke the protocol, 2 for a wrong command line.

use std::os::fd::AsFd;
use std::process::ExitCode;

use earful_engine_ipc::message::{IPC_VERSION, Ready, Sandbox};
use earful_transcribe::serve;

/// What it achieved (design 4); nothing yet, until the sandbox of task 3.2.
fn ready() -> Ready {
    Ready {
        version: env!("CARGO_PKG_VERSION").into(),
        ipc: IPC_VERSION,
        devices: vec![],
        sandbox: Sandbox {
            confined: vec![],
            landlock_abi: None,
        },
    }
}

fn main() -> ExitCode {
    let args: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    let result = match engine(&args) {
        Ok(mut engine) => std::io::stdin()
            .as_fd()
            .try_clone_to_owned()
            .map_err(|e| format!("its channel: {e}"))
            .and_then(|channel| serve(channel, &mut *engine, ready()).map_err(|e| e.to_string())),
        Err(Refusal {
            usage: true,
            message,
        }) => {
            eprintln!("earful-transcribe: {message}");
            return ExitCode::from(2);
        }
        Err(Refusal { message, .. }) => Err(message),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("earful-transcribe: {message}");
            ExitCode::from(1)
        }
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

/// The engine the command line asks for: a test-mode build takes `--test-script <file>`, a release build nothing and
/// runs transcribe.cpp.
#[cfg(feature = "test-mode")]
fn engine(args: &[std::ffi::OsString]) -> Result<Box<dyn earful_transcribe::Engine>, Refusal> {
    let [flag, file] = args else {
        return Err(usage("usage: earful-transcribe --test-script <file>"));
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
