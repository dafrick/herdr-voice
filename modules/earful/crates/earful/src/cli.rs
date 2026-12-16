//! The `earful` command (ADR 0004, architecture §4.2): noun-verb subcommands that are clients of the service's
//! WebSocket. It never prompts. Exit codes: 0 success, 1 error, 2 usage error.

mod settings;

use std::process::ExitCode;
use std::time::Duration;

use clap::error::ErrorKind;
use clap::{Parser, Subcommand};
use earful_proto::PROTOCOL_VERSION;
use earful_proto::errors::ErrorCode;
use earful_proto::rpc::{DictationStatus, ServiceStop};
use earful_proto::types::{Empty, ServiceStopParams, State};
use serde_json::json;

use crate::client::{self, Client, ClientError, StartError};
use crate::jsonrpc::RpcError;
use crate::output::{Failure, Format, Output};
use crate::paths::Paths;
use crate::runtime::DirError;
use crate::serve;

/// Earful: local dictation with Whisper. A background service that clients reach over a local WebSocket; this
/// command is one of its clients.
#[derive(Debug, Parser)]
#[command(
    name = "earful",
    version,
    after_help = "Examples:\n  earful status\n  earful models install base\n  earful config set language=de\n  earful service connect --json\n  earful version --json\n\nExit codes: 0 success, 1 error, 2 usage error."
)]
struct Cli {
    /// Print JSON (the stable format for scripts).
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Show whether the service runs and its active dictations; never starts it.
    #[command(after_help = "Examples:\n  earful status\n  earful status --json")]
    Status,
    /// Print Earful's version and protocol version; never starts the service.
    #[command(after_help = "Examples:\n  earful version\n  earful version --json")]
    Version,
    /// Manage the background service.
    #[command(
        subcommand,
        after_help = "Examples:\n  earful service connect --json\n  earful service stop --now"
    )]
    Service(ServiceCommand),
    /// Read and change the settings.
    #[command(
        subcommand,
        after_help = "Examples:\n  earful config get\n  earful config set language=de limit_s=120"
    )]
    Config(settings::ConfigCommand),
    /// List, install and remove Whisper models.
    #[command(
        subcommand,
        after_help = "Examples:\n  earful models list\n  earful models install base --wait"
    )]
    Models(settings::ModelsCommand),
    /// Run the service in the foreground. Clients start it on their own; run this only to watch it.
    #[command(after_help = "Examples:\n  earful serve\n  earful serve --detach")]
    Serve {
        /// Leave the terminal's session first, so the service has no controlling terminal. Clients that start
        /// the service pass it.
        #[arg(long)]
        detach: bool,
    },
}

#[derive(Debug, Subcommand)]
enum ServiceCommand {
    /// Print the WebSocket address and token, starting the service if it is not running.
    #[command(after_help = "Examples:\n  earful service connect\n  earful service connect --json")]
    Connect,
    /// Stop the service once active dictations finish; with --now, cancel them and stop at once.
    #[command(after_help = "Examples:\n  earful service stop\n  earful service stop --now --json")]
    Stop {
        /// Cancel active dictations and stop at once.
        #[arg(long)]
        now: bool,
    },
}

/// Runs the CLI with the process's arguments.
pub fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    let json = args
        .iter()
        .skip(1)
        .take_while(|a| *a != "--")
        .any(|a| a == "--json");
    let cli = match Cli::try_parse_from(&args) {
        Ok(cli) => cli,
        Err(err)
            if matches!(
                err.kind(),
                ErrorKind::DisplayHelp | ErrorKind::DisplayVersion
            ) =>
        {
            let _ = err.print();
            return ExitCode::SUCCESS;
        }
        Err(err) => {
            let rendered = err.render().to_string();
            let message = rendered
                .lines()
                .next()
                .unwrap_or("usage error")
                .trim_start_matches("error: ")
                .to_string();
            let failure = Failure {
                code: "usage".into(),
                message,
                hint: "Run `earful --help` for the commands and flags.".into(),
                exit: 2,
            };
            failure.print(Format::detect(json));
            return ExitCode::from(2);
        }
    };
    let format = Format::detect(cli.json);
    match run(cli.command) {
        Ok(output) => {
            output.print(format);
            ExitCode::SUCCESS
        }
        Err(failure) => {
            failure.print(format);
            ExitCode::from(failure.exit)
        }
    }
}

