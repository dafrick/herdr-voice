//! `compat-check` cases (ADR 0010, repo-foundation "Protocol version matches the change"): fixture schemas made
//! by changing the current one.

use earful_proto::compat::{self, Bump};
use earful_proto::openrpc;
use serde_json::{Value, json};

fn current() -> Value {
    openrpc::document()
}

fn with_version(mut doc: Value, version: &str) -> Value {
    doc["info"]["version"] = json!(version);
    doc
}

fn schemas(doc: &mut Value) -> &mut serde_json::Map<String, Value> {
    doc["components"]["schemas"]
        .as_object_mut()
        .expect("schemas")
}

/// The current protocol version bumped by one patch, minor or major step: what a change on top of it needs.
fn bumped(part: usize) -> String {
    let mut v: Vec<u64> = earful_proto::PROTOCOL_VERSION
        .split('.')
        .map(|n| n.parse().expect("number"))
        .collect();
    v[part] += 1;
    for later in &mut v[part + 1..] {
        *later = 0;
    }
    format!("{}.{}.{}", v[0], v[1], v[2])
}

fn patch() -> String {
    bumped(2)
}

fn minor() -> String {
    bumped(1)
}

fn major() -> String {
    bumped(0)
}

#[test]
fn same_schema_needs_nothing() {
    assert!(compat::changes(&current(), &current()).is_empty());
    assert!(compat::check(&current(), &current()).is_ok());
}

#[test]
fn removed_field_needs_a_major_bump() {
    // The spec's case: the release has `target_label`, the change removes it and stays on 1.x.
    let released = current();
    let mut new = with_version(current(), &minor());
    schemas(&mut new)["Session"]["properties"]
        .as_object_mut()
        .expect("props")
        .remove("target_label");
    let problems = compat::check(&released, &new).expect_err("fails");
    assert!(
        problems[0].contains("needs a major bump") || problems[0].contains("need a major bump"),
        "{problems:?}"
    );
    assert!(
        problems
            .iter()
            .any(|p| p.contains("target_label") && p.contains("removed")),
        "{problems:?}"
    );
    assert!(compat::check(&released, &with_version(new, &major())).is_ok());
}

#[test]
fn added_optional_field_needs_a_minor_bump() {
    let released = current();
    let mut new = current();
    schemas(&mut new)["Session"]["properties"]["speech_ms"] = json!({"type": "integer"});
    let changes = compat::changes(&released, &new);
    assert_eq!(changes.iter().map(|c| c.bump).max(), Some(Bump::Minor));
    assert!(compat::check(&released, &with_version(new.clone(), &patch())).is_err());
    assert!(compat::check(&released, &with_version(new, &minor())).is_ok());
}

#[test]
fn new_required_request_field_needs_a_major_bump() {
    let released = current();
    let mut new = with_version(current(), &minor());
    let start = &mut schemas(&mut new)["DictationStartParams"];
    start["properties"]["send"] = json!({"type": "boolean"});
    start["required"]
        .as_array_mut()
        .expect("required")
        .push(json!("send"));
    assert!(compat::check(&released, &new).is_err());
}

#[test]
fn changed_type_needs_a_major_bump() {
    let released = current();
    let mut new = with_version(current(), &minor());
    schemas(&mut new)["Session"]["properties"]["recorded_ms"] = json!({"type": "string"});
    let problems = compat::check(&released, &new).expect_err("fails");
    assert!(
        problems
            .iter()
            .any(|p| p.contains("recorded_ms") && p.contains("type changed")),
        "{problems:?}"
    );
}

#[test]
fn enum_values_added_and_removed() {
    let released = current();
    let mut added = current();
    let states = schemas(&mut added)["SessionState"]["oneOf"]
        .as_array_mut()
        .expect("variants");
    states.insert(2, json!({"const": "paused", "type": "string"}));
    assert_eq!(
        compat::changes(&released, &added)
            .iter()
            .map(|c| c.bump)
            .max(),
        Some(Bump::Minor)
    );

    let mut removed = with_version(current(), &minor());
    schemas(&mut removed)["SessionState"]["oneOf"]
        .as_array_mut()
        .expect("variants")
        .remove(0);
    assert!(compat::check(&released, &removed).is_err());
}

#[test]
fn methods_added_and_removed() {
    let released = current();
    let mut added = current();
    let mut pause = added["methods"][2].clone();
    pause["name"] = json!("dictation.pause");
    added["methods"]
        .as_array_mut()
        .expect("methods")
        .push(pause);
    assert!(compat::check(&released, &with_version(added.clone(), &minor())).is_ok());
    assert!(
        compat::check(&released, &added).is_err(),
        "an added method needs a minor bump"
    );

    let mut removed = with_version(current(), "1.9.0");
    removed["methods"]
        .as_array_mut()
        .expect("methods")
        .retain(|m| m["name"] != "result.clear");
    assert!(compat::check(&released, &removed).is_err());
}

#[test]
fn descriptions_need_a_patch_bump() {
    let released = current();
    let mut new = current();
    schemas(&mut new)["Session"]["properties"]["device"]["description"] = json!("The microphone.");
    assert_eq!(
        compat::changes(&released, &new)
            .iter()
            .map(|c| c.bump)
            .max(),
        Some(Bump::Patch)
    );
    assert!(compat::check(&released, &new).is_err());
    assert!(compat::check(&released, &with_version(new, &patch())).is_ok());
}

#[test]
fn renamed_component_with_the_same_shape_is_no_change() {
    let released = current();
    let text = serde_json::to_string(&current())
        .expect("JSON")
        .replace("\"Target\"", "\"Terminal\"")
        .replace(
            "#/components/schemas/Target\"",
            "#/components/schemas/Terminal\"",
        );
    let new: Value = serde_json::from_str(&text).expect("JSON");
    assert!(
        compat::changes(&released, &new)
            .iter()
            .all(|c| c.bump <= Bump::Patch)
    );
}

#[test]
fn older_version_fails() {
    assert!(
        compat::check(
            &with_version(current(), "1.2.0"),
            &with_version(current(), "1.1.0")
        )
        .is_err()
    );
}

#[test]
fn new_shape_in_a_reply_needs_a_major_bump() {
    let released = current();
    let mut new = with_version(current(), &minor());
    schemas(&mut new)["ResultLastResult"]["anyOf"]
        .as_array_mut()
        .expect("variants")
        .push(json!({"type": "string"}));
    assert!(
        compat::check(&released, &new).is_err(),
        "old clients cannot ignore a new kind of reply"
    );
}

#[test]
fn new_shape_in_a_request_needs_a_minor_bump() {
    let mut released = current();
    schemas(&mut released)["DictationStartParams"]["properties"]["target"] =
        json!({"anyOf": [{"$ref": "#/components/schemas/Target"}]});
    let mut new = current();
    schemas(&mut new)["DictationStartParams"]["properties"]["target"] =
        json!({"anyOf": [{"$ref": "#/components/schemas/Target"}, {"type": "string"}]});
    let changes = compat::changes(&released, &new);
    assert_eq!(
        changes.iter().map(|c| c.bump).max(),
        Some(Bump::Minor),
        "{changes:?}"
    );
}
