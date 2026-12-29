//! `earful config get|set` and `earful models list|install|remove` (tasks 3.1–3.2): clients of `config.*` and
//! `models.*`. `--dry-run` reads the files directly and never starts the service (ADR 0004).

use std::io::IsTerminal;
use std::time::Duration;

use clap::Subcommand;
use earful_proto::rpc::{
    ConfigGet, ConfigSet, DictationStatus, EventsSubscribe, ModelsCancel, ModelsInstall,
    ModelsList, ModelsRemove,
};
use earful_proto::types::{
    Config, ConfigPatch, ConfigSetParams, Empty, EventsSubscribeParams, ModelEntry,
    ModelsCancelParams, ModelsInstallParams, ModelsRemoveParams, Need, Topic,
};
use serde_json::{Value, json};

use super::{paths, runtime, service_failure, start_failure};
use crate::client::{self, Client};
use crate::config::{self, ConfigError};
use crate::models::catalogue::Catalogue;
use crate::output::{Failure, Output};

#[derive(Debug, Subcommand)]
pub(super) enum ConfigCommand {
    /// Print the settings.
    #[command(after_help = "Examples:\n  earful config get\n  earful config get --json")]
    Get,
    /// Change settings, each given as KEY=VALUE. A value is TOML (numbers, ["lists"], [{from = "a", to = "b"}]);
    /// anything else is taken as text. Refused while a dictation is active.
    #[command(
        after_help = "Keys: model, language, vocabulary, rules, limit_s, device, idle_exit_s, clipboard_clear_s, backend, clients.allowed_origins.\n\nclipboard_clear_s: seconds until text Earful copied is cleared, if it is still on the clipboard (0 keeps it; on X11 and through wl-copy, not through Wayland data-control without wl-copy).\n\nbackend: auto (the GPU when one answers, else the CPU), cpu or gpu. It applies when Earful next starts.\n\nclients.allowed_origins: web page origins (https://app.example) allowed to open the WebSocket. Each is fully trusted: a page from it that gets the token can do anything a client can. Only this command or the config file sets it, never a client of the service; it applies when Earful next starts.\n\nExamples:\n  earful config set language=de limit_s=120\n  earful config set 'vocabulary=[\"PostgreSQL\", \"Kubernetes\"]'\n  earful config set 'rules=[{from = \"cloud code\", to = \"Claude Code\"}]' --dry-run\n  earful config set backend=cpu"
    )]
    Set {
        /// The settings to change.
        #[arg(required = true, value_name = "KEY=VALUE")]
        changes: Vec<String>,
        /// Check the change and print the result without writing it or starting the service.
        #[arg(long)]
        dry_run: bool,
    },
}

#[derive(Debug, Subcommand)]
pub(super) enum ModelsCommand {
    /// List the Whisper models Earful can install, with what is installed and selected.
    #[command(after_help = "Examples:\n  earful models list\n  earful models list --json")]
    List,
    /// Download, verify and select a model. Returns at once; the download runs in the service.
    #[command(
        after_help = "Examples:\n  earful models install base\n  earful models install base.en --wait\n  earful models install small --dry-run"
    )]
    Install {
        /// The model id (see `earful models list`).
        id: String,
        /// Print what would be downloaded and where, without downloading or starting the service.
        #[arg(long)]
        dry_run: bool,
        /// Wait until the model is installed, cancelled or failed, however long the download takes.
        #[arg(long, conflicts_with = "dry_run")]
        wait: bool,
        /// With --wait, give up waiting after this many seconds (the download goes on in the service).
        #[arg(long, value_name = "SECONDS", requires = "wait")]
        timeout: Option<u64>,
    },
    /// Cancel a model download; the partial file is deleted.
    #[command(
        after_help = "Examples:\n  earful models cancel base\n  earful models cancel small --json"
    )]
    Cancel {
        /// The model id.
        id: String,
    },
    /// Delete an installed model. Refused while it downloads (cancel it first) or while it is in use.
    #[command(
        after_help = "Examples:\n  earful models remove tiny\n  earful models remove base --dry-run\n  earful models remove base --json"
    )]
    Remove {
        /// The model id.
        id: String,
        /// Print what would be deleted, without deleting it or starting the service.
        #[arg(long)]
        dry_run: bool,
    },
}

