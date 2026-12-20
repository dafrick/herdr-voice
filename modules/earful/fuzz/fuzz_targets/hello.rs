//! The first message's parse (`jsonrpc::parse_hello`, design 5) on arbitrary bytes: it never panics, never reads
//! more than `MAX_HELLO_BYTES`, and what it accepts carries a token within the limit and an id a reply can echo.
#![no_main]

#[path = "../../crates/earful/src/jsonrpc.rs"]
#[expect(dead_code, reason = "a target uses one of the parser's functions")]
mod jsonrpc;

libfuzzer_sys::fuzz_target!(|bytes: &[u8]| {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return;
    };
    if let Some((id, params)) = jsonrpc::parse_hello(text) {
        assert!(text.len() <= jsonrpc::MAX_HELLO_BYTES);
        assert!(params.token.chars().count() <= jsonrpc::MAX_TOKEN_CHARS);
        assert!(id.is_null() || id.is_string() || id.is_number(), "{id}");
    }
});
