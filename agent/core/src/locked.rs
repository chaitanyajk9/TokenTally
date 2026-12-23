//! Locked mode: the pause hook in Claude Code's *managed* settings, which a
//! developer cannot remove or switch off from their own settings
//! (code.claude.com/docs/en/managed-settings and hooks: managed hook entries
//! merge with, and are not removed by, user and project settings, and a
//! user's `disableAllHooks` does not disable them).
//!
//! ClaudeWatch writes its own drop-in file, `managed-settings.d/tokentally.json`,
//! next to `managed-settings.json`, so a company's existing managed settings
//! are never touched. Claude Code reads every `*.json` there and ignores
//! hidden files, so the atomic write's hidden temporary file is never read
//! half-written; a drop-in that is not valid JSON would stop Claude Code
//! from starting, so only whole, valid files are ever put in place.
//!
//! Writing there needs administrator rights: the .deb's postinst, the
//! per-machine MSI, or (macOS) the tray's "Enable locked mode", run
//! `tokentally-agent lock --if-built-locked`.

use crate::hook::{desired_entry, is_ours, tool_entry, EVENT, TOOL_EVENT};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

const FILE_NAME: &str = "tokentally.json";

/// The folder of Claude Code's managed settings on this system.
pub fn managed_dir() -> PathBuf {
    if cfg!(target_os = "macos") {
        PathBuf::from("/Library/Application Support/ClaudeCode")
    } else if cfg!(windows) {
        PathBuf::from(r"C:\Program Files\ClaudeCode")
    } else {
        PathBuf::from("/etc/claude-code")
    }
}

/// ClaudeWatch's drop-in file.
pub fn dropin_path() -> PathBuf {
    managed_dir().join("managed-settings.d").join(FILE_NAME)
}

/// The drop-in's contents: the hooks, and with `hooks_only` the setting that
/// blocks every user, project and plugin hook.
pub fn dropin_contents(hook_program: &Path, hooks_only: bool) -> Value {
    let entry = desired_entry(hook_program, None);
    let mut settings = json!({
        "hooks": {
            EVENT: [ { "hooks": [ &entry ] } ],
            TOOL_EVENT: [ { "matcher": "*", "hooks": [ tool_entry(&entry) ] } ],
        }
    });
    if hooks_only {
        settings["allowManagedHooksOnly"] = json!(true);
    }
    settings
}

/// Whether the drop-in at `path` holds a ClaudeWatch hook (a drop-in
/// written before PreToolUse was added holds only the prompt hook).
pub fn holds_our_hook(path: &Path) -> bool {
    let Some(value) = crate::fsutil::read_json::<Value>(path) else {
        return false;
    };
    [EVENT, TOOL_EVENT].iter().any(|event| {
        value
            .get("hooks")
            .and_then(|h| h.get(*event))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|group| group.get("hooks").and_then(Value::as_array))
            .flatten()
            .any(is_ours)
    })
}

/// Locked mode is on for this PC.
pub fn is_locked() -> bool {
    holds_our_hook(&dropin_path())
}

/// Writes the drop-in at `path`, readable by everyone (Claude Code runs as
/// each developer and skips a file it cannot read).
pub fn write_dropin(path: &Path, contents: &Value) -> Result<(), String> {
    let mut body = serde_json::to_vec_pretty(contents).map_err(|e| e.to_string())?;
    body.push(b'\n');
    crate::fsutil::atomic_write(path, &body).map_err(|e| {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            format!("{}: administrator rights are needed", path.display())
        } else {
            format!("could not write {}: {e}", path.display())
        }
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for (p, mode) in [(path, 0o644), (path.parent().unwrap_or(path), 0o755)] {
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode))
                .map_err(|e| format!("could not make {} readable: {e}", p.display()))?;
        }
    }
    Ok(())
}

/// Removes the drop-in at `path` if it is ClaudeWatch's.
pub fn remove_dropin(path: &Path) -> Result<bool, String> {
    if !path.exists() {
        return Ok(false);
    }
    if !holds_our_hook(path) {
        return Err(format!(
            "{} is not ClaudeWatch's; left alone",
            path.display()
        ));
    }
    std::fs::remove_file(path).map_err(|e| format!("could not remove {}: {e}", path.display()))?;
    // The folder too, when nothing else is in it.
    if let Some(dir) = path.parent() {
        let _ = std::fs::remove_dir(dir);
    }
    Ok(true)
}

/// `tokentally-agent lock [--if-built-locked]`
pub fn lock(only_if_built_locked: bool) -> Result<String, String> {
    if only_if_built_locked && !crate::config::LOCKED_MODE {
        return Ok("This build does not use locked mode; nothing to do.".into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let program = crate::hook::hook_program(&exe);
    let path = dropin_path();
    write_dropin(
        &path,
        &dropin_contents(&program, crate::config::LOCKED_HOOKS_ONLY),
    )?;
    Ok(format!(
        "Locked mode on: {} runs {} before every Claude Code prompt and tool call{}.",
        path.display(),
        program.display(),
        if crate::config::LOCKED_HOOKS_ONLY {
            ", and developers' own hooks are switched off"
        } else {
            ""
        }
    ))
}

/// `tokentally-agent unlock`
pub fn unlock() -> Result<String, String> {
    let path = dropin_path();
    Ok(if remove_dropin(&path)? {
        format!("Locked mode off: removed {}.", path.display())
    } else {
        "Locked mode was not on.".into()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_reads_and_removes_only_its_own_dropin() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("managed-settings.d").join(FILE_NAME);
        let program = Path::new("/usr/bin/tokentally-hook");

        assert!(!holds_our_hook(&path));
        write_dropin(&path, &dropin_contents(program, false)).unwrap();
        assert!(holds_our_hook(&path));
        let written: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            written["hooks"]["UserPromptSubmit"][0]["hooks"][0]["command"],
            "/usr/bin/tokentally-hook"
        );
        let tool = &written["hooks"]["PreToolUse"][0];
        assert_eq!(tool["matcher"], "*");
        assert_eq!(tool["hooks"][0]["args"], json!(["hook", "pre-tool-use"]));
        assert!(written.get("allowManagedHooksOnly").is_none());
        // No temporary file is left where Claude Code would read it.
        let names: Vec<_> = std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(names, [FILE_NAME]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o644, "every developer must be able to read it");
        }

        assert!(remove_dropin(&path).unwrap());
        assert!(!path.exists());
        assert!(!remove_dropin(&path).unwrap());

        // Someone else's file with our name is not removed.
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, r#"{"permissions": {"deny": ["WebFetch"]}}"#).unwrap();
        assert!(remove_dropin(&path).is_err());
        assert!(path.exists());
    }

    #[test]
    fn hooks_only_adds_the_managed_only_switch() {
        let v = dropin_contents(Path::new("/usr/bin/tokentally-hook"), true);
        assert_eq!(v["allowManagedHooksOnly"], true);
    }
}