/// The keys `config set` takes.
const KEYS: &[&str] = &[
    "model",
    "language",
    "vocabulary",
    "rules",
    "limit_s",
    "device",
    "idle_exit_s",
    "clipboard_clear_s",
    "backend",
    "clients.allowed_origins",
];

/// The keys a later protocol minor added, with that minor. The CLI needs only `NEEDED_PROTOCOL` (client.rs), so it
/// still reaches an older service that is still running; that service would ignore such a key and reply as if it
/// were saved, so `config set` refuses it there instead. `protocol-needs-check` accepts a key above
/// `NEEDED_PROTOCOL` only when it is listed here.
const KEYS_SINCE: &[(&str, &str)] = &[("clipboard_clear_s", "1.2"), ("backend", "1.3")];

/// Refuses `changes` that name a key the running service's protocol (`service`, from `hello`) lacks.
fn refuse_unknown_to(service: &str, changes: &[String]) -> Result<(), Failure> {
    for change in changes {
        let key = change
            .split_once('=')
            .map_or(change.as_str(), |(k, _)| k)
            .trim();
        if let Some((_, since)) = KEYS_SINCE.iter().find(|(k, _)| *k == key)
            && crate::server::negotiate(service, since).is_err()
        {
            return Err(Failure::new(
                "service_too_old",
                format!("The running Earful (protocol {service}) has no {key}"),
                "Run `earful service stop` and try again; the next command starts this version's service.",
            ));
        }
    }
    Ok(())
}

/// What `config set` adds when it set `backend`.
const BACKEND_APPLIES: &str = "\nbackend applies when Earful next starts: run `earful service stop`, and the next command starts it.\n";

/// What `config set` adds when it set `clients.allowed_origins`.
const CLIENTS_APPLIES: &str = "\nclients.allowed_origins applies when Earful next starts: run `earful service stop`, and the next command starts it. Each allowed origin is fully trusted: a page from it that gets the token can do anything a client can.\n";

/// What `config set` adds when the new origins leave out one the file held.
const ORIGINS_REMOVED: &str =
    "\nA removed origin stays allowed until Earful restarts: run `earful service stop` now.\n";

/// Applies `patch` (only `clients`) to the config file, validated, and writes it when `write`, as the service
/// would: private and atomic. Resolves the config as the file then holds it and the origins it no longer holds.
fn set_clients_in_file(
    file: &std::path::Path,
    patch: ConfigPatch,
    write: bool,
) -> Result<(Config, Vec<String>), Failure> {
    let mut config = config::load(file).map_err(|err| match err {
        ConfigError::Invalid(invalid) => invalid_failure(&invalid),
        ConfigError::Io(err) => Failure::new(
            "config_unreadable",
            format!("Cannot read the config: {err}"),
            "Check the file named above.",
        ),
    })?;
    let before = config.clients.allowed_origins.clone();
    config::apply(&mut config, patch);
    config::validate(&config, &Catalogue::builtin())
        .map_err(|invalid| invalid_failure(&invalid))?;
    if write {
        config::save(file, &config).map_err(|err| {
            Failure::new(
                "config_unwritable",
                format!("Cannot write the config: {err}"),
                "Check that the config folder is yours and writable.",
            )
        })?;
    }
    let after = &config.clients.allowed_origins;
    let removed = before
        .into_iter()
        .filter(|o| !after.iter().any(|a| a.eq_ignore_ascii_case(o)))
        .collect();
    Ok((config, removed))
}

fn usage(message: String) -> Failure {
    Failure {
        code: "usage".into(),
        message,
        hint: "Run `earful config set --help` for the keys and value formats.".into(),
        exit: 2,
        data: None,
    }
}

