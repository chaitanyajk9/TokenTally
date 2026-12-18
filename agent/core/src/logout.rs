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

    pub fn delete_keychain_item() -> bool {
        Command::new("security")
            .args(["delete-generic-password", "-s", SERVICE])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
}

/// What a log out did, for the server's audit log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    pub ok: bool,
    pub detail: String,
}

/// Logs Claude Code out on this PC, when the administrator asks.
///
/// First `claude auth logout`, Claude Code's own way. Then, if a credential is
/// still there, it is deleted: the file on Linux and Windows, the Keychain
/// item (and the fallback file) on macOS. The credential is never opened.
pub fn log_out(claude_dir: &Path) -> Outcome {
    log_out_with(claude_dir, find_claude_cli().as_deref())
}

/// `log_out` with the `claude` program given (None: delete the credential
/// directly). Tests pass None so they can never log the real PC out.
pub fn log_out_with(claude_dir: &Path, cli: Option<&Path>) -> Outcome {
    let credentials = claude_dir.join(".credentials.json");
    let mut steps = Vec::new();
    if !logged_in(claude_dir, &credentials) {
        return Outcome {
            ok: true,
            detail: "Claude Code was not logged in on this PC".into(),
        };
    }
    match cli {
        Some(cli) => match run_with_timeout(cli, &["auth", "logout"], 30) {
            Ok(code) => steps.push(format!("ran claude auth logout (exit {code})")),
            Err(e) => steps.push(format!("claude auth logout failed: {e}")),
        },
        None => steps.push("claude command not found".into()),
    }
    if credentials.is_file() {
        match std::fs::remove_file(&credentials) {
            Ok(()) => steps.push("deleted the credentials file".into()),
            Err(e) => steps.push(format!("could not delete the credentials file: {e}")),
        }
    }
    #[cfg(target_os = "macos")]
    if macos::keychain_item_exists() {
        if macos::delete_keychain_item() {
            steps.push("deleted the Keychain item".into());
        } else {
            steps.push("could not delete the Keychain item".into());
        }
    }
    let ok = !logged_in(claude_dir, &credentials);
    steps.push(if ok {
        "logged out".into()
    } else {
        "still logged in".into()
    });
    Outcome {
        ok,
        detail: steps.join("; "),
    }
}

/// The `claude` program: on PATH, or where its installers put it (an app
/// started at login may have a short PATH).
pub fn find_claude_cli() -> Option<std::path::PathBuf> {
    // Debug builds only: tests set TOKENTALLY_CLAUDE_CLI=none so a test run
    // can never log the developer's real Claude Code out.
    if cfg!(debug_assertions) {
        if let Some(value) = std::env::var_os("TOKENTALLY_CLAUDE_CLI") {
            return (value != "none").then(|| value.into());
        }
    }
    let names: &[&str] = if cfg!(windows) {
        &["claude.exe", "claude.cmd"]
    } else {
        &["claude"]
    };
    let mut dirs: Vec<std::path::PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join(".local").join("bin"));
        dirs.push(home.join(".claude").join("local"));
        dirs.push(home.join(".npm-global").join("bin"));
    }
    if cfg!(windows) {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            dirs.push(std::path::PathBuf::from(appdata).join("npm"));
        }
    } else {
        dirs.push("/opt/homebrew/bin".into());
        dirs.push("/usr/local/bin".into());
        dirs.push("/usr/bin".into());
    }
    dirs.iter()
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .find(|p| p.is_file())
}

/// Runs a program with no input or output, killing it after `secs`.
fn run_with_timeout(program: &Path, args: &[&str], secs: u64) -> std::io::Result<i32> {
    use std::process::{Command, Stdio};
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status.code().unwrap_or(-1));
        }
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "timed out",
            ));
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deletes_the_credentials_file_without_reading_it() {
        let dir = tempfile::tempdir().unwrap();
        let creds = dir.path().join(".credentials.json");
        // Not JSON on purpose: the agent must not need to parse it.
        std::fs::write(&creds, b"\x00not-json").unwrap();
        assert!(logged_in(dir.path(), &creds));
        // Never the real claude CLI in tests: the file is deleted directly.
        let outcome = log_out_with(dir.path(), None);
        assert!(!creds.exists());
        if !cfg!(target_os = "macos") {
            assert!(outcome.ok, "{outcome:?}");
            assert!(outcome.detail.contains("deleted the credentials file"));
        }
    }

    #[test]
    fn nothing_to_do_when_logged_out() {
        let dir = tempfile::tempdir().unwrap();
        if cfg!(target_os = "macos") {
            return; // depends on the Mac's Keychain
        }
        let outcome = log_out_with(dir.path(), None);
        assert!(outcome.ok);
        assert!(outcome.detail.contains("not logged in"));
    }
}
