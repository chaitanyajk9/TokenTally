//! Where things live on disk.

use std::path::PathBuf;

/// Claude Code's configuration folder: `$CLAUDE_CONFIG_DIR`, else `~/.claude`.
/// The variable also moves the transcripts and the credentials file (docs:
/// code.claude.com/docs/en/settings.md and authentication.md).
pub fn claude_config_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|d| !d.is_empty()) {
        return expand_home(PathBuf::from(dir));
    }
    home().join(".claude")
}

/// The agent's own state: `$TOKENTALLY_DATA_DIR`, else the platform's per-user
/// data folder (`~/.local/share/tokentally`, `%LOCALAPPDATA%\TokenTally`,
/// `~/Library/Application Support/TokenTally`).
pub fn data_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("TOKENTALLY_DATA_DIR").filter(|d| !d.is_empty()) {
        return expand_home(PathBuf::from(dir));
    }
    let base = if cfg!(target_os = "windows") {
        dirs::data_local_dir()
    } else {
        dirs::data_dir()
    };
    // The product's earlier name, kept so PCs set up before the rename to
    // ClaudeWatch keep their data.
    let name = if cfg!(target_os = "linux") {
        "tokentally"
    } else {
        "TokenTally"
    };
    base.unwrap_or_else(|| home().join(".local").join("share"))
        .join(name)
}

/// The policy file the pause hook reads.
pub fn policy_file() -> PathBuf {
    data_dir().join("policy.json")
}

fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

fn expand_home(path: PathBuf) -> PathBuf {
    match path.strip_prefix("~") {
        Ok(rest) => home().join(rest),
        Err(_) => path,
    }
}