/// Reads one value: TOML when it is one, otherwise the text itself.
fn parse_value(raw: &str) -> toml::Value {
    toml::from_str::<toml::Table>(&format!("v = {raw}"))
        .ok()
        .filter(|table| table.len() == 1)
        .and_then(|mut table| table.remove("v"))
        .unwrap_or_else(|| toml::Value::String(raw.to_string()))
}

/// Turns `KEY=VALUE` arguments into a patch.
fn parse_patch(changes: &[String]) -> Result<ConfigPatch, Failure> {
    let mut table = toml::Table::new();
    for change in changes {
        let Some((key, raw)) = change.split_once('=') else {
            return Err(usage(format!("`{change}` is not KEY=VALUE")));
        };
        let key = key.trim();
        if !KEYS.contains(&key) {
            return Err(usage(format!(
                "`{key}` is not a setting; the keys are {}",
                KEYS.join(", ")
            )));
        }
        let value = parse_value(raw.trim());
        let mut single = toml::Table::new();
        match key.split_once('.') {
            Some((outer, inner)) => {
                let mut nested = toml::Table::new();
                nested.insert(inner.into(), value.clone());
                single.insert(outer.into(), toml::Value::Table(nested.clone()));
                let entry = table
                    .entry(outer.to_string())
                    .or_insert_with(|| toml::Value::Table(toml::Table::new()));
                if let toml::Value::Table(t) = entry {
                    t.insert(inner.into(), value);
                }
            }
            None => {
                single.insert(key.into(), value.clone());
                table.insert(key.into(), value);
            }
        }
        toml::Value::Table(single)
            .try_into::<ConfigPatch>()
            .map_err(|err| usage(format!("`{key}`: {}", err.message())))?;
    }
    toml::Value::Table(table)
        .try_into::<ConfigPatch>()
        .map_err(|err| usage(err.message().to_string()))
}

fn invalid_failure(invalid: &config::Invalid) -> Failure {
    Failure::new(
        "invalid_config",
        invalid.to_string(),
        "Fix the value named above; `earful config set --help` lists what each setting takes.",
    )
}

fn config_output(config: &Config, data: Value) -> Output {
    let text = toml::to_string(config).unwrap_or_default();
    Output::new(data, text)
}

