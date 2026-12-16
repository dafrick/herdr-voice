//! Text stages after recognition: the `replace` stage of the pipeline (ADR 0015).

mod rules;

pub use rules::{Replaced, apply_rules};
