//! Protocol errors. A failed call returns a JSON-RPC error whose `code` is the number of an [`ErrorCode`], whose
//! `message` is a short English text and whose `data` is an [`ErrorData`] naming the code again as a string.
//! The standard JSON-RPC codes (-32700 to -32600) are used for malformed messages, unknown methods and invalid
//! params.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::types::Reason;

macro_rules! error_codes {
    ($($(#[doc = $doc:literal])* $variant:ident = $name:literal, $number:literal, $message:literal;)*) => {
        /// Why a call failed.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
        pub enum ErrorCode {
            $(
                $(#[doc = $doc])*
                #[serde(rename = $name)]
                $variant,
            )*
            /// A code from a later minor version that this version does not know. Never sent; clients treat it
            /// as a generic failure.
            #[serde(other)]
            #[schemars(skip)]
            Unknown,
        }

        impl ErrorCode {
            /// Every code the service sends, in the order of their numbers.
            pub const ALL: &[ErrorCode] = &[$(ErrorCode::$variant),*];

            /// The JSON-RPC error number; none for `Unknown`. Numbers are fixed once released, like every other
            /// name in the protocol.
            pub const fn number(self) -> Option<i64> {
                match self {
                    $(ErrorCode::$variant => Some($number),)*
                    ErrorCode::Unknown => None,
                }
            }

            /// The wire name, such as `busy`.
            pub const fn name(self) -> &'static str {
                match self {
                    $(ErrorCode::$variant => $name,)*
                    ErrorCode::Unknown => "unknown",
                }
            }

            /// The default English message.
            pub const fn message(self) -> &'static str {
                match self {
                    $(ErrorCode::$variant => $message,)*
                    ErrorCode::Unknown => "The call failed",
                }
            }
        }
    };
}

error_codes! {
    /// The client needs a newer protocol than the service speaks.
    ProtocolTooOld = "protocol_too_old", 1001, "The client needs a newer protocol than this service speaks";
    /// The client is for an older major version than the service speaks.
    ProtocolTooNew = "protocol_too_new", 1002, "The client is for an older protocol than this service speaks";
    /// A dictation is active; names its owner and target.
    Busy = "busy", 1003, "Another dictation is active";
    /// No active session has that id.
    SessionNotFound = "session_not_found", 1004, "No active session has this id";
    /// The target terminal does not exist.
    TargetNotFound = "target_not_found", 1005, "The target terminal does not exist";
    /// This build or machine cannot deliver to that sink.
    SinkUnavailable = "sink_unavailable", 1006, "This sink is not available";
    /// No usable model is installed.
    ErrorModel = "error_model", 1007, "A model is needed";
    /// There is no kept result (or none with that id).
    NoResult = "no_result", 1008, "There is no kept result";
    /// The desktop gives Earful no clipboard access.
    ClipboardUnavailable = "clipboard_unavailable", 1009, "The clipboard is not available";
    /// The catalogue has no model with that id.
    ModelNotFound = "model_not_found", 1010, "No model has this id";
    /// A config value is not valid; `detail` names it.
    InvalidConfig = "invalid_config", 1011, "A setting is not valid";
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
