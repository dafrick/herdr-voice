//! The `earful` command (ADR 0004, architecture §4.2): noun-verb subcommands that are clients of the service's
//! WebSocket. It never prompts. Exit codes: 0 success, 1 error, 2 usage error.

mod settings;

use std::process::ExitCode;
use std::time::Duration;

use clap::error::ErrorKind;
use clap::{Parser, Subcommand};
use earful_proto::PROTOCOL_VERSION;
use earful_proto::errors::ErrorCode;
use earful_proto::rpc::{
    DevicesList, DictationCancel, DictationFinish, DictationStart, DictationStatus, ResultLast,
    ServiceStop,
};
use earful_proto::types::{
    DictationCancelParams, DictationFinishParams, DictationResult, DictationStartParams, Empty,
    Outcome, OutcomeCode, ServiceStopParams, SessionState, Sink, State, Target,
};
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
    after_help = "Examples:
  earful start --sink clipboard
  earful finish
  earful last --json
  earful models install base
  earful devices list
  earful config set language=de
  earful status

Exit codes: 0 success, 1 error, 2 usage error."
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
    /// Start a dictation and print its id once the microphone records; the text goes to the sink once you
    /// finish. Fails when the microphone cannot be used. Starts the service.
    #[command(
        after_help = "It waits up to 15 seconds for the microphone, long enough for one that sends no audio to end with error_mic. With --json it prints {id, state}; `state` is:\n  recording  the microphone records; speak, then `earful finish`.\n  starting   the microphone is still opening (a Bluetooth headset can take seconds); wait until\n             `earful status` says recording before you finish, or little is heard.\n  ended      the dictation already ended; `outcome` says how and `earful last` has the text.\nIf the dictation ends before it records (error_mic, error_no_mic, ...), it exits 1 with that code.\n\nExamples:\n  earful start --sink clipboard\n  earful start --sink herdr-terminal --terminal t7 --json\n  earful start --sink return --limit 60"
    )]
    Start {
        /// Where the text goes: `clipboard`, `return` (kept for `earful last`) or `herdr-terminal`.
        #[arg(long, value_enum, default_value = "clipboard")]
        sink: SinkArg,
        /// The herdr terminal, for sink `herdr-terminal` (for example `t7`).
        #[arg(long, value_name = "ID")]
        terminal: Option<String>,
        /// The machine the terminal runs on, when it is not this one.
        #[arg(long, value_name = "NAME", requires = "terminal")]
        machine: Option<String>,
        /// Stop recording after this many seconds; the config's limit when left out.
        #[arg(long, value_name = "SECONDS")]
        limit: Option<u32>,
    },
    /// Stop recording, then transcribe and deliver. Without an id, the active dictation.
    #[command(after_help = "Examples:\n  earful finish\n  earful finish d-1a2b3c4d5e6f7a8b --json")]
    Finish {
        /// The dictation's id, from `earful start` or `earful status`.
        id: Option<String>,
    },
    /// Discard a dictation; nothing is delivered or kept. Without an id, the active dictation.
    #[command(after_help = "Examples:\n  earful cancel\n  earful cancel d-1a2b3c4d5e6f7a8b --json")]
    Cancel {
        /// The dictation's id, from `earful start` or `earful status`.
        id: Option<String>,
    },
    /// Print the last result with its text, or nothing; never starts the service.
    #[command(after_help = "Examples:\n  earful last\n  earful last --json")]
    Last,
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
    /// List the input devices (microphones).
    #[command(
        subcommand,
        after_help = "Examples:\n  earful devices list\n  earful devices list --json"
    )]
    Devices(DevicesCommand),
    /// Run the service in the foreground. Clients start it on their own; run this only to watch it.
    #[command(after_help = "Examples:\n  earful serve\n  earful serve --detach")]
    Serve {
        /// Leave the terminal's session first, so the service has no controlling terminal. Clients that start
        /// the service pass it.
        #[arg(long)]
        detach: bool,
        /// Test mode: record and transcribe as this test script says, instead of the microphone and Whisper.
        /// Without it, `EARFUL_TEST_SCRIPT` names one. Only in builds with the `test-mode` feature.
        #[cfg(feature = "test-mode")]
        #[arg(long, value_name = "FILE")]
        test_script: Option<std::path::PathBuf>,
    },
}

