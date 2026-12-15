//! Compares a schema with the last released one and tells which version bump the difference needs (ADR 0010):
//! major for anything removed, renamed, given a new type or meaning, or a new required request field; minor for
//! anything added that old clients can ignore; patch for description changes only.
//!
//! The comparison walks from every method, event and error, resolving references, so renaming a component
//! without changing the wire format is no change. A new enum value is minor in both directions, because clients
//! must decode values they do not know as unknown (the `Unknown` variants in [`crate::types`]); any other new
//! `anyOf`/`oneOf` variant is minor in a request and major in a reply or event. It is conservative: such variants
//! are matched by position, and any keyword it does not know that changed counts as major.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde_json::{Map, Value};

/// A version bump, smallest first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Bump {
    /// Nothing changed.
    None,
    /// Descriptions only.
    Patch,
    /// Additions old clients can ignore.
    Minor,
    /// Breaking changes.
    Major,
}

impl Bump {
    /// One word: `none`, `patch`, `minor` or `major`.
    pub fn label(self) -> &'static str {
        match self {
            Bump::None => "none",
            Bump::Patch => "patch",
            Bump::Minor => "minor",
            Bump::Major => "major",
        }
    }
}

impl fmt::Display for Bump {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Bump::None => "no",
            Bump::Patch => "a patch",
            Bump::Minor => "a minor",
            Bump::Major => "a major",
        })
    }
}

/// One difference between two schemas.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Change {
    /// The bump it needs.
    pub bump: Bump,
    /// Where, such as `dictation.start params.sink`.
    pub at: String,
    /// What changed.
    pub what: String,
}

/// Which way a value travels, which decides whether a change to `required` breaks clients.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Direction {
    /// Sent by clients (params).
    Input,
    /// Sent by the service (results, events, errors).
    Output,
}

/// Keywords compared by value; a difference is a major change.
const CONSTRAINTS: &[&str] = &[
    "const",
    "default",
    "format",
    "pattern",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "minItems",
    "maxItems",
    "minLength",
    "maxLength",
    "additionalProperties",
    "uniqueItems",
];

/// Keywords that carry no meaning on the wire.
const NOTES: &[&str] = &["description", "title", "examples", "$schema"];

/// Keywords handled by the walk itself.
const STRUCTURE: &[&str] = &[
    "$ref",
    "type",
    "enum",
    "properties",
    "required",
    "items",
    "anyOf",
    "oneOf",
    "allOf",
];

struct Walker<'a> {
    old: &'a Value,
    new: &'a Value,
    changes: Vec<Change>,
    seen: BTreeSet<(String, String, Direction)>,
}

