//! The method and event tables of protocol 1.0.0. They are the single source for the schema
//! (`schema/earful.openrpc.json`), the TypeScript client and the service's dispatch: each method and event is a
//! type implementing [`Method`] or [`Event`], and [`METHODS`] and [`EVENTS`] list them with their descriptions.

use schemars::{JsonSchema, Schema, SchemaGenerator};
use serde::{Serialize, de::DeserializeOwned};

use crate::errors::ErrorCode;
use crate::types::*;

/// A call from a client to the service.
pub trait Method {
    /// The JSON-RPC method name.
    const NAME: &'static str;
    /// The `params` object.
    type Params: Serialize + DeserializeOwned + JsonSchema;
    /// The `result`.
    type Result: Serialize + DeserializeOwned + JsonSchema;
}

/// A notification from the service to subscribed clients.
pub trait Event {
    /// The JSON-RPC method name of the notification.
    const NAME: &'static str;
    /// The topic a client subscribes to with `events.subscribe`.
    const TOPIC: Topic;
    /// The notification's `params`.
    type Payload: Serialize + DeserializeOwned + JsonSchema;
}

/// One row of the method table.
#[derive(Debug, Clone, Copy)]
pub struct MethodInfo {
    /// The JSON-RPC method name.
    pub name: &'static str,
    /// What it does, for the schema.
    pub summary: &'static str,
    /// The schema name for the params when the type has none of its own.
    pub params_name: &'static str,
    /// The schema name for the result when the type has none of its own.
    pub result_name: &'static str,
    /// The params schema.
    pub params: fn(&mut SchemaGenerator) -> Schema,
    /// The result schema.
    pub result: fn(&mut SchemaGenerator) -> Schema,
    /// The protocol errors it may return.
    pub errors: &'static [ErrorCode],
}

/// One row of the event table.
#[derive(Debug, Clone, Copy)]
pub struct EventInfo {
    /// The JSON-RPC method name of the notification.
    pub name: &'static str,
    /// The topic it belongs to.
    pub topic: Topic,
    /// What it carries, for the schema.
    pub summary: &'static str,
    /// The schema name for the payload when the type has none of its own.
    pub payload_name: &'static str,
    /// The payload schema.
    pub payload: fn(&mut SchemaGenerator) -> Schema,
}

fn schema_of<T: JsonSchema>(generator: &mut SchemaGenerator) -> Schema {
    generator.subschema_for::<T>()
}

macro_rules! methods {
    ($($ty:ident = $name:literal ($params:ty => $result:ty) [$($err:ident),*] $summary:literal;)*) => {
        $(
            #[doc = $summary]
            #[derive(Debug, Clone, Copy)]
            pub struct $ty;

            impl Method for $ty {
                const NAME: &'static str = $name;
                type Params = $params;
                type Result = $result;
            }
        )*

        /// Every method, in the order of the architecture's table.
        pub const METHODS: &[MethodInfo] = &[$(MethodInfo {
            name: $name,
            summary: $summary,
            params_name: concat!(stringify!($ty), "Params"),
            result_name: concat!(stringify!($ty), "Result"),
            params: schema_of::<$params>,
            result: schema_of::<$result>,
            errors: &[$(ErrorCode::$err),*],
        }),*];
    };
}

macro_rules! events {
    ($($ty:ident = $name:literal [$topic:ident] ($payload:ty) $summary:literal;)*) => {
        $(
            #[doc = $summary]
            #[derive(Debug, Clone, Copy)]
            pub struct $ty;

            impl Event for $ty {
                const NAME: &'static str = $name;
                const TOPIC: Topic = Topic::$topic;
                type Payload = $payload;
            }
        )*

        /// Every event.
        pub const EVENTS: &[EventInfo] = &[$(EventInfo {
            name: $name,
            topic: Topic::$topic,
            summary: $summary,
            payload_name: concat!(stringify!($ty), "Payload"),
            payload: schema_of::<$payload>,
        }),*];
    };
}

