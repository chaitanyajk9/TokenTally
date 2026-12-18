//! Claude Code's login on this PC: whether it exists, and logging it out when
//! the administrator asks. The credential itself is never read or sent.

use std::path::Path;

/// Whether Claude Code is logged in, judged only by whether its credential
/// exists. Linux and Windows: `<config>/.credentials.json`. macOS: the
/// Keychain item, or the same file (Claude Code's fallback).
pub fn logged_in(claude_dir: &Path, credentials: &Path) -> bool {
    let _ = claude_dir;
    credentials.is_file() || keychain_item_exists()
}

#[cfg(target_os = "macos")]
fn keychain_item_exists() -> bool {
    macos::keychain_item_exists()
}

#[cfg(not(target_os = "macos"))]
fn keychain_item_exists() -> bool {
    false
}

#[cfg(target_os = "macos")]
pub(crate) mod macos {
    use std::process::{Command, Stdio};

    /// Claude Code's Keychain service name. Not in the official docs; to be
    /// verified on a Mac (docs/ARCHITECTURE.md, "Still to verify").
    pub const SERVICE: &str = "Claude Code-credentials";

    /// `security find-generic-password` without `-w` prints only attributes,
    /// and its output is discarded: the exit code is all that is used.
    pub fn keychain_item_exists() -> bool {
        Command::new("security")
            .args(["find-generic-password", "-s", SERVICE])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
}