impl Walker<'_> {
    fn push(&mut self, bump: Bump, at: &str, what: impl Into<String>) {
        self.changes.push(Change {
            bump,
            at: at.to_owned(),
            what: what.into(),
        });
    }

    fn compare(&mut self, old: &Value, new: &Value, dir: Direction, at: &str) {
        let (old_ref, old) = resolve(self.old, old);
        let (new_ref, new) = resolve(self.new, new);
        if let (Some(a), Some(b)) = (&old_ref, &new_ref)
            && !self.seen.insert((a.clone(), b.clone(), dir))
        {
            return;
        }
        let (Some(old), Some(new)) = (old.as_object(), new.as_object()) else {
            if old != new {
                self.push(Bump::Major, at, "schema changed");
            }
            return;
        };

        for key in NOTES {
            if *key != "title" && old.get(*key) != new.get(*key) {
                self.push(Bump::Patch, at, format!("{key} changed"));
            }
        }
        for key in CONSTRAINTS {
            if old.get(*key) != new.get(*key) {
                self.push(Bump::Major, at, format!("`{key}` changed"));
            }
        }
        let known = |k: &String| {
            NOTES.contains(&k.as_str())
                || CONSTRAINTS.contains(&k.as_str())
                || STRUCTURE.contains(&k.as_str())
        };
        for key in old
            .keys()
            .chain(new.keys())
            .filter(|k| !known(k))
            .collect::<BTreeSet<_>>()
        {
            if old.get(key) != new.get(key) {
                self.push(Bump::Major, at, format!("`{key}` changed"));
            }
        }

        if types(old) != types(new) {
            let show = |t: BTreeSet<String>| t.into_iter().collect::<Vec<_>>().join("|");
            self.push(
                Bump::Major,
                at,
                format!(
                    "type changed from {} to {}",
                    show(types(old)),
                    show(types(new))
                ),
            );
        }
        self.compare_enum(old, new, at);
        self.compare_properties(old, new, dir, at);
        match (old.get("items"), new.get("items")) {
            (Some(a), Some(b)) => self.compare(a, b, dir, &format!("{at}[]")),
            (None, None) => {}
            _ => self.push(Bump::Major, at, "`items` changed"),
        }
        for key in ["anyOf", "oneOf", "allOf"] {
            self.compare_variants(old, new, key, dir, at);
        }
    }

    fn compare_enum(&mut self, old: &Map<String, Value>, new: &Map<String, Value>, at: &str) {
        let values = |m: &Map<String, Value>| -> Option<Vec<Value>> {
            m.get("enum").and_then(Value::as_array).cloned()
        };
        match (values(old), values(new)) {
            (Some(a), Some(b)) => {
                for v in a.iter().filter(|v| !b.contains(v)) {
                    self.push(Bump::Major, at, format!("enum value {v} removed"));
                }
                for v in b.iter().filter(|v| !a.contains(v)) {
                    self.push(Bump::Minor, at, format!("enum value {v} added"));
                }
            }
            (None, None) => {}
            _ => self.push(Bump::Major, at, "`enum` changed"),
        }
    }

    fn compare_properties(
        &mut self,
        old: &Map<String, Value>,
        new: &Map<String, Value>,
        dir: Direction,
        at: &str,
    ) {
        let empty = Map::new();
        let old_props = old
            .get("properties")
            .and_then(Value::as_object)
            .unwrap_or(&empty);
        let new_props = new
            .get("properties")
            .and_then(Value::as_object)
            .unwrap_or(&empty);
        let old_req = required(old);
        let new_req = required(new);
        for (name, old_schema) in old_props {
            let here = format!("{at}.{name}");
            let Some(new_schema) = new_props.get(name) else {
                self.push(Bump::Major, &here, "removed");
                continue;
            };
            match (old_req.contains(name), new_req.contains(name), dir) {
                (true, false, Direction::Output) => {
                    self.push(Bump::Major, &here, "no longer always sent")
                }
                (true, false, Direction::Input) => self.push(Bump::Minor, &here, "now optional"),
                (false, true, Direction::Input) => self.push(Bump::Major, &here, "now required"),
                (false, true, Direction::Output) => {
                    self.push(Bump::Minor, &here, "now always sent")
                }
                _ => {}
            }
            self.compare(old_schema, new_schema, dir, &here);
        }
        for name in new_props.keys().filter(|n| !old_props.contains_key(*n)) {
            let here = format!("{at}.{name}");
            if dir == Direction::Input && new_req.contains(name) {
                self.push(Bump::Major, &here, "added as a required field");
            } else {
                self.push(Bump::Minor, &here, "added");
            }
        }
    }

    fn compare_variants(
        &mut self,
        old: &Map<String, Value>,
        new: &Map<String, Value>,
        key: &str,
        dir: Direction,
        at: &str,
    ) {
        let none = Vec::new();
        let a = old.get(key).and_then(Value::as_array).unwrap_or(&none);
        let b = new.get(key).and_then(Value::as_array).unwrap_or(&none);
        // Enums with documented values are a list of `const` variants: match those by value.
        let consts = |list: &[Value]| -> Option<Vec<Value>> {
            list.iter().map(|v| v.get("const").cloned()).collect()
        };
        if let (Some(ca), Some(cb)) = (consts(a), consts(b)) {
            for (i, value) in ca.iter().enumerate() {
                match cb.iter().position(|v| v == value) {
                    Some(j) => self.compare(&a[i], &b[j], dir, &format!("{at}={value}")),
                    None => self.push(Bump::Major, at, format!("enum value {value} removed")),
                }
            }
            for value in cb.iter().filter(|v| !ca.contains(v)) {
                self.push(Bump::Minor, at, format!("enum value {value} added"));
            }
            return;
        }
        for (i, (x, y)) in a.iter().zip(b).enumerate() {
            self.compare(x, y, dir, &format!("{at}.{key}[{i}]"));
        }
        if b.len() < a.len() {
            self.push(Bump::Major, at, format!("`{key}` variant removed"));
        } else if b.len() > a.len() {
            // Clients must ignore enum values they do not know, but not a new kind of value in a reply or event.
            let bump = if dir == Direction::Output {
                Bump::Major
            } else {
                Bump::Minor
            };
            self.push(bump, at, format!("`{key}` variant added"));
        }
    }

    fn compare_named(
        &mut self,
        kind: &str,
        old: &[Value],
        new: &[Value],
        each: impl Fn(&mut Self, &Value, &Value, &str),
    ) {
        let by_name = |list: &[Value]| -> BTreeMap<String, Value> {
            list.iter()
                .filter_map(|v| Some((v.get("name")?.as_str()?.to_owned(), v.clone())))
                .collect()
        };
        let (old, new) = (by_name(old), by_name(new));
        for (name, o) in &old {
            match new.get(name) {
                None => self.push(Bump::Major, name, format!("{kind} removed")),
                Some(n) => {
                    if o.get("summary") != n.get("summary")
                        || o.get("description") != n.get("description")
                    {
                        self.push(Bump::Patch, name, "summary changed");
                    }
                    each(self, o, n, name);
                }
            }
        }
        for name in new.keys().filter(|n| !old.contains_key(*n)) {
            self.push(Bump::Minor, name, format!("{kind} added"));
        }
    }
}

/// Follows a `$ref` into `doc`'s components; returns the reference followed, if any, and the schema.
fn resolve<'a>(doc: &'a Value, schema: &'a Value) -> (Option<String>, &'a Value) {
    match schema.get("$ref").and_then(Value::as_str) {
        Some(reference) => {
            let target = reference
                .strip_prefix('#')
                .and_then(|p| doc.pointer(p))
                .unwrap_or(&Value::Null);
            (Some(reference.to_owned()), target)
        }
        None => (None, schema),
    }
}

