//! Wire format of protocol 1.0.0: each type reads the JSON written in `docs/architecture.md` §4 and writes it
//! back unchanged.

use earful_proto::errors::{ErrorCode, ErrorData};
use earful_proto::types::*;

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

/// `value` parses as `T` and serializes back to the same JSON.
fn round_trip<T: Serialize + DeserializeOwned + std::fmt::Debug + PartialEq>(value: Value) -> T {
    let parsed: T = serde_json::from_value(value.clone()).expect("parses");
    assert_eq!(serde_json::to_value(&parsed).expect("serializes"), value);
    parsed
}

#[test]
fn hello() {
    round_trip::<HelloParams>(json!({
        "token": "abc", "client": {"name": "herdr-voice", "version": "0.1.0"}, "protocol": "1.0"
    }));
    let result = round_trip::<HelloResult>(json!({
        "service_version": "0.1.0", "protocol": "1.0.0", "features": [],
        "sinks": ["return", "clipboard", "herdr-terminal"], "backend": "cpu", "backends": ["cpu", "vulkan"]
    }));
    assert_eq!(result.sinks[2], Sink::HerdrTerminal);
    // A service before 1.3 lists no backends.
    let old: HelloResult = serde_json::from_value(json!({
        "service_version": "0.1.0", "protocol": "1.2.0", "features": [], "sinks": [], "backend": "cpu"
    }))
    .expect("a 1.2 hello parses");
    assert!(old.backends.is_empty());
}

#[test]
fn dictation_start() {
    let p = round_trip::<DictationStartParams>(json!({
        "sink": "herdr-terminal", "target": {"terminal": "t7", "machine": "box"}, "limit_s": 60
    }));
    assert_eq!(p.target.and_then(|t| t.machine).as_deref(), Some("box"));
    let p = round_trip::<DictationStartParams>(json!({"sink": "return"}));
    assert_eq!(p.target, None);
    round_trip::<DictationStartResult>(json!({"id": "s1"}));
}

#[test]
fn state_idle_and_recording() {
    let idle = round_trip::<State>(json!({"sessions": [], "last_outcome": null}));
    assert!(idle.needs.is_empty());
    round_trip::<State>(json!({"sessions": [], "last_outcome": null, "needs": ["model"]}));
    let busy = round_trip::<State>(json!({
        "sessions": [{
            "id": "s1", "state": "recording", "owner": "cli", "started_at": "2026-12-16T10:00:00Z",
            "recorded_ms": 1200, "limit_ms": 300000, "target_label": "t7", "device": "default"
        }],
        "last_outcome": {
            "id": "s0", "code": "fallback_copied", "reason": "target_gone",
            "notes": [{"code": "joined_lines"}], "at": "2026-12-16T09:59:00Z"
        }
    }));
    assert_eq!(busy.sessions[0].state, SessionState::Recording);
}

#[test]
fn every_outcome_note_and_reason_name() {
    let codes = json!([
        "inserted",
        "returned",
        "copied",
        "fallback_copied",
        "kept",
        "no_speech",
        "cancelled",
        "error_no_mic",
        "error_mic",
        "error_model",
        "error_internal"
    ]);
    round_trip::<Vec<OutcomeCode>>(codes);
    round_trip::<Vec<NoteCode>>(json!([
        "joined_lines",
        "mic_lost",
        "device_fallback",
        "unconfirmed",
        "gpu_fallback"
    ]));
    round_trip::<Vec<Reason>>(json!([
        "target_gone",
        "insert_failed",
        "too_large",
        "clipboard_unavailable"
    ]));
    round_trip::<Vec<SessionState>>(json!([
        "starting",
        "recording",
        "transcribing",
        "delivering"
    ]));
    round_trip::<Vec<Topic>>(json!(["state", "level", "result", "models", "devices"]));
}