fn paths() -> Result<Paths, Failure> {
    Paths::from_env().map_err(|err| {
        Failure::new("no_runtime_dir", format!("Earful cannot find its folders: {err}"), "Set XDG_RUNTIME_DIR (and HOME or XDG_CONFIG_HOME) to absolute paths; a desktop session sets them.")
    })
}

fn runtime() -> Result<tokio::runtime::Runtime, Failure> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|err| Failure::new("internal", format!("Cannot start: {err}"), "Try again."))
}

/// A refusal from the service as a structured error. Protocol mismatches say which side to update (ADR 0010).
fn rpc_failure(error: RpcError) -> Failure {
    let data = error.error_data();
    let code = data.as_ref().map_or_else(
        || "service_error".to_string(),
        |d| d.code.name().to_string(),
    );
    let message = data
        .as_ref()
        .and_then(|d| d.detail.clone())
        .unwrap_or_else(|| error.message.clone());
    let hint = match data.map(|d| d.code) {
        Some(ErrorCode::ProtocolTooOld) => {
            "The running Earful is older than this client: update Earful, or stop it with `earful service stop` from that version."
        }
        Some(ErrorCode::ProtocolTooNew) => {
            "The running Earful is newer than this client: update this `earful` command (or the client that runs it)."
        }
        _ => "Run `earful status` to see what the service is doing.",
    };
    Failure::new(&code, message, hint)
}

fn service_failure(err: ClientError) -> Failure {
    match err {
        ClientError::Connection(why) => Failure::new(
            "connection_lost",
            format!("Lost the connection to the service: {why}"),
            "Run the command again.",
        ),
        ClientError::Rpc(error) => rpc_failure(error),
    }
}

/// The runtime folder cannot be used.
fn dir_failure(err: DirError) -> Failure {
    match err {
        DirError::NoRuntimeDir(_) => Failure::new(
            "no_runtime_dir",
            format!("Earful cannot use its runtime folder: {err}"),
            "Set XDG_RUNTIME_DIR to an existing folder of yours; a desktop session sets it.",
        ),
        DirError::NotPrivate(_) | DirError::NotOwned(_) => Failure::new(
            "runtime_dir_unsafe",
            format!("Earful refuses its runtime folder: {err}"),
            "Remove the folder, or make it yours with mode 0700 (`chmod 700`), then try again.",
        ),
        DirError::Io(_) => Failure::new(
            "runtime_dir_unusable",
            format!("Earful cannot use its runtime folder: {err}"),
            "Check that XDG_RUNTIME_DIR is a folder you own and can write to.",
        ),
    }
}

fn start_failure(err: StartError) -> Failure {
    match err {
        StartError::Dir(err) => dir_failure(err),
        StartError::Rpc(error) => rpc_failure(error),
        StartError::Spawn(why) => Failure::new(
            "start_failed",
            format!("Cannot start the service: {why}"),
            "Run `earful serve` to see why it fails.",
        ),
        StartError::Timeout => Failure::new(
            "start_failed",
            "The service did not start within 2 seconds",
            "Run `earful serve` to see why it fails.",
        ),
    }
}

fn run(command: Option<Command>) -> Result<Output, Failure> {
    match command {
        None => home(),
        Some(Command::Version) => Ok(version()),
        Some(Command::Status) => status(),
        Some(Command::Serve { detach }) => run_serve(detach),
        Some(Command::Service(ServiceCommand::Connect)) => connect(),
        Some(Command::Service(ServiceCommand::Stop { now })) => stop(now),
        Some(Command::Config(command)) => settings::config(command),
        Some(Command::Models(command)) => settings::models(command),
    }
}

fn version() -> Output {
    let version = env!("CARGO_PKG_VERSION");
    Output::new(
        json!({"version": version, "protocol": PROTOCOL_VERSION}),
        format!("earful {version}\nprotocol {PROTOCOL_VERSION}"),
    )
    .next(&["earful status"])
}

/// The running service's state, if one answers.
fn running_state(paths: &Paths) -> Result<Option<(Client, State)>, Failure> {
    runtime()?.block_on(async {
        let Some(mut client) = client::connect_running(paths).await.map_err(rpc_failure)? else {
            return Ok(None);
        };
        let state = client
            .call::<DictationStatus>(&Empty {})
            .await
            .map_err(service_failure)?;
        Ok(Some((client, state)))
    })
}

fn describe(state: &State) -> String {
    if state.sessions.is_empty() {
        return "No active dictation.".into();
    }
    let mut out = format!("{} active dictation(s):", state.sessions.len());
    for session in &state.sessions {
        let state = serde_json::to_value(session.state)
            .ok()
            .and_then(|v| v.as_str().map(String::from));
        out.push_str(&format!(
            "\n  {} {} by {}, to {}",
            session.id,
            state.unwrap_or_default(),
            session.owner,
            session.target_label
        ));
    }
    out
}

