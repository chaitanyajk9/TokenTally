//! The pause hook's entry in Claude Code's settings.json: merged in without
//! disturbing anything else, and put back when removed.

use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use tokentally_core::agent::Extensions;
use tokentally_core::api::HeartbeatRequest;
use tokentally_core::control::Controls;
use tokentally_core::hook::{desired_entry, is_ours, tool_entry, HookState, SettingsFile};

fn exe() -> &'static Path {
    Path::new("/opt/Token Tally/tokentally-agent")
}

fn entry() -> Value {
    desired_entry(exe(), None)
}

fn read(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

fn setup() -> (tempfile::TempDir, SettingsFile) {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path().join("claude")).unwrap();
    let file = SettingsFile::new(&dir.path().join("claude"), &dir.path().join("data"));
    (dir, file)
}

fn backups(dir: &tempfile::TempDir) -> usize {
    fs::read_dir(dir.path().join("data/backups"))
        .map(|r| r.count())
        .unwrap_or(0)
}

#[test]
fn entry_is_exec_form_with_no_shell_quoting() {
    let e = entry();
    assert_eq!(e["type"], "command");
    assert_eq!(e["command"], "/opt/Token Tally/tokentally-agent");
    assert_eq!(e["args"], json!(["hook", "user-prompt-submit"]));
    assert_eq!(e["timeout"], 10);
    assert!(is_ours(&e));
    let win = desired_entry(
        Path::new(r"C:\Users\Ada Lovelace\AppData\Local\TokenTally\tokentally-agent.exe"),
        None,
    );
    assert!(is_ours(&win));
    let hook = desired_entry(Path::new("/usr/bin/tokentally-hook"), None);
    assert!(is_ours(&hook));
    // A hook of someone else's is not ours, even if it mentions hooks.
    assert!(!is_ours(
        &json!({"type":"command","command":"/usr/bin/notify","args":["hook"]})
    ));
    assert!(!is_ours(
        &json!({"type":"command","command":"echo tokentally-agent"})
    ));
}

#[test]
fn creates_the_file_when_missing() {
    let (dir, file) = setup();
    assert_eq!(file.state(&entry()), HookState::Missing);
    assert!(file.install(&entry()).unwrap());
    assert_eq!(
        read(&file.path),
        json!({"hooks": {
            "UserPromptSubmit": [{"hooks": [entry()]}],
            "PreToolUse": [{"matcher": "*", "hooks": [tool_entry(&entry())]}]
        }})
    );
    assert_eq!(
        tool_entry(&entry())["args"],
        json!(["hook", "pre-tool-use"])
    );
    assert_eq!(file.state(&entry()), HookState::Installed);
    assert_eq!(backups(&dir), 0, "nothing to back up");
}