pub(super) fn config(command: ConfigCommand) -> Result<Output, Failure> {
    let paths = paths()?;
    match command {
        ConfigCommand::Get => {
            let config = with_service(|mut client| async move {
                client
                    .call::<ConfigGet>(&Empty {})
                    .await
                    .map_err(service_failure)
            })?;
            let data = serde_json::to_value(&config).unwrap_or(Value::Null);
            Ok(config_output(&config, data).next(&["earful config set language=de"]))
        }
        ConfigCommand::Set { changes, dry_run } => {
            let patch = parse_patch(&changes)?;
            if dry_run {
                let mut config = config::load(&paths.config_file).map_err(|err| match err {
                    ConfigError::Invalid(invalid) => invalid_failure(&invalid),
                    ConfigError::Io(err) => Failure::new(
                        "config_unreadable",
                        format!("Cannot read the config: {err}"),
                        "Check the file named above.",
                    ),
                })?;
                config::apply(&mut config, patch);
                config::validate(&config, &Catalogue::builtin())
                    .map_err(|invalid| invalid_failure(&invalid))?;
                let data = json!({"dry_run": true, "config": config});
                let mut output = config_output(&config, data);
                output.text = format!("Would write:\n{}", output.text);
                return Ok(output.next(&["earful config set (without --dry-run)"]));
            }
            let mut patch = patch;
            let backend = patch.backend;
            // The service refuses `clients` (config::refuse_clients), so the CLI writes it to the file itself:
            // checked first, written last, after the service took the other keys, so a refusal saves nothing.
            let clients = patch.clients.take().map(|clients| ConfigPatch {
                clients: Some(clients),
                ..ConfigPatch::default()
            });
            if let Some(clients) = &clients {
                set_clients_in_file(&paths.config_file, clients.clone(), false)?;
            }
            let rest: Vec<String> = changes
                .iter()
                .filter(|c| !c.trim_start().starts_with("clients."))
                .cloned()
                .collect();
            let from_service = if rest.is_empty() {
                None
            } else {
                Some(with_service(|mut client| async move {
                    refuse_unknown_to(&client.hello.protocol, &rest)?;
                    client
                        .call::<ConfigSet>(&ConfigSetParams { patch })
                        .await
                        .map_err(service_failure)
                })?)
            };
            let saved = clients
                .map(|clients| set_clients_in_file(&paths.config_file, clients, true))
                .transpose()?;
            // What was saved: the service's settings, with the origins as the file now holds them.
            let mut config = match (from_service, &saved) {
                (Some(config), _) => config,
                (None, Some((file, _))) => file.clone(),
                (None, None) => return Err(usage("give at least one KEY=VALUE".into())),
            };
            let removed = saved
                .as_ref()
                .is_some_and(|(_, removed)| !removed.is_empty());
            if let Some((file, _)) = &saved {
                config.clients = file.clients.clone();
            }
            // The build is chosen when the service starts (earful::variant), so a new backend waits for that;
            // allowed origins are read then too.
            let mut notes = String::new();
            if backend.is_some() {
                notes.push_str(BACKEND_APPLIES);
            }
            if saved.is_some() {
                notes.push_str(CLIENTS_APPLIES);
            }
            if removed {
                notes.push_str(ORIGINS_REMOVED);
            }
            let applies = (!notes.is_empty()).then_some(notes);
            let mut data = json!({"config": config});
            if let Some(note) = &applies {
                data["note"] = json!(note);
            }
            let mut output = config_output(&config, data);
            output.text = format!("Saved:\n{}", output.text);
            if let Some(note) = &applies {
                output.text = format!("{}\n{note}\n", output.text);
                return Ok(output.next(&["earful service stop", "earful status"]));
            }
            Ok(output.next(&["earful config get"]))
        }
    }
}

/// Connects (starting the service if needed) and runs `f` with the client.
fn with_service<T, F, Fut>(f: F) -> Result<T, Failure>
where
    F: FnOnce(Client) -> Fut,
    Fut: std::future::Future<Output = Result<T, Failure>>,
{
    let paths = paths()?;
    runtime()?.block_on(async {
        let client = client::connect_or_start(&paths)
            .await
            .map_err(start_failure)?;
        f(client).await
    })
}

/// A size for people: `78 MB`, `1.5 GB`.
fn size(bytes: u64) -> String {
    if bytes >= 1_000_000_000 {
        format!("{:.1} GB", bytes as f64 / 1e9)
    } else {
        format!("{:.0} MB", bytes as f64 / 1e6)
    }
}

fn models_text(models: &[ModelEntry], needs_model: bool) -> String {
    let installed = models.iter().filter(|m| m.installed).count();
    let mut out = format!("{} models, {installed} installed.\n", models.len());
    for m in models {
        out.push_str(&format!(
            "  {:<14} {:>7}  {:<12} {:<13}{}{}\n",
            m.id,
            size(m.size_bytes),
            if m.companion {
                "voice activity"
            } else if m.english_only {
                "English only"
            } else {
                "multilingual"
            },
            if m.installed {
                "installed"
            } else {
                "not installed"
            },
            if m.selected {
                "  selected"
            } else if m.companion {
                "  (installed with any model)"
            } else {
                ""
            },
            if m.cpu_only {
                "  (runs on the CPU)"
            } else {
                ""
            },
        ));
    }
    if needs_model {
        let selected = models
            .iter()
            .find(|m| m.selected)
            .map_or("base", |m| m.id.as_str());
        out.push_str(&format!(
            "The selected model is not installed: run `earful models install {selected}`."
        ));
    }
    out
}

