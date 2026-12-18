//! TokenTally agent core.
//!
//! Everything the agent does that does not need a window lives here, so it can
//! be tested quickly on any machine without webkit or a desktop session.

pub mod config;

/// The agent's own version, from Cargo.
pub const AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");