/// The sinks the CLI can name.
#[derive(Debug, Clone, Copy, clap::ValueEnum)]
enum SinkArg {
    /// The system clipboard.
    Clipboard,
    /// Kept for `earful last`; nothing is inserted anywhere.
    Return,
    /// A herdr terminal, pasted without pressing Enter.
    HerdrTerminal,
}

impl From<SinkArg> for Sink {
    fn from(sink: SinkArg) -> Sink {
        match sink {
            SinkArg::Clipboard => Sink::Clipboard,
            SinkArg::Return => Sink::Return,
            SinkArg::HerdrTerminal => Sink::HerdrTerminal,
        }
    }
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

#[derive(Debug, Subcommand)]
enum DevicesCommand {
    /// List the input devices and which one is the system's default. Starts the service.
    #[command(after_help = "Examples:\n  earful devices list\n  earful devices list --json")]
    List,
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
                data: None,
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

/// A running service that did not accept the connection, or refused this client.
fn running_failure(err: ClientError) -> Failure {
    match err {
        ClientError::Connection(why) => unreachable_failure(&why),
        ClientError::Rpc(error) => rpc_failure(error),
    }
}

fn unreachable_failure(why: &str) -> Failure {
    Failure::new(
        "service_unreachable",
        format!("Earful is running but did not accept the connection: {why}"),
        "Try again in a moment. If it keeps happening, another program may be holding Earful's connections open.",
    )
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
        StartError::Unreachable(why) => unreachable_failure(&why),
        StartError::Spawn(why) => Failure::new(
            "start_failed",
            format!("Cannot start the service: {why}"),
            "Run `earful serve` to see why it fails.",
        ),
        StartError::Exited => Failure::new(
            "start_failed",
            "The service stopped before it started",
            "Run `earful serve` to see why it fails.",
        ),
        StartError::Timeout => Failure::new(
            "start_failed",
            format!(
                "The service did not start within {} seconds",
                client::START_TIMEOUT.as_secs()
            ),
            "Run `earful serve` to see why it fails.",
        ),
    }
}

fn run(command: Option<Command>) -> Result<Output, Failure> {
    match command {
        None => home(),
        Some(Command::Version) => version(),
        Some(Command::Status) => status(),
        Some(Command::Start {
            sink,
            terminal,
            machine,
            limit,
        }) => start(DictationStartParams {
            sink: sink.into(),
            target: terminal.map(|terminal| Target { terminal, machine }),
            limit_s: limit,
        }),
        Some(Command::Finish { id }) => finish(id),
        Some(Command::Cancel { id }) => cancel(id),
        Some(Command::Last) => last(),
        #[cfg(feature = "test-mode")]
        Some(Command::Serve {
            detach,
            test_script,
        }) => run_serve(
            detach,
            // A service the CLI starts for a client (journeys) gets its script from the environment.
            test_script
                .or_else(|| std::env::var_os("EARFUL_TEST_SCRIPT").map(std::path::PathBuf::from))
                .map_or(serve::Engine::System, serve::Engine::Script),
        ),
        #[cfg(not(feature = "test-mode"))]
        Some(Command::Serve { detach }) => run_serve(detach, serve::Engine::System),
        Some(Command::Service(ServiceCommand::Connect)) => connect(),
        Some(Command::Service(ServiceCommand::Stop { now })) => stop(now),
        Some(Command::Config(command)) => settings::config(command),
        Some(Command::Models(command)) => settings::models(command),
        Some(Command::Devices(DevicesCommand::List)) => devices(),
    }
}

fn version() -> Result<Output, Failure> {
    let version = crate::version::reported();
    // What ggml was built for is each worker build's `cpu_features` (isolate-speech-engine design 13): the service
    // links no engine.
    // log: where the service's log file is (add-service-log design 3), null without a state folder.
    let own = json!({
        "version": version,
        "protocol": PROTOCOL_VERSION,
        "log": crate::log::path(),
    });
    let models = crate::worker::report::models_folder().ok_or_else(|| {
        Failure::new(
            "no_data_dir",
            "Earful cannot find its models folder: neither XDG_DATA_HOME nor HOME is set to an absolute path",
            "Set XDG_DATA_HOME or HOME to an absolute path; a desktop session sets them.",
        )
        .with_data(own.clone())
    })?;
    // worker: the engine worker builds and the sandbox each gets (isolate-speech-engine design 13); a broken install
    // fails, so the mod's install check refuses it (design 10a).
    let worker = crate::worker::report::for_version(&models).map_err(|problem| {
        use crate::worker::report::Problem;
        let failure = match problem {
            Problem::Broken(why) => Failure::new(
                "broken_install",
                format!("Earful's install is broken: {why}"),
                "Reinstall Earful.",
            ),
            // Reinstalling cannot help a listed build that refuses to run here (#234 review).
            Problem::Unavailable(why) => Failure::new(
                "worker_unavailable",
                format!("Earful's speech engine cannot run on this system: {why}"),
                "Reinstalling will not help: the message says what this system lacks for the speech engine (a \
                 kernel feature such as seccomp, a CPU it was built for, or a folder it may run programs from).",
            ),
            Problem::NoProc => Failure::new(
                "no_proc",
                "/proc is not mounted, so Earful cannot check its speech engine builds",
                "Run Earful where /proc is mounted, as on any usual Linux system.",
            ),
        };
        failure.with_data(own.clone())
    })?;
    let mut data = own;
    data["worker"] = worker;
    Ok(Output::new(
        data,
        format!("earful {version}\nprotocol {PROTOCOL_VERSION}"),
    )
    .next(&["earful status"]))
}

/// The running service's state, if one answers.
fn running_state(paths: &Paths) -> Result<Option<(Client, State)>, Failure> {
    runtime()?.block_on(async {
        let Some(mut client) = client::connect_running(paths)
            .await
            .map_err(running_failure)?
        else {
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
        let Some(mut client) = client::connect_running(&paths)
            .await
            .map_err(running_failure)?
        else {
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

fn sink_name(sink: Sink) -> String {
    serde_json::to_value(sink)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default()
}

/// How long `earful start` waits for the microphone to record before it returns anyway: a pending release of the
/// last microphone, the first-audio time and opening the device, so a microphone that sends nothing ends with
/// `error_mic` that it reports.
const START_WAIT: Duration = Duration::from_secs(
    crate::session::RELEASE_WAIT.as_secs() + crate::audio::FIRST_AUDIO.as_secs() + 2,
);

fn start(params: DictationStartParams) -> Result<Output, Failure> {
    let paths = paths()?;
    let sink = sink_name(params.sink);
    runtime()?.block_on(async {
        let mut client = client::connect_or_start(&paths)
            .await
            .map_err(start_failure)?;
        let id = client
            .call::<DictationStart>(&params)
            .await
            .map_err(service_failure)?
            .id;
        // The microphone opens after the start is accepted: wait until it records, or the dictation ends.
        let deadline = tokio::time::Instant::now() + START_WAIT;
        let recording = loop {
            let state = client
                .call::<DictationStatus>(&Empty {})
                .await
                .map_err(service_failure)?;
            match state.sessions.iter().find(|s| s.id == id) {
                Some(session) if session.state != SessionState::Starting => break true,
                Some(_) => {}
                None => return ended_at_start(&id, state.last_outcome.filter(|o| o.id == id)),
            }
            if tokio::time::Instant::now() >= deadline {
                break false;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        };
        let output = if recording {
            Output::new(
                json!({"id": id, "state": "recording"}),
                format!("Dictating ({id}), text to {sink}. Speak, then run `earful finish`."),
            )
        } else {
            Output::new(
                json!({"id": id, "state": "starting"}),
                format!(
                    "Started {id}, text to {sink}, but the microphone is still opening (a Bluetooth headset can take a few seconds). Speak once `earful status` says recording, then run `earful finish`."
                ),
            )
        };
        Ok(output.next(&["earful finish", "earful cancel", "earful status"]))
    })
}

/// The dictation `id` ended before it recorded: say why. An outcome that delivered something is no failure.
fn ended_at_start(id: &str, outcome: Option<Outcome>) -> Result<Output, Failure> {
    let devices_hint = "Run `earful devices list` to see the microphones, pick one with `earful config set device=\"USB Headset\"` (its name, quoted), or check the system's sound settings.";
    let Some(outcome) = outcome else {
        return Err(Failure::new(
            "error_internal",
            format!("Dictation {id} ended before it recorded"),
            "Run `earful status` to see what the service is doing.",
        ));
    };
    let detail = outcome
        .detail
        .as_deref()
        .map(|d| format!(": {d}"))
        .unwrap_or_default();
    let code = serde_json::to_value(outcome.code)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_else(|| "error_internal".into());
    let (message, hint) = match outcome.code {
        OutcomeCode::ErrorNoMic => (format!("No microphone found{detail}"), devices_hint),
        OutcomeCode::ErrorMic => (format!("Couldn't use the microphone{detail}"), devices_hint),
        OutcomeCode::ErrorModel => (
            format!("The speech model failed{detail}"),
            "Run `earful models list`; install one with `earful models install base --wait`.",
        ),
        OutcomeCode::Cancelled => (
            format!("Dictation {id} was cancelled before it recorded"),
            "Start again with `earful start`.",
        ),
        OutcomeCode::ErrorInternal | OutcomeCode::Unknown => (
            format!("Dictation {id} failed before it recorded{detail}"),
            "Run `earful status` to see what the service is doing.",
        ),
        OutcomeCode::Inserted
        | OutcomeCode::Returned
        | OutcomeCode::Copied
        | OutcomeCode::FallbackCopied
        | OutcomeCode::Kept
        | OutcomeCode::NoSpeech => {
            return Ok(Output::new(
                json!({"id": id, "state": "ended", "outcome": code}),
                format!("Dictation {id} already ended ({code})."),
            )
            .next(&["earful last", "earful status"]));
        }
    };
    Err(Failure::new(&code, message, hint))
}

fn devices() -> Result<Output, Failure> {
    let paths = paths()?;
    let devices = runtime()?.block_on(async {
        let mut client = client::connect_or_start(&paths)
            .await
            .map_err(start_failure)?;
        client
            .call::<DevicesList>(&Empty {})
            .await
            .map_err(service_failure)
    })?;
    let text = if devices.is_empty() {
        "No input devices found. Check that a microphone is connected and that the system's sound settings show it."
            .to_string()
    } else {
        let mut out = format!("{} input device(s):", devices.len());
        for device in &devices {
            out.push_str(&format!(
                "\n  {}{}",
                device.name,
                if device.default { "  (default)" } else { "" }
            ));
        }
        out
    };
    let total = devices.len();
    Ok(
        Output::new(json!({"devices": devices, "total": total}), text)
            .next(&["earful config set device=\"NAME\"", "earful start"]),
    )
}

fn no_session(why: &str) -> Failure {
    Failure::new(
        "session_not_found",
        format!("No active dictation: {why}"),
        "Start one with `earful start`.",
    )
}

/// Connects to the running service and names the session: `id`, or the active one. Never starts the service.
async fn active_session(paths: &Paths, id: Option<String>) -> Result<(Client, String), Failure> {
    let Some(mut client) = client::connect_running(paths)
        .await
        .map_err(running_failure)?
    else {
        return Err(no_session("Earful is not running"));
    };
    let id = match id {
        Some(id) => id,
        None => {
            let state = client
                .call::<DictationStatus>(&Empty {})
                .await
                .map_err(service_failure)?;
            let session = state.sessions.into_iter().next();
            session
                .map(|s| s.id)
                .ok_or_else(|| no_session("nothing is recording"))?
        }
    };
    Ok((client, id))
}

fn finish(id: Option<String>) -> Result<Output, Failure> {
    let paths = paths()?;
    runtime()?.block_on(async {
        let (mut client, id) = active_session(&paths, id).await?;
        client
            .call::<DictationFinish>(&DictationFinishParams { id: id.clone() })
            .await
            .map_err(service_failure)?;
        Ok(Output::new(
            json!({}),
            format!("Finishing {id}: transcribing, then delivering."),
        )
        .next(&["earful status", "earful last"]))
    })
}

fn cancel(id: Option<String>) -> Result<Output, Failure> {
    let paths = paths()?;
    runtime()?.block_on(async {
        let (mut client, id) = active_session(&paths, id).await?;
        client
            .call::<DictationCancel>(&DictationCancelParams { id: id.clone() })
            .await
            .map_err(service_failure)?;
        // A dictation that is already delivering cannot be cancelled; say how it really ended.
        let mut ended = None;
        for _ in 0..40 {
            let state = client
                .call::<DictationStatus>(&Empty {})
                .await
                .map_err(service_failure)?;
            if !state.sessions.iter().any(|s| s.id == id) {
                ended = state.last_outcome.filter(|o| o.id == id).map(|o| o.code);
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let text = match ended {
            None | Some(OutcomeCode::Cancelled) => format!("Cancelled {id}; nothing is kept."),
            Some(code) => format!(
                "Too late to cancel {id}: it was already delivering, and ended {}. The text is kept; see `earful last`.",
                serde_json::to_value(code)
                    .ok()
                    .and_then(|v| v.as_str().map(String::from))
                    .unwrap_or_default()
            ),
        };
        Ok(Output::new(json!({}), text).next(&["earful last", "earful start", "earful status"]))
    })
}

/// The last result: from the service when it runs, else from `last.json`, which outlives it until logout.
fn last() -> Result<Output, Failure> {
    let paths = paths()?;
    let result: Option<DictationResult> = runtime()?.block_on(async {
        match client::connect_running(&paths)
            .await
            .map_err(running_failure)?
        {
            Some(mut client) => client
                .call::<ResultLast>(&Empty {})
                .await
                .map_err(service_failure),
            None => Ok(crate::session::last::read(&paths.runtime_dir)),
        }
    })?;
    let Some(result) = result else {
        return Ok(Output::new(json!(null), "No result is kept.").next(&["earful start"]));
    };
    let code = serde_json::to_value(result.outcome.code)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default();
    let text = format!(
        "{}\n\n{} ({code}, sink {})",
        result.text,
        result.id,
        sink_name(result.sink)
    );
    let data = serde_json::to_value(&result).unwrap_or_default();
    Ok(Output::new(data, text).next(&["earful start", "earful status"]))
}

fn run_serve(detach: bool, engine: serve::Engine) -> Result<Output, Failure> {
    let paths = paths()?;
    // Before anything is logged: a service that a client started has no stderr to read (add-service-log design 1).
    crate::log::open();
    if detach && let Err(err) = serve::detach() {
        crate::log_line!(
            "earful: cannot leave the terminal's session ({err}); serving in this one"
        );
    }
    let outcome = serve::run(&paths, &engine);
    match &outcome {
        Ok(serve::Outcome::AlreadyRunning) => {}
        Ok(serve::Outcome::Stopped(exit)) => {
            crate::log_line!("earful: stopped ({})", exit_reason(*exit))
        }
        // stderr gets it as the command's error below.
        Err(err) => crate::log::to_file(&format!("earful: the service could not run: {err}")),
    }
    match outcome {
        Ok(serve::Outcome::AlreadyRunning) => Ok(Output::new(
            json!({"running": true, "started": false}),
            "Earful is already running; this one exits.",
        )
        .next(&["earful status"])),
        Ok(serve::Outcome::Stopped(exit)) => {
            let reason = exit_reason(exit);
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

fn exit_reason(exit: crate::server::Exit) -> &'static str {
    match exit {
        crate::server::Exit::Idle => "idle",
        crate::server::Exit::Stopped => "stopped",
        crate::server::Exit::Shutdown => "signal",
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn start_waits_past_a_pending_release_and_the_first_audio() {
        let wait = super::START_WAIT;
        assert!(wait > crate::session::RELEASE_WAIT + crate::audio::FIRST_AUDIO);
        let cli = <super::Cli as clap::CommandFactory>::command();
        let help = cli
            .find_subcommand("start")
            .and_then(|c| c.get_after_help())
            .map(|h| h.to_string())
            .unwrap_or_default();
        assert!(
            help.contains(&format!("up to {} seconds", wait.as_secs())),
            "{help}"
        );
    }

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