methods! {
    Hello = "hello" (HelloParams => HelloResult) [ProtocolTooOld, ProtocolTooNew]
        "The first call on every connection: check the token and agree on the protocol.";
    DictationStart = "dictation.start" (DictationStartParams => DictationStartResult)
        [Busy, TargetNotFound, SinkUnavailable, ErrorModel]
        "Start recording a dictation that goes to `sink`.";
    DictationFinish = "dictation.finish" (DictationFinishParams => Empty) [SessionNotFound]
        "Stop recording, transcribe and deliver.";
    DictationCancel = "dictation.cancel" (DictationCancelParams => Empty) [SessionNotFound]
        "Discard a dictation; nothing is delivered and no result is kept.";
    DevicesList = "devices.list" (Empty => DevicesListResult) []
        "List the input devices.";
    DictationStatus = "dictation.status" (Empty => State) []
        "The current state, the same shape as `event.state`.";
    EventsSubscribe = "events.subscribe" (EventsSubscribeParams => Empty) []
        "Receive the events of the given topics on this connection.";
    ResultLast = "result.last" (Empty => ResultLastResult) []
        "The last result with its text, or null.";
    ResultDeliver = "result.deliver" (ResultDeliverParams => Delivery)
        [NoResult, TargetNotFound, SinkUnavailable]
        "Deliver a kept result again, to its first target or another.";
    ResultCopy = "result.copy" (ResultCopyParams => Empty) [NoResult, ClipboardUnavailable]
        "Copy a kept result to the clipboard through the service.";
    ResultClear = "result.clear" (Empty => Empty) []
        "Delete the kept result.";
    ServiceStop = "service.stop" (ServiceStopParams => Empty) []
        "Stop the service once active sessions finish, or at once with `now`.";
    ConfigGet = "config.get" (Empty => Config) []
        "The current settings.";
    ConfigSet = "config.set" (ConfigSetParams => Config) [Busy, InvalidConfig]
        "Change settings; refused while a dictation is active.";
    ModelsList = "models.list" (Empty => ModelsListResult) []
        "The model catalogue, with what is installed and selected.";
    ModelsInstall = "models.install" (ModelsInstallParams => Empty) [ModelNotFound]
        "Download, verify and select a model; progress comes as `event.models`. An installed model is checked against its checksum first, and downloaded again when it fails.";
    ModelsRemove = "models.remove" (ModelsRemoveParams => Empty) [ModelNotFound, Busy]
        "Delete an installed model; refused while it downloads or is in use by a dictation.";
    ModelsCancel = "models.cancel" (ModelsCancelParams => ModelsCancelResult) [ModelNotFound]
        "Cancel a model download, or the check of an installed model.";
    DevicesMonitor = "devices.monitor" (DevicesMonitorParams => DevicesMonitorResult) [Busy]
        "Test input devices: open them and send their live levels as `event.devices`, carrying the returned `test_id`, to this connection only; subscribe to topic `devices` first (`events.subscribe`), or the test holds the devices open for nothing. It runs until `devices.unmonitor`, the connection closes, a dictation starts, another `devices.monitor` (from any client) replaces it, or 60 s pass. Nothing is recorded or kept; only levels leave the device test. Refused with `busy` while a dictation is active.";
    DevicesUnmonitor = "devices.unmonitor" (Empty => Empty) []
        "Stop this connection's device test, if any, and close its devices.";
}

events! {
    EventState = "event.state" [State] (State)
        "The state, within 250 ms of every change.";
    EventLevel = "event.level" [Level] (Level)
        "Input levels at 10 Hz while recording.";
    EventResult = "event.result" [Result] (DictationResult)
        "A finished dictation with its text, only to the client that started it, always before the `event.state` in which that dictation has ended (since protocol 1.1.0).";
    EventModels = "event.models" [Models] (ModelProgress)
        "Model download progress.";
    EventDevices = "event.devices" [Devices] (DeviceLevels)
        "Live levels of the devices under test, at 10 Hz, only to the connection that asked (`devices.monitor`), with its `test_id`.";
}
