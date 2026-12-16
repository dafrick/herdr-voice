//! Builds the OpenRPC document, `schema/earful.openrpc.json`, from the method and event tables.
//!
//! Types come from `schemars`, with their definitions placed at `#/components/schemas`. Every method's params and
//! result and every event's payload is a named component, so generated clients can name them. Events are not part
//! of OpenRPC; they are listed under `x-events`.

use schemars::Schema;
use schemars::generate::SchemaSettings;
use serde_json::{Map, Value, json};

use crate::PROTOCOL_VERSION;
use crate::errors::{ErrorCode, ErrorData};
use crate::rpc::{EVENTS, METHODS};

/// The OpenRPC version the document follows.
pub const OPENRPC_VERSION: &str = "1.3.2";

/// Where the document is checked in, relative to the Earful module.
pub const SCHEMA_PATH: &str = "schema/earful.openrpc.json";

const COMPONENTS: &str = "#/components/schemas/";

const DESCRIPTION: &str = "JSON-RPC 2.0 over a WebSocket on 127.0.0.1, one message per text frame, at most \
1 MiB. The first call must be `hello` with the token. Protocol errors carry an `ErrorData` as `data`. Events \
(`x-events`) are notifications sent to connections that subscribed with `events.subscribe`. Clients must ignore \
fields, enum values and events they do not know. Generated from earful-proto; do not edit.";

/// The schema document of the current protocol.
pub fn document() -> Value {
    let mut generator = SchemaSettings::draft2020_12()
        .with(|s| s.definitions_path = "/components/schemas".into())
        .into_generator();
    let mut named = Map::new();

    let methods: Vec<(Value, String)> = METHODS
        .iter()
        .map(|m| {
            let params = name_schema(&mut named, m.params_name, (m.params)(&mut generator));
            let result = name_schema(&mut named, m.result_name, (m.result)(&mut generator));
            let mut method = json!({
                "name": m.name,
                "summary": m.summary,
                "paramStructure": "by-name",
                "x-params": component_ref(&params),
                "result": { "name": result, "schema": component_ref(&result) },
            });
            if !m.errors.is_empty() {
                let errors = m.errors.iter();
                method["errors"] = errors
                    .map(|e| json!({ "$ref": format!("#/components/errors/{}", e.name()) }))
                    .collect();
            }
            (method, params)
        })
        .collect();

    let events: Vec<Value> = EVENTS
        .iter()
        .map(|e| {
            let payload = name_schema(&mut named, e.payload_name, (e.payload)(&mut generator));
            json!({
                "name": e.name,
                "summary": e.summary,
                "x-topic": e.topic,
                "x-payload": component_ref(&payload),
            })
        })
        .collect();

    generator.subschema_for::<ErrorData>();
    let mut schemas = generator.take_definitions(true);
    schemas.append(&mut named);
    for schema in schemas.values_mut() {
        absent_not_null(schema);
    }
    for (name, schema) in schemas.iter_mut() {
        if let Value::Object(map) = schema {
            map.insert("title".into(), Value::String(name.clone()));
        }
    }

    // OpenRPC lists by-name params one by one; the whole params object stays available as `x-params`.
    let methods: Vec<Value> = methods
        .into_iter()
        .map(|(mut method, params)| {
            method["params"] = Value::Array(content_descriptors(&schemas[&params]));
            method
        })
        .collect();

    let errors: Map<String, Value> = ErrorCode::ALL
        .iter()
        .map(|e| {
            let error =
                json!({ "code": e.number(), "message": e.message(), "data": { "code": e.name() } });
            (e.name().to_owned(), error)
        })
        .collect();

    json!({
        "openrpc": OPENRPC_VERSION,
        "info": {
            "title": "Earful protocol",
            "version": PROTOCOL_VERSION,
            "description": DESCRIPTION,
            "license": { "name": "Apache-2.0" },
        },
        "methods": methods,
        "x-events": events,
        "components": { "schemas": schemas, "errors": errors },
    })
}