#[test]
fn an_older_install_with_only_the_prompt_hook_gets_the_tool_hook_added() {
    let (_dir, file) = setup();
    fs::write(
        &file.path,
        serde_json::to_vec(&json!({"hooks": {"UserPromptSubmit": [{"hooks": [entry()]}]}}))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(file.state(&entry()), HookState::Stale);
    assert!(file.install(&entry()).unwrap());
    let after = read(&file.path);
    assert_eq!(
        after["hooks"]["UserPromptSubmit"],
        json!([{"hooks": [entry()]}])
    );
    assert_eq!(
        after["hooks"]["PreToolUse"],
        json!([{"matcher": "*", "hooks": [tool_entry(&entry())]}])
    );
    assert_eq!(file.state(&entry()), HookState::Installed);
    assert!(!file.install(&entry()).unwrap());
}

#[test]
fn keeps_everything_else_in_order_and_accepts_a_bom() {
    let (dir, file) = setup();
    let original = r#"{
  "model": "opus",
  "permissions": { "allow": ["Bash(npm test)"] },
  "hooks": {
    "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "guard.sh" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "log-prompt.sh" }] }]
  },
  "zeta": 1,
  "alpha": 2
}"#;
    let mut bytes = b"\xEF\xBB\xBF".to_vec();
    bytes.extend_from_slice(original.as_bytes());
    fs::write(&file.path, &bytes).unwrap();

    assert!(file.install(&entry()).unwrap());
    let after = read(&file.path);
    let keys: Vec<&str> = after
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(keys, ["model", "permissions", "hooks", "zeta", "alpha"]);
    assert_eq!(after["permissions"], json!({"allow": ["Bash(npm test)"]}));
    assert_eq!(
        after["hooks"]["PreToolUse"][0]["hooks"][0]["command"],
        "guard.sh"
    );
    let ups = after["hooks"]["UserPromptSubmit"].as_array().unwrap();
    assert_eq!(ups.len(), 2);
    assert_eq!(ups[0]["hooks"][0]["command"], "log-prompt.sh");
    assert_eq!(ups[1]["hooks"][0], entry());
    let tools = after["hooks"]["PreToolUse"].as_array().unwrap();
    assert_eq!(
        tools.len(),
        2,
        "the developer's own PreToolUse hook is kept"
    );
    assert_eq!(tools[1]["hooks"][0], tool_entry(&entry()));
    // The original, byte for byte, was backed up first.
    let backup = fs::read_dir(dir.path().join("data/backups"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap();
    assert_eq!(fs::read(backup.path()).unwrap(), bytes);
}

#[test]
fn an_empty_file_is_no_settings() {
    let (_dir, file) = setup();
    fs::write(&file.path, "  \n").unwrap();
    assert!(file.install(&entry()).unwrap());
    assert_eq!(file.state(&entry()), HookState::Installed);
}

#[test]
fn never_overwrites_a_broken_file() {
    let (dir, file) = setup();
    let broken = "{ \"model\": \"opus\", oops }";
    fs::write(&file.path, broken).unwrap();
    assert!(matches!(file.state(&entry()), HookState::Unreadable(_)));
    assert!(file.install(&entry()).is_err());
    assert!(file.uninstall().is_err());
    assert_eq!(fs::read_to_string(&file.path).unwrap(), broken);
    fs::write(&file.path, "[1, 2]").unwrap();
    assert!(file.install(&entry()).is_err());
    fs::write(&file.path, r#"{"hooks": "nope"}"#).unwrap();
    assert!(file.install(&entry()).is_err());
    assert_eq!(
        fs::read_to_string(&file.path).unwrap(),
        r#"{"hooks": "nope"}"#
    );
    assert_eq!(backups(&dir), 0);
}

#[test]
fn installing_twice_changes_nothing() {
    let (_dir, file) = setup();
    assert!(file.install(&entry()).unwrap());
    let first = fs::read(&file.path).unwrap();
    assert!(!file.install(&entry()).unwrap());
    assert_eq!(fs::read(&file.path).unwrap(), first);
}

#[test]
fn an_old_path_is_replaced_not_duplicated() {
    let (_dir, file) = setup();
    let old = desired_entry(Path::new("/usr/lib/tokentally/tokentally-agent"), None);
    fs::write(
        &file.path,
        serde_json::to_vec(&json!({"hooks": {"UserPromptSubmit": [
            {"hooks": [{"type": "command", "command": "mine.sh"}, old]}
        ]}}))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(file.state(&entry()), HookState::Stale);
    assert!(file.install(&entry()).unwrap());
    let after = read(&file.path);
    let groups = after["hooks"]["UserPromptSubmit"].as_array().unwrap();
    assert_eq!(
        groups[0]["hooks"],
        json!([{"type": "command", "command": "mine.sh"}])
    );
    assert_eq!(groups[1]["hooks"], json!([entry()]));
    assert_eq!(groups.len(), 2);
}

#[test]
fn uninstall_removes_only_ours() {
    let (_dir, file) = setup();
    fs::write(
        &file.path,
        serde_json::to_vec(&json!({
            "env": {"A": "1"},
            "hooks": {
                "Stop": [],
                "UserPromptSubmit": [{"hooks": [{"type": "command", "command": "mine.sh"}]}]
            }
        }))
        .unwrap(),
    )
    .unwrap();
    file.install(&entry()).unwrap();
    assert_eq!(file.uninstall().unwrap(), 2);
    assert_eq!(
        read(&file.path),
        json!({
            "env": {"A": "1"},
            "hooks": {
                "Stop": [],
                "UserPromptSubmit": [{"hooks": [{"type": "command", "command": "mine.sh"}]}]
            }
        })
    );

    // When ours was the only hook, "hooks" goes away entirely.
    fs::write(&file.path, r#"{"model": "opus"}"#).unwrap();
    file.install(&entry()).unwrap();
    assert_eq!(file.uninstall().unwrap(), 2);
    assert_eq!(read(&file.path), json!({"model": "opus"}));
    assert_eq!(file.uninstall().unwrap(), 0);
}

#[test]
fn keeps_at_most_ten_backups() {
    let (dir, file) = setup();
    for i in 0..14 {
        fs::write(&file.path, format!(r#"{{"n": {i}}}"#)).unwrap();
        file.install(&entry()).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(3));
    }
    assert_eq!(backups(&dir), 10);
}

#[cfg(unix)]
#[test]
fn keeps_the_file_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let (_dir, file) = setup();
    fs::write(&file.path, "{}").unwrap();
    fs::set_permissions(&file.path, fs::Permissions::from_mode(0o644)).unwrap();
    file.install(&entry()).unwrap();
    assert_eq!(
        fs::metadata(&file.path).unwrap().permissions().mode() & 0o777,
        0o644
    );
}

fn hook_status(controls: &Controls) -> Option<String> {
    let mut req = HeartbeatRequest::default();
    controls.heartbeat_fields(&mut req);
    req.hook_status
}

#[test]
fn the_guard_installs_then_repairs_a_removed_hook() {
    let dir = tempfile::tempdir().unwrap();
    let claude = dir.path().join("claude");
    let data = dir.path().join("data");
    fs::create_dir_all(&claude).unwrap();
    let settings = claude.join("settings.json");
    fs::write(&settings, r#"{"model": "opus"}"#).unwrap();

    let mut controls = Controls::new(claude.clone(), data.clone(), Some(entry()));
    controls.check_hook(1_000);
    assert_eq!(hook_status(&controls).as_deref(), Some("ok"));

    // The developer deletes it; the next check puts it back and says so.
    fs::write(&settings, r#"{"model": "opus"}"#).unwrap();
    controls.check_hook(61_000);
    assert_eq!(hook_status(&controls).as_deref(), Some("repaired"));
    assert_eq!(
        read(&settings)["hooks"]["UserPromptSubmit"][0]["hooks"][0],
        entry()
    );

    // A restart remembers it was installed before.
    fs::write(&settings, "{}").unwrap();
    let mut restarted = Controls::new(claude.clone(), data.clone(), Some(entry()));
    restarted.check_hook(200_000);
    assert_eq!(hook_status(&restarted).as_deref(), Some("repaired"));
    // A day later, it is just OK.
    restarted.check_hook(200_000 + 25 * 3_600_000);
    assert_eq!(hook_status(&restarted).as_deref(), Some("ok"));

    // A settings file it cannot parse: reported, left alone.
    fs::write(&settings, "{ nope").unwrap();
    restarted.check_hook(300_000 + 25 * 3_600_000);
    assert_eq!(hook_status(&restarted).as_deref(), Some("failed"));
    assert_eq!(fs::read_to_string(&settings).unwrap(), "{ nope");
}

#[test]
fn prefers_the_small_hook_program_when_installed() {
    let dir = tempfile::tempdir().unwrap();
    let agent = dir.path().join(if cfg!(windows) {
        "tokentally-agent.exe"
    } else {
        "tokentally-agent"
    });
    fs::write(&agent, b"").unwrap();
    assert_eq!(tokentally_core::hook::hook_program(&agent), agent);
    let hook = dir.path().join(if cfg!(windows) {
        "tokentally-hook.exe"
    } else {
        "tokentally-hook"
    });
    fs::write(&hook, b"").unwrap();
    assert_eq!(tokentally_core::hook::hook_program(&agent), hook);
}

#[test]
fn locked_mode_reports_locked_and_drops_the_user_copy() {
    let dir = tempfile::tempdir().unwrap();
    let claude = dir.path().join("claude");
    let data = dir.path().join("data");
    let dropin = dir
        .path()
        .join("managed/managed-settings.d/tokentally.json");
    fs::create_dir_all(&claude).unwrap();
    let mut controls =
        Controls::new(claude.clone(), data, Some(entry())).with_managed_dropin(dropin.clone());
    controls.check_hook(1_000);
    assert_eq!(hook_status(&controls).as_deref(), Some("ok"));
    assert!(read(&claude.join("settings.json"))["hooks"].is_object());

    tokentally_core::locked::write_dropin(
        &dropin,
        &tokentally_core::locked::dropin_contents(Path::new("/usr/bin/tokentally-hook"), false),
    )
    .unwrap();
    controls.check_hook(61_000);
    assert_eq!(hook_status(&controls).as_deref(), Some("locked"));
    assert_eq!(
        read(&claude.join("settings.json")),
        json!({}),
        "no second copy"
    );
}