fn types(schema: &Map<String, Value>) -> BTreeSet<String> {
    match schema.get("type") {
        Some(Value::String(t)) => BTreeSet::from([t.clone()]),
        Some(Value::Array(ts)) => ts
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
        _ => BTreeSet::new(),
    }
}

fn required(schema: &Map<String, Value>) -> BTreeSet<String> {
    schema
        .get("required")
        .and_then(Value::as_array)
        .map(|r| {
            r.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn list<'a>(doc: &'a Value, key: &str) -> &'a [Value] {
    doc.get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

/// Every difference between the released schema `old` and `new`.
pub fn changes(old: &Value, new: &Value) -> Vec<Change> {
    let mut w = Walker {
        old,
        new,
        changes: Vec::new(),
        seen: BTreeSet::new(),
    };
    if old.pointer("/info/description") != new.pointer("/info/description") {
        w.push(Bump::Patch, "info", "description changed");
    }
    let null = Value::Null;
    w.compare_named(
        "method",
        list(old, "methods"),
        list(new, "methods"),
        |w, o, n, name| {
            let (op, np) = (
                o.get("x-params").unwrap_or(&null),
                n.get("x-params").unwrap_or(&null),
            );
            w.compare(op, np, Direction::Input, &format!("{name} params"));
            let (or, nr) = (
                o.pointer("/result/schema").unwrap_or(&null),
                n.pointer("/result/schema").unwrap_or(&null),
            );
            w.compare(or, nr, Direction::Output, &format!("{name} result"));
            if o.get("errors") != n.get("errors") {
                w.push(Bump::Minor, name, "error list changed");
            }
        },
    );
    w.compare_named(
        "event",
        list(old, "x-events"),
        list(new, "x-events"),
        |w, o, n, name| {
            if o.get("x-topic") != n.get("x-topic") {
                w.push(Bump::Major, name, "topic changed");
            }
            let (op, np) = (
                o.get("x-payload").unwrap_or(&null),
                n.get("x-payload").unwrap_or(&null),
            );
            w.compare(op, np, Direction::Output, &format!("{name} payload"));
        },
    );

    let errors = |doc: &Value| -> Map<String, Value> {
        doc.pointer("/components/errors")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default()
    };
    let (old_errors, new_errors) = (errors(old), errors(new));
    for (name, o) in &old_errors {
        let at = format!("error {name}");
        match new_errors.get(name) {
            None => w.push(Bump::Major, &at, "removed"),
            Some(n) if o.get("code") != n.get("code") => w.push(Bump::Major, &at, "number changed"),
            Some(n) if o != n => w.push(Bump::Patch, &at, "message changed"),
            Some(_) => {}
        }
    }
    for name in new_errors.keys().filter(|n| !old_errors.contains_key(*n)) {
        w.push(Bump::Minor, &format!("error {name}"), "added");
    }
    let error_data = serde_json::json!({ "$ref": "#/components/schemas/ErrorData" });
    w.compare(&error_data, &error_data, Direction::Output, "ErrorData");
    w.changes
}

fn version(doc: &Value) -> Option<(u64, u64, u64)> {
    let text = doc.pointer("/info/version")?.as_str()?;
    let mut parts = text.split('.').map(|p| p.parse::<u64>().ok());
    let v = (parts.next()??, parts.next()??, parts.next()??);
    parts.next().is_none().then_some(v)
}

/// Passes when `new`'s protocol version is bumped at least as much as its changes from `old` need. Returns a
/// one-line summary, or the problems.
pub fn check(old: &Value, new: &Value) -> Result<String, Vec<String>> {
    let (Some(from), Some(to)) = (version(old), version(new)) else {
        return Err(vec![
            "version: `info.version` must be MAJOR.MINOR.PATCH in both schemas".into(),
        ]);
    };
    let show = |(a, b, c): (u64, u64, u64)| format!("{a}.{b}.{c}");
    let bumped = if to < from {
        return Err(vec![format!(
            "version: protocol {} is older than the released {}",
            show(to),
            show(from)
        )]);
    } else if to.0 > from.0 {
        Bump::Major
    } else if to.1 > from.1 {
        Bump::Minor
    } else if to.2 > from.2 {
        Bump::Patch
    } else {
        Bump::None
    };
    let changes = changes(old, new);
    let needed = changes.iter().map(|c| c.bump).max().unwrap_or(Bump::None);
    if bumped >= needed {
        return Ok(format!(
            "protocol {} → {}: {} changes need {needed} bump, and it has {bumped} bump",
            show(from),
            show(to),
            changes.len()
        ));
    }
    let mut problems = vec![format!(
        "version: protocol {} → {} is {bumped} bump, but the changes need {needed} bump",
        show(from),
        show(to)
    )];
    problems.extend(
        changes
            .iter()
            .filter(|c| c.bump > bumped)
            .map(|c| format!("{}: {}: {}", c.bump.label(), c.at, c.what)),
    );
    Err(problems)
}