pub(super) fn models(command: ModelsCommand) -> Result<Output, Failure> {
    match command {
        ModelsCommand::List => {
            let (models, state) = with_service(|mut client| async move {
                let models = client
                    .call::<ModelsList>(&Empty {})
                    .await
                    .map_err(service_failure)?;
                let state = client
                    .call::<DictationStatus>(&Empty {})
                    .await
                    .map_err(service_failure)?;
                Ok((models, state))
            })?;
            let needs_model = state.needs.contains(&Need::Model);
            let installed = models.iter().filter(|m| m.installed).count();
            let data = json!({
                "models": models,
                "total": models.len(),
                "installed": installed,
                "needs": state.needs,
            });
            let text = models_text(&models, needs_model);
            Ok(Output::new(data, text)
                .next(&["earful models install base", "earful models remove tiny"]))
        }
        ModelsCommand::Install {
            id, dry_run: true, ..
        } => install_dry_run(&id),
        ModelsCommand::Install {
            id, wait, timeout, ..
        } => install(id, wait, timeout),
        ModelsCommand::Cancel { id } => {
            let params = ModelsCancelParams { id: id.clone() };
            let result = with_service(|mut client| async move {
                client
                    .call::<ModelsCancel>(&params)
                    .await
                    .map_err(service_failure)
            })?;
            let text = if result.cancelled {
                format!("Cancelled the download of {id}; its partial file is deleted.")
            } else {
                format!("No download of {id} was running (or it had already finished).")
            };
            Ok(
                Output::new(json!({"id": id, "cancelled": result.cancelled}), text)
                    .next(&["earful models list"]),
            )
        }
        ModelsCommand::Remove { id, dry_run: true } => remove_dry_run(&id),
        ModelsCommand::Remove { id, .. } => {
            let params = ModelsRemoveParams { id: id.clone() };
            with_service(|mut client| async move {
                client
                    .call::<ModelsRemove>(&params)
                    .await
                    .map_err(service_failure)
            })?;
            Ok(
                Output::new(json!({"removed": id}), format!("Removed {id}."))
                    .next(&["earful models list"]),
            )
        }
    }
}

fn not_found(id: &str) -> Failure {
    Failure::new(
        "model_not_found",
        format!("No model has the id `{id}`"),
        "Run `earful models list` for the ids.",
    )
}

fn install_dry_run(id: &str) -> Result<Output, Failure> {
    let paths = paths()?;
    let catalogue = Catalogue::builtin();
    let entry = catalogue.get(id).ok_or_else(|| not_found(id))?;
    let path = paths.models_dir.join(&entry.file);
    let installed = std::fs::metadata(&path).is_ok_and(|m| m.len() == entry.size_bytes);
    let data = json!({
        "dry_run": true,
        "id": entry.id,
        "url": entry.url,
        "sha256": entry.sha256,
        "size_bytes": entry.size_bytes,
        "path": path,
        "installed": installed,
    });
    let text = if installed {
        format!(
            "{id} is installed at {}; installing it would only select it.",
            path.display()
        )
    } else {
        format!(
            "Would download {id} ({}) from {}\nto {},\ncheck its SHA-256 ({}) and select it.",
            size(entry.size_bytes),
            entry.url,
            path.display(),
            entry.sha256
        )
    };
    Ok(Output::new(data, text).next(&[&format!("earful models install {id}")]))
}

fn remove_dry_run(id: &str) -> Result<Output, Failure> {
    let paths = paths()?;
    let catalogue = Catalogue::builtin();
    let entry = catalogue.get(id).ok_or_else(|| not_found(id))?;
    let path = paths.models_dir.join(&entry.file);
    let installed = std::fs::metadata(&path).is_ok_and(|m| m.is_file());
    let data = json!({"dry_run": true, "id": entry.id, "path": path, "installed": installed});
    let text = if installed {
        format!("Would delete {id} ({}).", path.display())
    } else {
        format!("{id} is not installed; removing it would do nothing.")
    };
    Ok(Output::new(data, text).next(&[&format!("earful models remove {id}")]))
}