fn status_output(paths: &Paths) -> Result<(Output, bool), Failure> {
    Ok(match running_state(paths)? {
        None => (
            Output::new(
                json!({"running": false}),
                "Earful is not running. Clients start it when they need it.",
            ),
            false,
        ),
        Some((client, state)) => {
            let data = json!({
                "running": true,
                "pid": client.info.pid,
                "service_version": client.hello.service_version,
                "protocol": client.hello.protocol,
                "state": state,
            });
            let text = format!(
                "Earful {} is running (pid {}, protocol {}).\n{}",
                client.hello.service_version,
                client.info.pid,
                client.hello.protocol,
                describe(&state)
            );
            (Output::new(data, text), true)
        }
    })
}

fn status() -> Result<Output, Failure> {
    let (output, running) = status_output(&paths()?)?;
    Ok(if running {
        output.next(&["earful service stop", "earful service connect --json"])
    } else {
        output.next(&["earful service connect", "earful version"])
    })
}

/// The home view of a bare `earful`: status and a few next commands. Never starts the service.
fn home() -> Result<Output, Failure> {
    let (mut output, running) = status_output(&paths()?)?;
    output.text = format!("Earful: local dictation with Whisper.\n{}", output.text);
    Ok(if running {
        output.next(&["earful status", "earful service stop", "earful --help"])
    } else {
        output.next(&["earful service connect", "earful version", "earful --help"])
    })
}

fn connect() -> Result<Output, Failure> {
    let paths = paths()?;
    let client = runtime()?
        .block_on(client::connect_or_start(&paths))
        .map_err(start_failure)?;
    let info = &client.info;
    Ok(Output::new(
        json!({"url": info.url, "token": info.token}),
        format!("url: {}\ntoken: {}", info.url, info.token),
    )
    .next(&["earful status", "earful service stop"]))
}

fn stop(now: bool) -> Result<Output, Failure> {
    let paths = paths()?;
    let not_running = || {
        Output::new(json!({"running": false}), "Earful is not running.").next(&["earful status"])
    };
    runtime()?.block_on(async {
        let Some(mut client) = client::connect_running(&paths).await.map_err(rpc_failure)? else {
            return Ok(not_running());
        };
        client
            .call::<ServiceStop>(&ServiceStopParams { now })
            .await
            .map_err(service_failure)?;
        if !client.wait_closed(Duration::from_secs(1)).await {
            return Ok(Output::new(
                json!({"running": true, "stopping": true}),
                "Earful stops once the active dictation finishes.",
            )
            .next(&["earful status", "earful service stop --now"]));
        }
        // The connection closes before the process removes its lock; wait for that briefly.
        for _ in 0..40 {
            if client::runtime_is_clear(&paths.runtime_dir) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        Ok(Output::new(json!({"running": false}), "Earful stopped.").next(&["earful status"]))
    })
}

fn run_serve(detach: bool) -> Result<Output, Failure> {
    let paths = paths()?;
    if detach && let Err(err) = serve::detach() {
        eprintln!("earful: cannot leave the terminal's session ({err}); serving in this one");
    }
    match serve::run(&paths) {
        Ok(serve::Outcome::AlreadyRunning) => Ok(Output::new(
            json!({"running": true, "started": false}),
            "Earful is already running; this one exits.",
        )
        .next(&["earful status"])),
        Ok(serve::Outcome::Stopped(exit)) => {
            let reason = match exit {
                crate::server::Exit::Idle => "idle",
                crate::server::Exit::Stopped => "stopped",
                crate::server::Exit::Shutdown => "signal",
            };
            Ok(Output::new(
                json!({"running": false, "reason": reason}),
                format!("Earful stopped ({reason})."),
            ))
        }
        Err(serve::ServeError::Dir(err)) => Err(dir_failure(err)),
        Err(err) => Err(Failure::new(
            "serve_failed",
            format!("The service could not run: {err}"),
            "Check the runtime folder and config.toml named above.",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn cli_is_consistent() {
        Cli::command().debug_assert();
    }

    #[test]
    fn exit_codes_are_documented() {
        assert!(
            Cli::command()
                .get_after_help()
                .unwrap()
                .to_string()
                .contains("Exit codes: 0 success, 1 error, 2 usage error.")
        );
    }
}
