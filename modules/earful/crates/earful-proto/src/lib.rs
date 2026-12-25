//! Earful protocol types and schema generation (ADR 0010).
//!
//! The protocol is JSON-RPC 2.0 over a local WebSocket (ADR 0009). [`types`] holds every payload, [`rpc`] the
//! method and event tables, [`errors`] the error codes; [`openrpc`] turns them into
//! `schema/earful.openrpc.json`, and [`compat`] compares two schemas to tell which version bump a change needs.
#![forbid(unsafe_code)]

pub mod compat;
pub mod errors;
pub mod openrpc;
pub mod rpc;
pub mod types;

/// The protocol version, `MAJOR.MINOR.PATCH`, separate from Earful's version and recorded in the schema.
pub const PROTOCOL_VERSION: &str = "1.4.1";
