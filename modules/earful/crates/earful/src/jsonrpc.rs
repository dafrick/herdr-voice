//! JSON-RPC 2.0 framing: one request, response or notification per WebSocket text frame. Batches are not
//! supported (one message per frame, ADR 0009).

use earful_proto::errors::{ErrorCode, ErrorData};
use earful_proto::types::HelloParams;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Invalid JSON.
pub const PARSE_ERROR: i64 = -32700;
/// Not a valid request object.
pub const INVALID_REQUEST: i64 = -32600;
/// No such method, or not in this build yet.
pub const METHOD_NOT_FOUND: i64 = -32601;
/// The params do not fit the method.
pub const INVALID_PARAMS: i64 = -32602;
/// The service failed.
pub const INTERNAL_ERROR: i64 = -32603;

/// A request from a client. `id` is absent for a notification.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    /// Always `"2.0"`.
    pub jsonrpc: String,
    /// The call's id: a string, a number or null; absent for a notification.
    #[serde(default)]
    pub id: Option<Value>,
    /// The method name.
    pub method: String,
    /// The params; `{}` when absent.
    #[serde(default)]
    pub params: Option<Value>,
}

/// A JSON-RPC error object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcError {
    /// The number: a protocol code (1001…) or a standard one.
    pub code: i64,
    /// A short English text.
    pub message: String,
    /// For protocol errors, an `ErrorData`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl RpcError {
    /// A standard JSON-RPC error without data.
    pub fn standard(code: i64, message: impl Into<String>) -> Self {
        RpcError {
            code,
            message: message.into(),
            data: None,
        }
    }

    /// A protocol error with its data.
    pub fn protocol(data: ErrorData) -> Self {
        let code = data.code;
        RpcError {
            code: code.number().unwrap_or(INTERNAL_ERROR),
            message: code.message().into(),
            data: serde_json::to_value(&data).ok(),
        }
    }

    /// A protocol error with only its code.
    pub fn code(code: ErrorCode) -> Self {
        Self::protocol(ErrorData::new(code))
    }

    /// The `ErrorData` of a protocol error, if it has one.
    pub fn error_data(&self) -> Option<ErrorData> {
        serde_json::from_value(self.data.clone()?).ok()
    }
}

/// A response to a request.
#[derive(Debug, Serialize, Deserialize)]
pub struct Response {
    /// Always `"2.0"`.
    pub jsonrpc: String,
    /// The request's id, or null when it could not be read.
    pub id: Value,
    /// The result, on success.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    /// The error, on failure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

impl Response {
    /// A successful response.
    pub fn ok(id: Value, result: Value) -> Self {
        Response {
            jsonrpc: "2.0".into(),
            id,
            result: Some(result),
            error: None,
        }
    }

    /// A failed response.
    pub fn err(id: Value, error: RpcError) -> Self {
        Response {
            jsonrpc: "2.0".into(),
            id,
            result: None,
            error: Some(error),
        }
    }

    /// The JSON text of the response.
    pub fn to_text(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| {
            r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Internal error"}}"#
                .into()
        })
    }
}

/// The JSON text of a notification (an event).
pub fn notification(method: &str, params: &impl Serialize) -> String {
    serde_json::json!({"jsonrpc": "2.0", "method": method, "params": params}).to_string()
}

