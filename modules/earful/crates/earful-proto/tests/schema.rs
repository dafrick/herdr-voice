//! The checked-in schema is what earful-proto generates (the snapshot), and drift is reported with the fix.

use std::path::PathBuf;

use earful_proto::openrpc::{self, SCHEMA_PATH};
use earful_proto::rpc::{EVENTS, METHODS};
use serde_json::Value;

fn checked_in() -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(SCHEMA_PATH);
    std::fs::read_to_string(path).expect("the schema is checked in")
}

#[test]
fn snapshot_matches_the_checked_in_schema() {
    assert_eq!(
        openrpc::check(Some(&checked_in()), SCHEMA_PATH),
        Ok(()),
        "run `just schema-gen`"
    );
}

#[test]
fn drift_is_caught_and_names_the_fix() {
    // A contributor added a field to Session without regenerating: the checked-in file lacks it.
    let mut stale: Value = serde_json::from_str(&checked_in()).expect("JSON");
    stale["components"]["schemas"]["Session"]["properties"]
        .as_object_mut()
        .expect("Session has properties")
        .remove("device");
    let stale = serde_json::to_string_pretty(&stale).expect("serializes") + "\n";
    let problem = openrpc::check(Some(&stale), SCHEMA_PATH).expect_err("drift fails");
    assert!(
        problem.starts_with("schema/earful.openrpc.json:"),
        "{problem}"
    );
    assert!(problem.contains("schema.drift"), "{problem}");
    assert!(problem.contains("run `just schema-gen`"), "{problem}");

    let missing = openrpc::check(None, SCHEMA_PATH).expect_err("missing fails");
    assert!(missing.contains("run `just schema-gen`"), "{missing}");
}

#[test]
fn records_the_protocol_version() {
    let doc = openrpc::document();
    assert_eq!(doc["info"]["version"], "1.0.0");
    assert_eq!(doc["openrpc"], openrpc::OPENRPC_VERSION);
}

#[test]
fn has_every_method_and_event_of_protocol_1_0_0() {
    let names: Vec<&str> = METHODS.iter().map(|m| m.name).collect();
    for name in [
        "hello",
        "dictation.start",
        "dictation.finish",
        "dictation.cancel",
        "devices.list",
        "dictation.status",
        "events.subscribe",
        "result.last",
        "result.deliver",
        "result.copy",
        "result.clear",
        "service.stop",
        "config.get",
        "config.set",
        "models.list",
        "models.install",
        "models.remove",
    ] {
        assert!(names.contains(&name), "missing method {name}");
    }
    assert_eq!(names.len(), 17, "protocol 1.0.0 has exactly these methods");
    let events: Vec<&str> = EVENTS.iter().map(|e| e.name).collect();
    assert_eq!(
        events,
        ["event.state", "event.level", "event.result", "event.models"]
    );
}

#[test]
fn every_reference_resolves() {
    fn walk(doc: &Value, v: &Value) {
        match v {
            Value::Object(map) => {
                if let Some(Value::String(r)) = map.get("$ref") {
                    let pointer = r.strip_prefix('#').expect("local reference");
                    assert!(doc.pointer(pointer).is_some(), "dangling {r}");
                }
                map.values().for_each(|x| walk(doc, x));
            }
            Value::Array(list) => list.iter().for_each(|x| walk(doc, x)),
            _ => {}
        }
    }
    let doc = openrpc::document();
    walk(&doc, &doc);
    assert!(
        !openrpc::render().contains("$defs"),
        "definitions live under components/schemas"
    );
}

#[test]
fn params_are_listed_by_name() {
    let doc = openrpc::document();
    let start = doc["methods"]
        .as_array()
        .expect("methods")
        .iter()
        .find(|m| m["name"] == "dictation.start");
    let params = start.expect("dictation.start")["params"]
        .as_array()
        .expect("params")
        .clone();
    let sink = params.iter().find(|p| p["name"] == "sink").expect("sink");
    assert_eq!(sink["required"], true);
    let target = params
        .iter()
        .find(|p| p["name"] == "target")
        .expect("target");
    assert_eq!(target["required"], false);
}
