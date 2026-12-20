//! `jsonrpc::parse_request` on arbitrary text: it never panics, what it accepts is a JSON-RPC 2.0 request with a
//! valid id, and what it refuses gets a response that serializes.
#![no_main]

#[path = "../../crates/earful/src/jsonrpc.rs"]
#[expect(dead_code, reason = "a target uses one of the parser's functions")]
mod jsonrpc;

use serde_json::Value;

libfuzzer_sys::fuzz_target!(|text: &str| {
    match jsonrpc::parse_request(text) {
        Ok(request) => {
            assert_eq!(request.jsonrpc, "2.0");
            assert!(matches!(
                request.id,
                None | Some(Value::Null | Value::String(_) | Value::Number(_))
            ));
        }
        Err(response) => {
            serde_json::to_string(&response).expect("an error response serializes");
        }
    }
});
