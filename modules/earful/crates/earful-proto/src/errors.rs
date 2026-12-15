//! Protocol errors. A failed call returns a JSON-RPC error whose `code` is the number of an [`ErrorCode`], whose
//! `message` is a short English text and whose `data` is an [`ErrorData`] naming the code again as a string.
//! The standard JSON-RPC codes (-32700 to -32600) are used for malformed messages, unknown methods and invalid
//! params.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::types::Reason;

/// Why a call failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// The client needs a newer protocol than the service speaks.
    ProtocolTooOld,
    /// The client is for an older major version than the service speaks.
    ProtocolTooNew,
    /// A dictation is active; names its owner and target.
    Busy,
    /// No active session has that id.
    SessionNotFound,
    /// The target terminal does not exist.
    TargetNotFound,
    /// This build or machine cannot deliver to that sink.
    SinkUnavailable,
    /// No usable model is installed.
    ErrorModel,
    /// There is no kept result (or none with that id).
    NoResult,
    /// The desktop gives Earful no clipboard access.
    ClipboardUnavailable,
    /// The catalogue has no model with that id.
    ModelNotFound,
    /// A config value is not valid; `detail` names it.
    InvalidConfig,
}

impl ErrorCode {
    /// Every code, in the order of their numbers.
    pub const ALL: [ErrorCode; 11] = [
        ErrorCode::ProtocolTooOld,
        ErrorCode::ProtocolTooNew,
        ErrorCode::Busy,
        ErrorCode::SessionNotFound,
        ErrorCode::TargetNotFound,
        ErrorCode::SinkUnavailable,
        ErrorCode::ErrorModel,
        ErrorCode::NoResult,
        ErrorCode::ClipboardUnavailable,
        ErrorCode::ModelNotFound,
        ErrorCode::InvalidConfig,
    ];

    /// The JSON-RPC error number. Numbers are fixed once released, like every other name in the protocol.
    pub const fn number(self) -> i64 {
        match self {
            ErrorCode::ProtocolTooOld => 1001,
            ErrorCode::ProtocolTooNew => 1002,
            ErrorCode::Busy => 1003,
            ErrorCode::SessionNotFound => 1004,
            ErrorCode::TargetNotFound => 1005,
            ErrorCode::SinkUnavailable => 1006,
            ErrorCode::ErrorModel => 1007,
            ErrorCode::NoResult => 1008,
            ErrorCode::ClipboardUnavailable => 1009,
            ErrorCode::ModelNotFound => 1010,
            ErrorCode::InvalidConfig => 1011,
        }
    }

    /// The wire name, such as `busy`.
    pub fn name(self) -> &'static str {
        match self {
            ErrorCode::ProtocolTooOld => "protocol_too_old",
            ErrorCode::ProtocolTooNew => "protocol_too_new",
            ErrorCode::Busy => "busy",
            ErrorCode::SessionNotFound => "session_not_found",
            ErrorCode::TargetNotFound => "target_not_found",
            ErrorCode::SinkUnavailable => "sink_unavailable",
            ErrorCode::ErrorModel => "error_model",
            ErrorCode::NoResult => "no_result",
            ErrorCode::ClipboardUnavailable => "clipboard_unavailable",
            ErrorCode::ModelNotFound => "model_not_found",
            ErrorCode::InvalidConfig => "invalid_config",
        }
    }

    /// The default English message.
    pub fn message(self) -> &'static str {
        match self {
            ErrorCode::ProtocolTooOld => {
                "The client needs a newer protocol than this service speaks"
            }
            ErrorCode::ProtocolTooNew => {
                "The client is for an older protocol than this service speaks"
            }
            ErrorCode::Busy => "Another dictation is active",
            ErrorCode::SessionNotFound => "No active session has this id",
            ErrorCode::TargetNotFound => "The target terminal does not exist",
            ErrorCode::SinkUnavailable => "This sink is not available",
            ErrorCode::ErrorModel => "A model is needed",
            ErrorCode::NoResult => "There is no kept result",
            ErrorCode::ClipboardUnavailable => "The clipboard is not available",
            ErrorCode::ModelNotFound => "No model has this id",
            ErrorCode::InvalidConfig => "A setting is not valid",
        }
    }
}

/// The `data` of every protocol error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ErrorData {
    /// The error code as a string.
    pub code: ErrorCode,
    /// More detail, when there is any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<Reason>,
    /// Human-readable detail, such as the invalid setting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// For `busy`: the client that owns the active dictation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    /// For `busy`: where the active dictation's text goes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_label: Option<String>,
    /// For `protocol_too_old` and `protocol_too_new`: the protocol the service speaks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_protocol: Option<String>,
    /// For `protocol_too_old` and `protocol_too_new`: the protocol the client asked for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_protocol: Option<String>,
}

impl ErrorData {
    /// Data with only the code set.
    pub fn new(code: ErrorCode) -> Self {
        ErrorData {
            code,
            reason: None,
            detail: None,
            owner: None,
            target_label: None,
            service_protocol: None,
            client_protocol: None,
        }
    }
}
