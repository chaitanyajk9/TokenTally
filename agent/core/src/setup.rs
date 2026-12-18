//! The one-time setup: PC name and developer name, and that the privacy
//! notice was shown. Not secret; kept in `<data>/setup.json`.

use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
    pub pc_name: String,
    pub developer_name: String,
    pub completed_at: Option<String>,
    pub notice_shown_at: Option<String>,
}

impl Setup {
    pub fn load(data_dir: &Path) -> Option<Setup> {
        crate::fsutil::read_json::<Setup>(&data_dir.join("setup.json"))
            .filter(|s| s.completed_at.is_some())
    }

    pub fn save(&self, data_dir: &Path) -> std::io::Result<()> {
        crate::fsutil::write_json(&data_dir.join("setup.json"), self)
    }

    /// Validates and completes a setup from what the person typed.
    pub fn complete(pc_name: &str, developer_name: &str) -> Result<Setup, String> {
        let pc_name = pc_name.trim();
        let developer_name = developer_name.trim();
        if pc_name.is_empty() || pc_name.chars().count() > 120 {
            return Err("Enter a PC name (up to 120 characters).".into());
        }
        if developer_name.is_empty() || developer_name.chars().count() > 120 {
            return Err("Enter your name (up to 120 characters).".into());
        }
        let now = crate::usage::iso(crate::usage::now_ms());
        Ok(Setup {
            pc_name: pc_name.to_string(),
            developer_name: developer_name.to_string(),
            completed_at: Some(now.clone()),
            notice_shown_at: Some(now),
        })
    }
}

/// The notice shown on first run, in the setup window and in the terminal.
pub const PRIVACY_NOTICE: &str = "\
ClaudeWatch records how you use Claude Code on this PC and sends it to your
company's ClaudeWatch server.

What is collected:
  - token counts by type (input, output, cache write, cache read)
  - number of replies, model names, and when they happened
  - chat (session) ids
  - the name of the project you work in (the git repository's folder name,
    not its path)
  - Claude Code version, PC name, your name, and the operating system

What is never collected:
  - your prompts, Claude's replies, code, file contents, tool inputs or outputs
  - the folder's full path, or your git branch
  - anything from claude.ai, the Claude desktop app, browsers or other tools
  - your Claude login. It is never read or copied.

Your manager can pause Claude Code on your PCs or log this PC out of
Claude Code. The figures are tokens recorded, not your plan's usage limit.
More detail: docs/PRIVACY.md.";
