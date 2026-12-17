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
    assert_eq!(doc["info"]["version"], earful_proto::PROTOCOL_VERSION);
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
        "models.cancel",
        "devices.monitor",
        "devices.unmonitor",
    ] {
        assert!(names.contains(&name), "missing method {name}");
    }
    assert_eq!(names.len(), 20, "protocol 1.0.0 has exactly these methods");
    let events: Vec<&str> = EVENTS.iter().map(|e| e.name).collect();
    assert_eq!(
        events,
        [
            "event.state",
            "event.level",
            "event.result",
            "event.models",
            "event.devices"
        ]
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

#[test]
fn optional_fields_are_absent_not_null() {
    // Fields the service leaves out are optional, not nullable; only `State.last_outcome` is sent as null.
    fn walk(at: &str, v: &Value, nullable: &mut Vec<String>) {
        match v {
            Value::Object(map) => {
                let required: Vec<&str> = map
                    .get("required")
                    .and_then(Value::as_array)
                    .map(|r| r.iter().filter_map(Value::as_str).collect())
                    .unwrap_or_default();
                if let Some(Value::Object(props)) = map.get("properties") {
                    for (name, schema) in props {
                        let text = schema.to_string();
                        if !required.contains(&name.as_str()) && text.contains("\"null\"") {
                            nullable.push(format!("{at}.{name}"));
                        }
                    }
                }
                for (k, x) in map {
                    walk(&format!("{at}/{k}"), x, nullable);
                }
            }
            Value::Array(list) => list.iter().for_each(|x| walk(at, x, nullable)),
            _ => {}
        }
    }
    let doc = openrpc::document();
    let mut nullable = Vec::new();
    walk("", &doc["components"], &mut nullable);
    assert!(nullable.is_empty(), "optional and nullable: {nullable:?}");
    let last = &doc["components"]["schemas"]["State"]["properties"]["last_outcome"];
    assert!(
        last.to_string().contains("\"null\""),
        "last_outcome stays nullable"
    );
}

#[test]
fn unknown_catch_all_is_not_in_the_schema() {
    assert!(!openrpc::render().contains("\"unknown\""));
}

#[test]
fn config_patch_has_no_required_field_at_any_depth() {
    let doc = openrpc::document();
    let schemas = &doc["components"]["schemas"];
    for name in ["ConfigPatch", "ClientsPatch"] {
        assert!(
            schemas[name]["required"].is_null(),
            "{name} has required fields"
        );
    }
}
