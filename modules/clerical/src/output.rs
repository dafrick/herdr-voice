//! Output per ADR 0004: readable text in a terminal, TOON otherwise, JSON with `--json`; errors structured on
//! stdout with one line on stderr. clerical never prints color.

use std::io::IsTerminal;

use serde_json::{Map, Value, json};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Text,
    Toon,
    Json,
}

impl Format {
    pub fn pick(json: bool) -> Format {
        if json {
            Format::Json
        } else if std::io::stdout().is_terminal() {
            Format::Text
        } else {
            Format::Toon
        }
    }
}

/// Print `data`: as JSON, as TOON with the `next` commands added, or as `text` followed by them.
pub fn emit(format: Format, data: Value, text: &str, next: &[String]) {
    match format {
        Format::Json => println!(
            "{}",
            serde_json::to_string_pretty(&data).expect("JSON values serialize")
        ),
        Format::Toon => {
            let mut data = data;
            if !next.is_empty()
                && let Value::Object(map) = &mut data
            {
                map.insert("next".to_owned(), json!(next));
            }
            println!("{}", toon(&data));
        }
        Format::Text => {
            print!("{text}");
            if !next.is_empty() {
                println!("Next:");
                for n in next {
                    println!("  {n}");
                }
            }
        }
    }
}

fn toon(data: &Value) -> String {
    toon_format::encode_default(data).expect("JSON values encode as TOON")
}

/// A failure: what failed and what to do, on stdout in the selected format, and one line on stderr. A message
/// of several lines keeps its first line as the message and the rest as `detail`.
pub fn error(format: Format, message: &str, hint: &str) {
    let (message, detail) = match message.split_once('\n') {
        Some((first, rest)) => (first.trim(), rest.trim()),
        None => (message.trim(), ""),
    };
    let mut data = json!({ "error": { "message": message, "hint": hint } });
    if !detail.is_empty() {
        data["error"]["detail"] = json!(detail);
    }
    match format {
        Format::Json => println!(
            "{}",
            serde_json::to_string_pretty(&data).expect("JSON values serialize")
        ),
        Format::Toon => println!("{}", toon(&data)),
        Format::Text if detail.is_empty() => println!("Error: {message}\n{hint}"),
        Format::Text => println!("Error: {message}\n{detail}\n{hint}"),
    }
    eprintln!("clerical: {message}");
}

/// The fields a list shows and how much of each text.
pub struct ListView<'a> {
    /// Every field an item has, in order.
    pub available: &'a [&'a str],
    /// The fields shown without `--fields`.
    pub default: &'a [&'a str],
    /// Longer text is cut to this many characters unless `--full` is given.
    pub limit: usize,
}

impl ListView<'_> {
    /// Keep the chosen fields of each item and cut long text. `Err` names a field that does not exist.
    pub fn shape(
        &self,
        items: Vec<Map<String, Value>>,
        fields: Option<&[String]>,
        full: bool,
    ) -> Result<Vec<Value>, String> {
        let chosen: Vec<&str> = match fields {
            None => self.default.to_vec(),
            Some(asked) => {
                if let Some(bad) = asked.iter().find(|f| !self.available.contains(&f.as_str())) {
                    return Err(format!(
                        "--fields: there is no field {bad}; fields are {}",
                        self.available.join(", ")
                    ));
                }
                asked.iter().map(String::as_str).collect()
            }
        };
        Ok(items
            .into_iter()
            .map(|mut item| {
                let mut shown = Map::new();
                for f in &chosen {
                    let v = item.remove(*f).unwrap_or(Value::Null);
                    shown.insert((*f).to_owned(), if full { v } else { cut(v, self.limit) });
                }
                Value::Object(shown)
            })
            .collect())
    }
}

fn cut(value: Value, limit: usize) -> Value {
    match value {
        Value::String(s) if s.chars().count() > limit => {
            let n = s.chars().count();
            let head: String = s.chars().take(limit).collect();
            Value::String(format!("{}… ({n} chars, --full)", head.trim_end()))
        }
        other => other,
    }
}

/// Items as aligned text columns, one item per line.
pub fn table(items: &[Value]) -> String {
    let rows: Vec<Vec<String>> = items
        .iter()
        .map(|item| {
            item.as_object()
                .map(|o| {
                    o.values()
                        .map(|v| match v {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        })
                        .collect()
                })
                .unwrap_or_default()
        })
        .collect();
    let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
    let widths: Vec<usize> = (0..columns)
        .map(|c| {
            rows.iter()
                .filter_map(|r| r.get(c))
                .map(|s| s.chars().count())
                .max()
                .unwrap_or(0)
        })
        .collect();
    let mut out = String::new();
    for row in rows {
        let cells: Vec<String> = row
            .iter()
            .enumerate()
            .map(|(c, s)| {
                if c + 1 == row.len() {
                    s.clone()
                } else {
                    format!("{s:<w$}", w = widths[c])
                }
            })
            .collect();
        out.push_str("  ");
        out.push_str(&cells.join("  "));
        out.push('\n');
    }
    out
}