/// Optional fields are left out, never sent as null (`skip_serializing_if`), but schemars describes an `Option`
/// as nullable. Drops the null alternative from every property that is not required; required ones
/// (`State.last_outcome`) keep it.
fn absent_not_null(schema: &mut Value) {
    match schema {
        Value::Object(map) => {
            let required: Vec<String> = map
                .get("required")
                .and_then(Value::as_array)
                .map(|r| {
                    r.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            if let Some(Value::Object(properties)) = map.get_mut("properties") {
                for (name, property) in properties.iter_mut() {
                    if !required.contains(name) {
                        drop_null(property);
                    }
                }
            }
            map.values_mut().for_each(absent_not_null);
        }
        Value::Array(list) => list.iter_mut().for_each(absent_not_null),
        _ => {}
    }
}

fn drop_null(property: &mut Value) {
    let Some(map) = property.as_object_mut() else {
        return;
    };
    if let Some(Value::Array(types)) = map.get_mut("type") {
        types.retain(|t| t != "null");
        if types.len() == 1 {
            let only = types.remove(0);
            map.insert("type".into(), only);
        }
    }
    if let Some(Value::Array(variants)) = map.get("anyOf") {
        let rest: Vec<Value> = variants
            .iter()
            .filter(|v| v.get("type") != Some(&json!("null")))
            .cloned()
            .collect();
        if rest.len() == 1 {
            map.remove("anyOf");
            if let Value::Object(only) = &rest[0] {
                for (k, v) in only {
                    map.insert(k.clone(), v.clone());
                }
            }
        } else {
            map.insert("anyOf".into(), Value::Array(rest));
        }
    }
}

fn component_ref(name: &str) -> Value {
    json!({ "$ref": format!("{COMPONENTS}{name}") })
}

/// Registers `schema` under `name` unless it already is a plain reference to a component; returns the
/// component's name.
fn name_schema(named: &mut Map<String, Value>, name: &str, schema: Schema) -> String {
    let value = schema.to_value();
    if let Some(reference) = value.get("$ref").and_then(Value::as_str)
        && value.as_object().is_some_and(|m| m.len() == 1)
        && let Some(component) = reference.strip_prefix(COMPONENTS)
    {
        return component.to_owned();
    }
    named.insert(name.to_owned(), value);
    name.to_owned()
}

/// One OpenRPC content descriptor per property of a params object, in name order (see [`render`]).
fn content_descriptors(params: &Value) -> Vec<Value> {
    let required: Vec<&str> = params
        .get("required")
        .and_then(Value::as_array)
        .map(|r| r.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let Some(properties) = params.get("properties").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut properties: Vec<_> = properties.iter().collect();
    properties.sort_by(|a, b| a.0.cmp(b.0));
    properties
        .into_iter()
        .map(|(name, schema)| {
            let mut schema = schema.clone();
            let description = schema.as_object_mut().and_then(|m| m.remove("description"));
            let mut descriptor = json!({
                "name": name,
                "required": required.contains(&name.as_str()),
                "schema": schema,
            });
            if let Some(description) = description {
                descriptor["description"] = description;
            }
            descriptor
        })
        .collect()
}

/// The document as it is written to disk: pretty JSON with sorted keys and a final newline. Keys are sorted
/// explicitly because a crate elsewhere in the workspace may turn on serde_json's `preserve_order` (toon-format
/// does), which would otherwise change the order depending on what is built together.
pub fn render() -> String {
    let mut document = document();
    document.sort_all_objects();
    let mut text = serde_json::to_string_pretty(&document).expect("a JSON value always serializes");
    text.push('\n');
    text
}

/// Compares a checked-in schema (`None` when the file is missing) with the generated one. `shown` is the path
/// printed in the problem, which tells the contributor how to fix it.
pub fn check(checked_in: Option<&str>, shown: &str) -> Result<(), String> {
    let expected = render();
    let Some(actual) = checked_in else {
        return Err(format!(
            "{shown}:1: schema.drift: the schema is missing; run `just schema-gen`"
        ));
    };
    if actual == expected {
        return Ok(());
    }
    let line = actual
        .lines()
        .zip(expected.lines())
        .position(|(a, b)| a != b)
        .unwrap_or_else(|| actual.lines().count().min(expected.lines().count()))
        + 1;
    Err(format!(
        "{shown}:{line}: schema.drift: the schema is out of date with earful-proto; run `just schema-gen`"
    ))
}