#[test]
fn values_from_later_minor_versions_decode_as_unknown() {
    // A 1.0 client (the CLI, earful-client) must keep working with a 1.1 service (ADR 0010).
    assert_eq!(
        serde_json::from_value::<SessionState>(json!("paused")).expect("tolerated"),
        SessionState::Unknown
    );
    assert_eq!(
        serde_json::from_value::<OutcomeCode>(json!("sent")).expect("tolerated"),
        OutcomeCode::Unknown
    );
    assert_eq!(
        serde_json::from_value::<Reason>(json!("queue_full")).expect("tolerated"),
        Reason::Unknown
    );
    assert_eq!(
        serde_json::from_value::<NoteCode>(json!("cleanup_skipped")).expect("tolerated"),
        NoteCode::Unknown
    );
    assert_eq!(
        serde_json::from_value::<Need>(json!("gpu")).expect("tolerated"),
        Need::Unknown
    );
    let progress =
        serde_json::from_value::<ModelProgressState>(json!("paused")).expect("tolerated");
    assert_eq!(progress, ModelProgressState::Unknown);
    assert_eq!(
        serde_json::from_value::<Backend>(json!("metal")).expect("tolerated"),
        Backend::Unknown
    );
    assert_eq!(
        serde_json::from_value::<BackendChoice>(json!("npu")).expect("tolerated"),
        BackendChoice::Unknown
    );
    assert_eq!(
        serde_json::from_value::<Sink>(json!("file")).expect("tolerated"),
        Sink::Unknown
    );
    assert_eq!(
        serde_json::from_value::<ErrorCode>(json!("queue_full")).expect("tolerated"),
        ErrorCode::Unknown
    );
    let state: State = serde_json::from_value(json!({
        "sessions": [{
            "id": "s1", "state": "paused", "owner": "cli", "started_at": "2026-12-16T10:00:00Z",
            "recorded_ms": 1, "limit_ms": 2, "target_label": "t7", "device": "default", "paused_total_ms": 5
        }],
        "last_outcome": null, "needs": ["model", "gpu"]
    }))
    .expect("a 1.1 state decodes");
    assert_eq!(state.sessions[0].state, SessionState::Unknown);
    assert_eq!(state.needs, [Need::Model, Need::Unknown]);
}

#[test]
fn request_only_enums_stay_strict() {
    // The service refuses what it does not know in requests.
    assert!(serde_json::from_value::<Topic>(json!("history")).is_err());
    assert!(serde_json::from_value::<CopyVariant>(json!("original")).is_err());
}

#[test]
fn results_and_delivery() {
    round_trip::<ResultLastResult>(json!(null));
    round_trip::<ResultLastResult>(json!({
        "id": "s1", "text": "Ask Claude Code", "raw": "ask cloud code", "sink": "clipboard",
        "outcome": {"id": "s1", "code": "copied", "notes": [], "at": "2026-12-16T10:00:05Z"}
    }));
    round_trip::<ResultDeliverParams>(
        json!({"sink": "herdr-terminal", "target": {"terminal": "t3"}}),
    );
    round_trip::<Delivery>(json!({"code": "kept", "reason": "clipboard_unavailable", "notes": []}));
    let copy: ResultCopyParams = serde_json::from_value(json!({})).expect("defaults");
    assert_eq!(copy.variant, CopyVariant::Final);
    round_trip::<ResultCopyParams>(json!({"variant": "raw"}));
}

#[test]
fn config_and_patch() {
    round_trip::<Config>(json!({
        "model": "base", "language": "auto", "vocabulary": ["PostgreSQL"],
        "rules": [{"from": "cloud code", "to": "Claude Code"}], "limit_s": 300, "device": "system",
        "idle_exit_s": 600, "clipboard_clear_s": 60, "backend": "cpu", "clients": {"allowed_origins": []}
    }));
    // A protocol 1.1 service sends no `clipboard_clear_s`: it reads as the default.
    let old: Config = serde_json::from_value(json!({
        "model": "base", "language": "auto", "vocabulary": [], "rules": [], "limit_s": 300, "device": "system",
        "idle_exit_s": 600, "clients": {"allowed_origins": []}
    }))
    .expect("a 1.1 config parses");
    assert_eq!(old.clipboard_clear_s, CLIPBOARD_CLEAR_S_DEFAULT);
    // Nor does a 1.2 service send `backend`: it reads as `auto`.
    assert_eq!(old.backend, BackendChoice::Auto);
    let set = round_trip::<ConfigSetParams>(json!({"patch": {"backend": "gpu"}}));
    assert_eq!(set.patch.backend, Some(BackendChoice::Gpu));
    let set = round_trip::<ConfigSetParams>(json!({"patch": {"model": "small.en"}}));
    assert_eq!(set.patch.language, None);
    // Nested settings are patched key by key.
    let set = round_trip::<ConfigSetParams>(json!({"patch": {"clients": {}}}));
    assert_eq!(set.patch.clients.and_then(|c| c.allowed_origins), None);
    let stop: ServiceStopParams = serde_json::from_value(json!({})).expect("defaults");
    assert!(!stop.now);
}

