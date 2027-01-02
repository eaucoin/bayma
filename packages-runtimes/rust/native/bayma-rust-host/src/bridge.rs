//! Written by bun run generate, from what bayma's server is made with.

/// Written whenever the host is ready for a command.
pub const PROMPT: &str = "BAYMA> ";
/// The version of execution spec the host reads.
pub const SPEC_VERSION: u32 = 1;
/// The longest message the host says, and what it says for what it leaves out of one.
pub const MAX_MESSAGE_BYTES: usize = 61440;
pub const TRUNCATION_MARKER: &str = "…Bayma truncated runtime message…";
/// What the host writes checkpoints as.
pub const CODEC_ID: &str = "rust-serde-json-v1";
pub const CODEC_VERSION: u32 = 1;
pub const PAYLOAD_KIND: &str = "text-sidecar";
