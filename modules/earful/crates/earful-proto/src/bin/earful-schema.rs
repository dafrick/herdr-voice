//! Writes or checks `schema/earful.openrpc.json` and compares two schemas for `compat-check`.
//!
//! Usage: `earful-schema write <file>`, `earful-schema check <file>`, `earful-schema compat <released> <file>`.
#![forbid(unsafe_code)]

use std::process::ExitCode;

use earful_proto::{compat, openrpc};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args.as_slice() {
        ["write", file] => match std::fs::write(file, openrpc::render()) {
            Ok(()) => {
                println!("wrote {file}");
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("{file}: cannot write: {e}");
                ExitCode::FAILURE
            }
        },
        ["check", file] => {
            let text = std::fs::read_to_string(file).ok();
            let shown = shown(file);
            match openrpc::check(text.as_deref(), &shown) {
                Ok(()) => {
                    println!("schema-check: {shown} is up to date");
                    ExitCode::SUCCESS
                }
                Err(problem) => {
                    eprintln!("{problem}");
                    ExitCode::FAILURE
                }
            }
        }
        ["compat", released, file] => {
            let read = |path: &str| -> Result<serde_json::Value, String> {
                let text = std::fs::read_to_string(path)
                    .map_err(|e| format!("{path}: cannot read: {e}"))?;
                serde_json::from_str(&text).map_err(|e| format!("{path}: not JSON: {e}"))
            };
            let (old, new) = match (read(released), read(file)) {
                (Ok(old), Ok(new)) => (old, new),
                (Err(e), _) | (_, Err(e)) => {
                    eprintln!("{e}");
                    return ExitCode::FAILURE;
                }
            };
            match compat::check(&old, &new) {
                Ok(summary) => {
                    println!("compat-check: {summary}");
                    ExitCode::SUCCESS
                }
                Err(problems) => {
                    for p in problems {
                        eprintln!("{}:1: compat.{p}", shown(file));
                    }
                    ExitCode::FAILURE
                }
            }
        }
        _ => {
            eprintln!(
                "usage: earful-schema write <file> | check <file> | compat <released> <file>"
            );
            ExitCode::from(2)
        }
    }
}

/// `file` relative to the current folder when it is inside it, so problems read `path:line: rule: message`.
fn shown(file: &str) -> String {
    let path = std::path::Path::new(file);
    std::env::current_dir()
        .ok()
        .and_then(|cwd| path.strip_prefix(cwd).ok().map(|p| p.display().to_string()))
        .unwrap_or_else(|| file.to_owned())
}