#[test]
fn devices_models_and_events() {
    round_trip::<DevicesListResult>(json!([{"name": "USB mic", "default": false}]));
    round_trip::<ModelsListResult>(json!([
        {"id": "base", "size_bytes": 147951465, "english_only": false, "installed": true, "selected": true, "companion": false}
    ]));
    round_trip::<ModelProgress>(json!({
        "id": "base", "state": "failed", "received_bytes": 10, "total_bytes": 20, "detail": "checksum mismatch"
    }));
    round_trip::<EventsSubscribeParams>(json!({"topics": ["state", "level"]}));
    round_trip::<Level>(
        json!({"id": "s1", "levels": [0.0, 0.125, 0.25, 0.5, 0.75, 1.0, 0.5, 0.0]}),
    );
    assert!(serde_json::from_value::<Level>(json!({"id": "s1", "levels": [0.5]})).is_err());
}

#[test]
fn device_tests() {
    let all: DevicesMonitorParams = serde_json::from_value(json!({})).expect("defaults");
    assert_eq!(all.devices, None);
    round_trip::<DevicesMonitorParams>(json!({"devices": ["USB mic"]}));
    round_trip::<DevicesMonitorResult>(json!({"test_id": "t-1a2b"}));
    round_trip::<DeviceLevels>(json!({
        "test_id": "t-1a2b",
        "devices": [
            {"name": "USB mic", "levels": [0.0, 0.125, 0.25, 0.5, 0.75, 1.0, 0.5, 0.0]},
            {"name": "Gone", "levels": [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], "detail": "not found"}
        ],
        "ended": false
    }));
    assert!(serde_json::from_value::<DeviceLevel>(json!({"name": "x", "levels": [0.5]})).is_err());
}

#[test]
fn errors() {
    let mut busy = ErrorData::new(ErrorCode::Busy);
    busy.owner = Some("T3 Code".into());
    busy.target_label = Some("t7".into());
    assert_eq!(
        serde_json::to_value(&busy).expect("serializes"),
        json!({"code": "busy", "owner": "T3 Code", "target_label": "t7"})
    );
    round_trip::<ErrorData>(json!({
        "code": "protocol_too_new", "service_protocol": "2.0.0", "client_protocol": "1.3"
    }));
    for code in ErrorCode::ALL {
        assert_eq!(
            serde_json::to_value(code).expect("serializes"),
            json!(code.name())
        );
    }
    let mut numbers: Vec<i64> = ErrorCode::ALL.iter().filter_map(|c| c.number()).collect();
    numbers.sort_unstable();
    numbers.dedup();
    assert_eq!(
        numbers.len(),
        ErrorCode::ALL.len(),
        "every code has a number and numbers are unique"
    );
    let mut names: Vec<&str> = ErrorCode::ALL.iter().map(|c| c.name()).collect();
    names.sort_unstable();
    names.dedup();
    assert_eq!(names.len(), ErrorCode::ALL.len(), "names are unique");
    assert!(!ErrorCode::ALL.contains(&ErrorCode::Unknown));
    assert_eq!(ErrorCode::Unknown.number(), None);
}

#[test]
fn targets_are_terminal_ids_and_machine_names() {
    let t = |terminal: &str, machine: Option<&str>| Target {
        terminal: terminal.into(),
        machine: machine.map(Into::into),
    };
    for good in [
        t("t1", None),
        t("t7", Some("box")),
        t("t1b", None),
        t("t9zz", Some("can-desktop")),
        t("t10", Some("w_2.b")),
    ] {
        assert!(good.is_valid(), "{good:?}");
    }
    let long_machine = "a".repeat(33);
    for bad in [
        t("", None),
        t("t", None),
        t("t0", None),
        t("t1a", None),
        t("T7", None),
        t("reviewer", None),
        t("box/t7", None),
        t("t7 ", None),
        t(&format!("t1{}", "0".repeat(15)), None),
        t("t7", Some("")),
        t("t7", Some("Box")),
        t("t7", Some("-x")),
        t("t7", Some("a/b")),
        t("t7", Some(&long_machine)),
    ] {
        assert!(!bad.is_valid(), "{bad:?}");
    }
}
