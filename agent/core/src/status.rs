//! What the agent is doing, for the tray menu and `tokentally-agent status`.

use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Status {
    pub agent_version: String,
    pub server_url: String,
    pub device_id: String,
    pub pc_name: String,
    pub developer_name: String,
    /// approved, pending, rejected, revoked or empty (not registered yet).
    pub registration: String,
    pub reachable: bool,
    pub message: Option<String>,
    pub last_contact_at: Option<String>,
    pub last_delivered_at: Option<String>,
    pub last_collected_at: Option<String>,
    pub last_reply_seen_at: Option<String>,
    pub queued_events: u64,
    pub today_tokens: u64,
    pub today_replies: u32,
    pub paused: bool,
    pub pause_message: String,
    pub hook_status: Option<String>,
    pub updated_at: Option<String>,
}

impl Status {
    /// The one-line summary: Recording, Paused by manager or Can't reach server.
    pub fn headline(&self) -> String {
        if self.paused {
            "Paused by manager".into()
        } else if !self.reachable {
            "Can't reach server".into()
        } else if self.registration == "pending" {
            "Waiting for approval".into()
        } else if matches!(self.registration.as_str(), "rejected" | "revoked") {
            "Blocked by the administrator".into()
        } else {
            "Recording".into()
        }
    }

    /// The text printed by `tokentally-agent status`.
    pub fn report(&self) -> String {
        let or_dash = |v: &Option<String>| v.clone().unwrap_or_else(|| "—".into());
        let mut lines = vec![
            format!("ClaudeWatch agent {}", self.agent_version),
            format!("  Status          {}", self.headline()),
            format!("  Server          {}", self.server_url),
            format!(
                "  PC / developer  {} / {}",
                self.pc_name, self.developer_name
            ),
            format!(
                "  Today           {} tokens recorded, {} replies",
                self.today_tokens, self.today_replies
            ),
            format!("  Last collected  {}", or_dash(&self.last_collected_at)),
            format!("  Last contact    {}", or_dash(&self.last_contact_at)),
            format!("  Waiting to send {} event(s)", self.queued_events),
            format!("  Hook            {}", or_dash(&self.hook_status)),
        ];
        if self.paused {
            lines.push(format!("  Pause message   {}", self.pause_message));
        }
        if let Some(message) = &self.message {
            lines.push(format!("  Note            {message}"));
        }
        lines.push(format!("  Updated         {}", or_dash(&self.updated_at)));
        lines.join("\n")
    }
}

pub struct StatusFile;

impl StatusFile {
    pub fn write(data_dir: &Path, status: &Status) -> std::io::Result<()> {
        crate::fsutil::write_json(&data_dir.join("status.json"), status)
    }

    pub fn read(data_dir: &Path) -> Option<Status> {
        crate::fsutil::read_json(&data_dir.join("status.json"))
    }
}