/// Reads one message as a request. On failure, returns the error response to send (id null when the id could
/// not be read).
pub fn parse_request(text: &str) -> Result<Request, Box<Response>> {
    let value: Value = serde_json::from_str(text).map_err(|_| {
        Box::new(Response::err(
            Value::Null,
            RpcError::standard(PARSE_ERROR, "Parse error"),
        ))
    })?;
    // `"id": null` is a request (JSON-RPC 2.0 allows a null id); only a missing id makes a notification. serde
    // reads both as `None`, so the member is taken from the object itself.
    let id_member = value.get("id").cloned();
    let id = id_member.clone().unwrap_or(Value::Null);
    let invalid = |id: Value| {
        Box::new(Response::err(
            id,
            RpcError::standard(INVALID_REQUEST, "Invalid request"),
        ))
    };
    let mut request: Request = serde_json::from_value(value).map_err(|_| invalid(id.clone()))?;
    request.id = id_member;
    let id_ok = matches!(
        request.id,
        None | Some(Value::Null | Value::String(_) | Value::Number(_))
    );
    if request.jsonrpc != "2.0" || !id_ok {
        return Err(invalid(if id_ok { id } else { Value::Null }));
    }
    Ok(request)
}

/// The largest first message: a `hello` is a few hundred bytes. Anything bigger is refused before it is parsed,
/// so a connection that has not proved the token cannot make the service parse up to
/// [`MAX_MESSAGE_BYTES`](crate::server::MAX_MESSAGE_BYTES).
pub const MAX_HELLO_BYTES: usize = 4 * 1024;
/// The longest token `hello` may carry; the service's is 64 hex digits.
pub(crate) const MAX_TOKEN_CHARS: usize = 64;

/// The only first message the service reads: a JSON-RPC `hello` request, parsed straight into its types rather
/// than into a [`Value`], so a connection that has not proved the token cannot make the service build a large
/// JSON tree. An `id` is required (`null` is one, as JSON-RPC allows).
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct HelloRequest {
    jsonrpc: String,
    #[serde(deserialize_with = "present")]
    id: Value,
    method: String,
    params: HelloParams,
}

/// Reads a member that must be there, `null` included: serde would otherwise take a missing one for `null`.
fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Value, D::Error> {
    serde::Deserialize::deserialize(d)
}

/// Reads the first message as a `hello` request; `None` for anything else. The fuzz target `hello` runs it on
/// arbitrary text (harden-dependency-use design 11).
pub fn parse_hello(text: &str) -> Option<(Value, HelloParams)> {
    if text.len() > MAX_HELLO_BYTES {
        return None;
    }
    let request: HelloRequest = serde_json::from_str(text).ok()?;
    let id_ok = matches!(
        request.id,
        Value::Null | Value::String(_) | Value::Number(_)
    );
    let ok = request.jsonrpc == "2.0"
        && id_ok
        && request.method == <earful_proto::rpc::Hello as earful_proto::rpc::Method>::NAME
        && request.params.token.chars().count() <= MAX_TOKEN_CHARS;
    ok.then_some((request.id, request.params))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_request() {
        let req =
            parse_request(r#"{"jsonrpc":"2.0","id":1,"method":"hello","params":{}}"#).unwrap();
        assert_eq!(req.method, "hello");
        assert_eq!(req.id, Some(Value::from(1)));
        let null = parse_request(r#"{"jsonrpc":"2.0","id":null,"method":"x"}"#).unwrap();
        assert_eq!(null.id, Some(Value::Null));
        let notification = parse_request(r#"{"jsonrpc":"2.0","method":"x"}"#).unwrap();
        assert_eq!(notification.id, None);
    }

    #[test]
    fn rejects_bad_messages() {
        let err = |text: &str| parse_request(text).unwrap_err().error.unwrap().code;
        assert_eq!(err("{"), PARSE_ERROR);
        assert_eq!(err("[]"), INVALID_REQUEST);
        assert_eq!(
            err(r#"{"jsonrpc":"1.0","id":1,"method":"x"}"#),
            INVALID_REQUEST
        );
        assert_eq!(
            err(r#"{"jsonrpc":"2.0","id":{},"method":"x"}"#),
            INVALID_REQUEST
        );
    }

    #[test]
    fn protocol_error_carries_its_data() {
        let error = RpcError::code(ErrorCode::Busy);
        assert_eq!(error.code, 1003);
        assert_eq!(error.error_data().unwrap().code, ErrorCode::Busy);
    }
}
