//! ClaudeWatch's entry in Claude Code's `settings.json`: the UserPromptSubmit
//! hook that enforces a pause.
//!
//! The settings file belongs to the developer. So:
//!  - every other key, hook and hook group is kept, in its order;
//!  - only entries that run a `tokentally-agent … hook` command are ours;
//!  - a file that is not valid JSON is never overwritten;
//!  - a byte-order mark or an empty file is accepted;
//!  - each change is backed up first and written atomically.
//!
//! The entry uses the exec form (`command` plus `args`): Claude Code spawns
//! the program directly, with no shell, so paths with spaces and Windows
//! paths need no quoting (code.claude.com/docs/en/hooks, "Exec form").

use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

pub const EVENT: &str = "UserPromptSubmit";
/// Seconds. The hook reads one small file; this only bounds a hung disk.
pub const TIMEOUT_S: u64 = 10;
const BACKUPS_KEPT: usize = 10;

/// The hook entry this agent wants.
pub fn desired_entry(exe: &Path, data_dir_override: Option<&Path>) -> Value {
    let mut args = vec!["hook".to_string(), "user-prompt-submit".to_string()];
    if let Some(dir) = data_dir_override {
        args.push("--data-dir".into());
        args.push(dir.to_string_lossy().into_owned());
    }
    json!({
        "type": "command",
        "command": exe.to_string_lossy(),
        "args": args,
        "timeout": TIMEOUT_S,
    })
}

/// The program the hook runs: `tokentally-hook` next to this program when it
/// is installed (it starts in a few milliseconds), else this program itself.
pub fn hook_program(this_exe: &Path) -> PathBuf {
    let name = if cfg!(windows) {
        "tokentally-hook.exe"
    } else {
        "tokentally-hook"
    };
    let sibling = this_exe.with_file_name(name);
    if sibling.is_file() {
        sibling
    } else {
        this_exe.to_path_buf()
    }
}

/// The entry for the running program. The data folder is passed only when it
/// was moved with TOKENTALLY_DATA_DIR, which Claude Code's hook would not see.
pub fn entry_for_this_program() -> std::io::Result<Value> {
    let exe = hook_program(&std::env::current_exe()?);
    let moved = std::env::var_os("TOKENTALLY_DATA_DIR")
        .filter(|d| !d.is_empty())
        .map(|_| crate::paths::data_dir());
    let mut entry = desired_entry(&exe, moved.as_deref());
    if crate::config::FAIL_CLOSED {
        // Claude Code 2.1.295+: a crash or timeout blocks too.
        entry["onFailure"] = json!("block");
    }
    Ok(entry)
}