/// How long one wait for an event lasts before the deadline (if any) is checked again.
const EVENT_POLL: Duration = Duration::from_secs(1);

fn install(id: String, wait: bool, timeout: Option<u64>) -> Result<Output, Failure> {
    let params = ModelsInstallParams { id: id.clone() };
    let show_progress = wait && std::io::stderr().is_terminal();
    let finished = with_service(|mut client| async move {
        if wait {
            client
                .call::<EventsSubscribe>(&EventsSubscribeParams {
                    topics: vec![Topic::Models],
                })
                .await
                .map_err(service_failure)?;
        }
        client
            .call::<ModelsInstall>(&params)
            .await
            .map_err(service_failure)?;
        if !wait {
            return Ok(None);
        }
        let deadline = timeout.map(|s| tokio::time::Instant::now() + Duration::from_secs(s));
        loop {
            if deadline.is_some_and(|d| tokio::time::Instant::now() >= d) {
                return Err(Failure::new(
                    "wait_timeout",
                    format!("{} is not installed yet after the time given", params.id),
                    "The download goes on in the service; check `earful models list`, or stop it with `earful models cancel`.",
                ));
            }
            let Some((method, event)) = client.next_event(EVENT_POLL).await else {
                if client.is_closed() {
                    return Err(Failure::new(
                        "connection_lost",
                        "The service closed the connection before the install ended",
                        "Run `earful models list` to see whether it was installed, then try again.",
                    ));
                }
                continue;
            };
            if method != "event.models" || event["id"] != params.id {
                continue;
            }
            // Printed, so cleaned: the service may be an older or an impostor one (harden-dependency-use design 6).
            let state = crate::sink::text::label(event["state"].as_str().unwrap_or_default(), 32);
            if show_progress {
                let received = event["received_bytes"].as_u64().unwrap_or(0);
                let total = event["total_bytes"].as_u64().unwrap_or(1).max(1);
                eprintln!("earful: {} {state} {}%", params.id, received * 100 / total);
            }
            match state.as_str() {
                "installed" => return Ok(Some(event)),
                "cancelled" => {
                    return Err(Failure::new(
                        "install_cancelled",
                        format!("The download of {} was cancelled", params.id),
                        "Run `earful models install` again to start it over.",
                    ));
                }
                "failed" => {
                    let detail = event["detail"].as_str().unwrap_or("the install failed");
                    return Err(Failure::new(
                        "install_failed",
                        format!("Installing {} failed: {detail}", params.id),
                        "Run the command again; check the network and free disk space.",
                    ));
                }
                _ => {}
            }
        }
    })?;
    Ok(match finished {
        Some(_) => Output::new(
            json!({"id": id, "state": "installed"}),
            format!("Installed and selected {id}."),
        )
        .next(&["earful models list"]),
        None => Output::new(
            json!({"id": id, "started": true}),
            format!("Installing {id} in the background; it is selected once verified."),
        )
        .next(&[
            &format!("earful models install {id} --wait"),
            "earful models list",
        ]),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_model_list_says_which_model_runs_on_the_cpu() {
        let model = |id: &str, cpu_only| ModelEntry {
            id: id.into(),
            size_bytes: 1_624_555_275,
            english_only: false,
            installed: false,
            selected: false,
            companion: false,
            cpu_only,
        };
        let text = models_text(
            &[model("base", false), model("large-v3-turbo", true)],
            false,
        );
        let line = |id: &str| {
            text.lines()
                .find(|l| l.trim_start().starts_with(id))
                .unwrap()
                .to_owned()
        };
        assert!(
            line("large-v3-turbo").ends_with("(runs on the CPU)"),
            "{text}"
        );
        assert!(!line("base").contains("CPU"), "{text}");
        assert_eq!(
            line("base").find("multilingual"),
            line("large-v3-turbo").find("multilingual"),
            "{text}"
        );
    }
}
