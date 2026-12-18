//! ClaudeWatch agent core.
//!
//! Everything the agent does that does not need a window lives here, so it can
//! be tested quickly on any machine without webkit or a desktop session.

pub mod agent;
pub mod api;
pub mod cli;
pub mod collector;
pub mod config;
pub mod control;
pub mod events;
pub mod fsutil;
pub mod hook;
pub mod identity;
pub mod locked;
pub mod logout;
pub mod paths;
pub mod policy;
pub mod protect;
pub mod queue;
pub mod secrets;
pub mod setup;
pub mod status;
pub mod transcript;
pub mod usage;

/// The agent's own version, from Cargo.
pub const AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");