/// Whether a hook entry is one of ours (any version, any install path).
pub fn is_ours(entry: &Value) -> bool {
    let Some(command) = entry.get("command").and_then(Value::as_str) else {
        return false;
    };
    let program = command
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(command)
        .to_ascii_lowercase();
    let args_hook = entry
        .get("args")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(Value::as_str)
        == Some("hook");
    // Exec form, or a shell-form command someone wrote by hand.
    ((program.starts_with("tokentally-agent") || program.starts_with("tokentally-hook"))
        && args_hook)
        || (command.contains("tokentally-agent") && command.contains(" hook user-prompt-submit"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HookState {
    /// Our entry is there and runs this program.
    Installed,
    /// No entry of ours.
    Missing,
    /// An entry of ours that runs something else (an old path).
    Stale,
    /// The settings file could not be read or is not a JSON object.
    Unreadable(String),
}

pub struct SettingsFile {
    pub path: PathBuf,
    backup_dir: PathBuf,
}

struct Loaded {
    settings: Map<String, Value>,
    raw: Option<Vec<u8>>,
}

impl SettingsFile {
    /// `<config>/settings.json`, with backups kept in the agent's data folder.
    pub fn new(claude_dir: &Path, data_dir: &Path) -> SettingsFile {
        SettingsFile {
            path: claude_dir.join("settings.json"),
            backup_dir: data_dir.join("backups"),
        }
    }

    fn load(&self) -> Result<Loaded, String> {
        let raw = match std::fs::read(&self.path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Loaded {
                    settings: Map::new(),
                    raw: None,
                })
            }
            Err(e) => return Err(format!("could not read {}: {e}", self.path.display())),
        };
        let text = crate::fsutil::strip_bom(&raw);
        if text.iter().all(u8::is_ascii_whitespace) {
            return Ok(Loaded {
                settings: Map::new(),
                raw: Some(raw),
            });
        }
        match serde_json::from_slice::<Value>(text) {
            Ok(Value::Object(settings)) => Ok(Loaded {
                settings,
                raw: Some(raw),
            }),
            Ok(_) => Err(format!(
                "{} is not a JSON object; left unchanged",
                self.path.display()
            )),
            Err(e) => Err(format!(
                "{} is not valid JSON ({e}); left unchanged",
                self.path.display()
            )),
        }
    }

    fn our_entries(settings: &Map<String, Value>) -> Vec<&Value> {
        settings
            .get("hooks")
            .and_then(|h| h.get(EVENT))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|group| group.get("hooks").and_then(Value::as_array))
            .flatten()
            .filter(|e| is_ours(e))
            .collect()
    }

    pub fn state(&self, entry: &Value) -> HookState {
        match self.load() {
            Err(e) => HookState::Unreadable(e),
            Ok(loaded) => {
                let ours = Self::our_entries(&loaded.settings);
                if ours.is_empty() {
                    HookState::Missing
                } else if ours.iter().any(|e| same_entry(e, entry)) {
                    HookState::Installed
                } else {
                    HookState::Stale
                }
            }
        }
    }

    /// Adds (or replaces) our entry. Returns whether the file changed.
    pub fn install(&self, entry: &Value) -> Result<bool, String> {
        let mut loaded = self.load()?;
        let ours = Self::our_entries(&loaded.settings);
        if ours.len() == 1 && same_entry(ours[0], entry) {
            return Ok(false);
        }
        remove_ours(&mut loaded.settings);
        let hooks = loaded
            .settings
            .entry("hooks")
            .or_insert_with(|| Value::Object(Map::new()));
        if !hooks.is_object() {
            return Err(format!(
                "\"hooks\" in {} is not an object; left unchanged",
                self.path.display()
            ));
        }
        let groups = hooks
            .as_object_mut()
            .expect("checked above")
            .entry(EVENT)
            .or_insert_with(|| Value::Array(Vec::new()));
        if !groups.is_array() {
            return Err(format!(
                "\"hooks.{EVENT}\" in {} is not a list; left unchanged",
                self.path.display()
            ));
        }
        // UserPromptSubmit takes no matcher, so the group is just the hook.
        groups
            .as_array_mut()
            .expect("checked above")
            .push(json!({ "hooks": [entry] }));
        self.write(&loaded)?;
        Ok(true)
    }

    /// Removes our entries and nothing else. Returns how many were removed.
    pub fn uninstall(&self) -> Result<usize, String> {
        let mut loaded = self.load()?;
        let removed = remove_ours(&mut loaded.settings);
        if removed > 0 {
            self.write(&loaded)?;
        }
        Ok(removed)
    }

    fn write(&self, loaded: &Loaded) -> Result<(), String> {
        if let Some(raw) = &loaded.raw {
            self.backup(raw);
        }
        let mut body = serde_json::to_vec_pretty(&loaded.settings).map_err(|e| e.to_string())?;
        body.push(b'\n');
        #[cfg(unix)]
        let mode = {
            use std::os::unix::fs::PermissionsExt;
            std::fs::metadata(&self.path)
                .ok()
                .map(|m| m.permissions().mode())
        };
        crate::fsutil::atomic_write(&self.path, &body)
            .map_err(|e| format!("could not write {}: {e}", self.path.display()))?;
        // Keep the file's own permissions (atomic_write makes new files private).
        #[cfg(unix)]
        if let Some(mode) = mode {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(mode));
        }
        Ok(())
    }

    fn backup(&self, raw: &[u8]) {
        let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%S%.3fZ");
        let target = self.backup_dir.join(format!("settings-{stamp}.json"));
        if let Err(e) = crate::fsutil::atomic_write(&target, raw) {
            tracing::warn!("could not back up Claude Code settings: {e}");
            return;
        }
        if let Ok(read) = std::fs::read_dir(&self.backup_dir) {
            let mut names: Vec<PathBuf> = read
                .filter_map(|e| e.ok().map(|e| e.path()))
                .filter(|p| {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("settings-") && n.ends_with(".json"))
                })
                .collect();
            names.sort();
            let excess = names.len().saturating_sub(BACKUPS_KEPT);
            for old in &names[..excess] {
                let _ = std::fs::remove_file(old);
            }
        }
    }
}

fn same_entry(found: &Value, wanted: &Value) -> bool {
    found.get("command") == wanted.get("command") && found.get("args") == wanted.get("args")
}

/// Removes our entries from every event, then any group or event left empty
/// by that. Groups and events that were empty already are left alone.
fn remove_ours(settings: &mut Map<String, Value>) -> usize {
    let Some(hooks) = settings.get_mut("hooks").and_then(Value::as_object_mut) else {
        return 0;
    };
    let mut removed = 0;
    let mut emptied = Vec::new();
    for (event, groups) in hooks.iter_mut() {
        let Some(groups) = groups.as_array_mut() else {
            continue;
        };
        let mut here = 0;
        groups.retain_mut(|group| {
            let Some(list) = group.get_mut("hooks").and_then(Value::as_array_mut) else {
                return true;
            };
            let before = list.len();
            list.retain(|e| !is_ours(e));
            let gone = before - list.len();
            here += gone;
            !(gone > 0 && list.is_empty())
        });
        if here > 0 && groups.is_empty() {
            emptied.push(event.clone());
        }
        removed += here;
    }
    for event in emptied {
        hooks.shift_remove(&event);
    }
    if removed > 0 && hooks.is_empty() {
        settings.remove("hooks");
    }
    removed
}
