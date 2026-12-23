//! The pause policy, as the agent last heard it from the server, and the
//! decision the Claude Code hook makes from it.
//!
//! The hook runs before every prompt, so it reads one small local file and
//! never touches the network.

use serde::{Deserialize, Serialize};
use std::path::Path;

/// `<data>/policy.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PolicyFile {
    pub paused: bool,
    #[serde(default)]
    pub message: String,
    /// When the admin last changed it (server time).
    pub updated_at: Option<String>,
    /// When this PC last heard it from the server (ms since the epoch).
    pub fetched_at_ms: i64,
}

impl PolicyFile {
    pub fn path(data_dir: &Path) -> std::path::PathBuf {
        data_dir.join("policy.json")
    }

    pub fn read(data_dir: &Path) -> Option<PolicyFile> {
        crate::fsutil::read_json(&Self::path(data_dir))
    }

    pub fn write(&self, data_dir: &Path) -> std::io::Result<()> {
        // Readable by the hook, which runs as the same user.
        crate::fsutil::write_json(&Self::path(data_dir), self)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    Allow,
    /// Block the prompt and show this to the developer.
    Block(String),
}

/// What the hook does. Without a recent policy it allows (fail open) unless
/// the build says to fail closed.
pub fn decide(
    policy: Option<&PolicyFile>,
    now_ms: i64,
    max_age_hours: u64,
    fail_closed: bool,
) -> Decision {
    let max_age_ms = (max_age_hours as i64).saturating_mul(3_600_000);
    let fresh = policy.filter(|p| {
        // A clock that went backwards still counts as fresh for an hour.
        let age = now_ms - p.fetched_at_ms;
        age < max_age_ms && age > -3_600_000
    });
    match fresh {
        Some(p) if p.paused => {
            let message = p.message.trim();
            Decision::Block(if message.is_empty() {
                "Paused by your manager.".to_string()
            } else {
                format!("Paused by your manager. {message}")
            })
        }
        Some(_) => Decision::Allow,
        None if fail_closed => Decision::Block(
            "ClaudeWatch has not heard from your company's server recently, so Claude Code is \
             blocked on this PC. Check the network or ask your manager."
                .to_string(),
        ),
        None => Decision::Allow,
    }
}

/// Which Claude Code event the hook is answering.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookEvent {
    /// Before each prompt: exit 2 blocks it and shows stderr to the developer.
    UserPromptSubmit,
    /// Before each tool call: while paused, the turn that is running stops.
    PreToolUse,
}

impl HookEvent {
    pub fn from_arg(arg: &str) -> Option<HookEvent> {
        match arg {
            "user-prompt-submit" => Some(HookEvent::UserPromptSubmit),
            "pre-tool-use" => Some(HookEvent::PreToolUse),
            _ => None,
        }
    }
}

/// What the hook writes for a block before a tool call: stop the whole turn
/// (`continue: false`, with the message shown to the developer) and, for a
/// Claude Code that does not stop, deny this tool call.
pub fn tool_block_output(message: &str) -> String {
    serde_json::json!({
        "continue": false,
        "stopReason": message,
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": message,
        },
    })
    .to_string()
}

/// `tokentally-agent hook user-prompt-submit|pre-tool-use`. Returns the exit
/// code; on success it prints nothing, because Claude Code adds a
/// UserPromptSubmit hook's stdout to the conversation.
///
/// The prompt or tool call Claude Code sends on stdin is never parsed or kept
/// (`cli::hook` reads it to the end and throws it away).
pub fn run_hook(data_dir: &Path, event: HookEvent) -> u8 {
    let policy = PolicyFile::read(data_dir);
    match decide(
        policy.as_ref(),
        crate::usage::now_ms(),
        crate::config::policy_max_age_hours(),
        crate::config::FAIL_CLOSED,
    ) {
        Decision::Allow => 0,
        Decision::Block(message) => match event {
            HookEvent::UserPromptSubmit => {
                eprintln!("{message}");
                2
            }
            HookEvent::PreToolUse => {
                println!("{}", tool_block_output(&message));
                0
            }
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const H: i64 = 3_600_000;

    fn policy(paused: bool, message: &str, fetched: i64) -> PolicyFile {
        PolicyFile {
            paused,
            message: message.into(),
            updated_at: None,
            fetched_at_ms: fetched,
        }
    }

    #[test]
    fn a_block_before_a_tool_call_stops_the_turn() {
        let out: serde_json::Value =
            serde_json::from_str(&tool_block_output("Paused by your manager. Lunch")).unwrap();
        assert_eq!(out["continue"], false);
        assert_eq!(out["stopReason"], "Paused by your manager. Lunch");
        assert_eq!(out["hookSpecificOutput"]["permissionDecision"], "deny");
        assert_eq!(out["hookSpecificOutput"]["hookEventName"], "PreToolUse");
        assert_eq!(
            HookEvent::from_arg("pre-tool-use"),
            Some(HookEvent::PreToolUse)
        );
        assert_eq!(HookEvent::from_arg("stop"), None);
    }

    #[test]
    fn paused_blocks_with_the_message() {
        let p = policy(true, " Budget review until Monday ", 100 * H);
        assert_eq!(
            decide(Some(&p), 101 * H, 72, false),
            Decision::Block("Paused by your manager. Budget review until Monday".into())
        );
        let p = policy(true, "", 100 * H);
        assert_eq!(
            decide(Some(&p), 101 * H, 72, false),
            Decision::Block("Paused by your manager.".into())
        );
    }

    #[test]
    fn not_paused_allows() {
        let p = policy(false, "", 100 * H);
        assert_eq!(decide(Some(&p), 101 * H, 72, false), Decision::Allow);
        assert_eq!(decide(Some(&p), 101 * H, 72, true), Decision::Allow);
    }

    #[test]
    fn unknown_or_stale_fails_open_by_default() {
        let stale = policy(true, "x", 100 * H);
        assert_eq!(decide(Some(&stale), 173 * H, 72, false), Decision::Allow);
        assert_eq!(decide(None, 0, 72, false), Decision::Allow);
    }

    #[test]
    fn unknown_or_stale_blocks_when_built_fail_closed() {
        let stale = policy(false, "", 100 * H);
        assert!(matches!(
            decide(Some(&stale), 173 * H, 72, true),
            Decision::Block(_)
        ));
        assert!(matches!(decide(None, 0, 72, true), Decision::Block(_)));
    }

    #[test]
    fn a_policy_from_the_future_is_not_trusted_forever() {
        let p = policy(true, "", 100 * H);
        assert!(matches!(
            decide(Some(&p), 100 * H - H / 2, 72, false),
            Decision::Block(_)
        ));
        assert_eq!(decide(Some(&p), 90 * H, 72, false), Decision::Allow);
    }
}
