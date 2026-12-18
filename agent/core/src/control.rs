//! The administrator's controls on this PC: the pause policy (kept in
//! `policy.json` for the hook), the hook entry in Claude Code's settings
//! (checked every minute and put back if removed), and one-shot commands
//! (log out), whose results go back to the server.

use crate::agent::{Extensions, TickContext};
use crate::api::{Command, HeartbeatRequest, HeartbeatResponse, Policy};
use crate::hook::{HookState, SettingsFile};
use crate::policy::PolicyFile;
use crate::usage::iso;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

const HOOK_CHECK_EVERY_MS: i64 = 60_000;
const POLICY_EVERY_MS: i64 = 30_000;
/// How long the dashboard shows "repaired" after the hook was put back.
const REPAIRED_SHOWN_MS: i64 = 24 * 3_600_000;
const COMMANDS_KEPT: usize = 100;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct State {
    /// Set once the hook was first installed: a missing hook after that was
    /// removed by someone.
    hook_installed_at: Option<String>,
    repaired_at_ms: Option<i64>,
    commands: BTreeMap<i64, Done>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Done {
    kind: String,
    ok: bool,
    detail: String,
    reported: bool,
}

pub struct Controls {
    claude_dir: PathBuf,
    data_dir: PathBuf,
    settings: SettingsFile,
    entry: Option<serde_json::Value>,
    /// Claude Code's managed drop-in; when it holds our hook, this PC is locked.
    managed: PathBuf,
    repair: Arc<AtomicBool>,
    state: State,
    hook_status: Option<String>,
    hook_status_at: Option<String>,
    hook_problem: Option<String>,
    policy: Option<PolicyFile>,
    next_hook_check: i64,
    next_policy: i64,
}

impl Controls {
    /// `entry`: the hook entry to keep in Claude Code's settings (None leaves
    /// the settings alone and reports the hook as failed).
    pub fn new(
        claude_dir: PathBuf,
        data_dir: PathBuf,
        entry: Option<serde_json::Value>,
    ) -> Controls {
        let state: State =
            crate::fsutil::read_json(&data_dir.join("control.json")).unwrap_or_default();
        Controls {
            settings: SettingsFile::new(&claude_dir, &data_dir),
            policy: PolicyFile::read(&data_dir),
            claude_dir,
            data_dir,
            entry,
            managed: crate::locked::dropin_path(),
            repair: Arc::new(AtomicBool::new(false)),
            state,
            hook_status: None,
            hook_status_at: None,
            hook_problem: None,
            next_hook_check: 0,
            next_policy: 0,
        }
    }

    /// For this program, with the real paths.
    pub fn for_this_program() -> Controls {
        let entry = crate::hook::entry_for_this_program()
            .map_err(|e| tracing::error!("cannot find this program's path: {e}"))
            .ok();
        Controls::new(
            crate::paths::claude_config_dir(),
            crate::paths::data_dir(),
            entry,
        )
    }

    /// Uses another managed drop-in path (tests).
    pub fn with_managed_dropin(mut self, path: PathBuf) -> Controls {
        self.managed = path;
        self
    }

    /// Set it to check and repair the hook now (tray "Repair").
    pub fn repair_trigger(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.repair)
    }

    fn save(&mut self) {
        while self.state.commands.len() > COMMANDS_KEPT {
            self.state.commands.pop_first();
        }
        if let Err(e) = crate::fsutil::write_json(&self.data_dir.join("control.json"), &self.state)
        {
            tracing::warn!("could not save control state: {e}");
        }
    }

    fn set_hook_status(&mut self, now: i64, value: &str, problem: Option<String>) {
        if self.hook_status.as_deref() != Some(value) {
            self.hook_status = Some(value.to_string());
            self.hook_status_at = Some(iso(now));
        }
        self.hook_problem = problem;
    }

    /// Checks the hook entry and puts it back when it is missing.
    pub fn check_hook(&mut self, now: i64) {
        // Locked mode: the hook is in managed settings. A copy in the user's
        // settings would only run it twice, so it is taken out.
        if crate::locked::holds_our_hook(&self.managed) {
            match self.settings.uninstall() {
                Ok(0) => {}
                Ok(_) => tracing::info!("locked mode: removed the user-level copy of the hook"),
                Err(e) => tracing::debug!("locked mode: {e}"),
            }
            self.set_hook_status(now, "locked", None);
            return;
        }
        let Some(entry) = self.entry.clone() else {
            self.set_hook_status(now, "failed", Some("this program's path is unknown".into()));
            return;
        };
        match self.settings.state(&entry) {
            HookState::Installed => {
                let recently = self
                    .state
                    .repaired_at_ms
                    .is_some_and(|at| now - at < REPAIRED_SHOWN_MS);
                self.set_hook_status(now, if recently { "repaired" } else { "ok" }, None);
                if self.state.hook_installed_at.is_none() {
                    self.state.hook_installed_at = Some(iso(now));
                    self.save();
                }
            }
            found @ (HookState::Missing | HookState::Stale) => {
                // Stale is our own entry with an old path (the app moved).
                let removed = found == HookState::Missing && self.state.hook_installed_at.is_some();
                match self.settings.install(&entry) {
                    Ok(_) => {
                        if removed {
                            tracing::warn!("the pause hook was removed from Claude Code's settings; put it back");
                            self.state.repaired_at_ms = Some(now);
                            self.set_hook_status(now, "repaired", None);
                        } else {
                            tracing::info!(
                                "pause hook installed in {}",
                                self.settings.path.display()
                            );
                            self.set_hook_status(now, "ok", None);
                        }
                        self.state.hook_installed_at = Some(iso(now));
                        self.save();
                    }
                    Err(e) => {
                        tracing::error!("could not install the pause hook: {e}");
                        self.set_hook_status(
                            now,
                            if removed { "removed" } else { "failed" },
                            Some(e),
                        );
                    }
                }
            }
            HookState::Unreadable(e) => {
                tracing::error!("{e}");
                self.set_hook_status(now, "failed", Some(e));
            }
        }
    }

    fn apply_policy(&mut self, now: i64, policy: &Policy) {
        let file = PolicyFile {
            paused: policy.paused,
            message: policy.message.chars().take(500).collect(),
            updated_at: policy.updated_at.clone(),
            fetched_at_ms: now,
        };
        if self.policy.as_ref().map(|p| p.paused) != Some(file.paused) {
            tracing::info!(paused = file.paused, "pause policy changed");
        }
        if let Err(e) = file.write(&self.data_dir) {
            tracing::error!("could not write the pause policy: {e}");
        }
        self.policy = Some(file);
    }

    fn run_commands(&mut self, ctx: &TickContext<'_>, commands: &[Command]) {
        for command in commands {
            if self.state.commands.contains_key(&command.id) {
                continue;
            }
            let outcome = match command.kind.as_str() {
                "logout" => {
                    tracing::warn!("the administrator asked to log Claude Code out on this PC");
                    let outcome = crate::logout::log_out(&self.claude_dir);
                    tracing::info!(ok = outcome.ok, "log out: {}", outcome.detail);
                    outcome
                }
                other => crate::logout::Outcome {
                    ok: false,
                    detail: format!("this agent does not know the command \"{other}\""),
                },
            };
            self.state.commands.insert(
                command.id,
                Done {
                    kind: command.kind.clone(),
                    ok: outcome.ok,
                    detail: outcome.detail,
                    reported: false,
                },
            );
            self.save();
        }
        self.report_results(ctx);
    }

    fn report_results(&mut self, ctx: &TickContext<'_>) {
        let Some(token) = ctx.token.as_deref() else {
            return;
        };
        let mut changed = false;
        for (id, done) in self.state.commands.iter_mut().filter(|(_, d)| !d.reported) {
            match ctx
                .api
                .command_result(token, ctx.device_id, *id, done.ok, &done.detail)
            {
                Ok(_) => {
                    done.reported = true;
                    changed = true;
                }
                // The server no longer knows it (PC removed): nothing to report.
                Err(e) if e.status() == Some(404) => {
                    done.reported = true;
                    changed = true;
                }
                Err(e) => {
                    tracing::warn!("could not report the {} result: {e}", done.kind);
                    break;
                }
            }
        }
        if changed {
            self.save();
        }
    }

    fn publish(&self, ctx: &mut TickContext<'_>) {
        let paused = self.policy.as_ref().is_some_and(|p| p.paused);
        ctx.status.paused = paused;
        ctx.status.pause_message = if paused {
            self.policy
                .as_ref()
                .map(|p| p.message.clone())
                .unwrap_or_default()
        } else {
            String::new()
        };
        ctx.status.hook_status = match (&self.hook_status, &self.hook_problem) {
            (Some(s), Some(p)) => Some(format!("{s}: {p}")),
            (Some(s), None) => Some(s.clone()),
            (None, _) => None,
        };
    }
}

impl Extensions for Controls {
    fn tick(&mut self, ctx: &mut TickContext<'_>) {
        let now = ctx.now;
        if self.repair.swap(false, Ordering::Relaxed) || now >= self.next_hook_check {
            self.check_hook(now);
            self.next_hook_check = now + HOOK_CHECK_EVERY_MS;
        }
        if now >= self.next_policy {
            self.next_policy = now + POLICY_EVERY_MS;
            if let Some(token) = ctx.token.clone() {
                match ctx.api.policy(&token, ctx.device_id) {
                    Ok(resp) => {
                        self.apply_policy(now, &resp.policy);
                        self.run_commands(ctx, &resp.commands);
                    }
                    Err(e) => tracing::debug!("policy poll: {e}"),
                }
            }
        }
        self.publish(ctx);
    }

    fn heartbeat_fields(&self, req: &mut HeartbeatRequest) {
        req.hook_status = self.hook_status.clone();
        req.hook_status_at = self.hook_status_at.clone();
        req.paused = self.policy.as_ref().map(|p| p.paused);
    }

    fn on_heartbeat(&mut self, ctx: &mut TickContext<'_>, resp: &HeartbeatResponse) {
        if let Some(policy) = &resp.policy {
            self.apply_policy(ctx.now, policy);
        }
        self.run_commands(ctx, &resp.commands);
        self.publish(ctx);
    }
}

/// `tokentally-agent repair-hook`: installs or repairs the hook now.
pub fn repair_now() -> Result<String, String> {
    let entry = crate::hook::entry_for_this_program().map_err(|e| e.to_string())?;
    let settings = SettingsFile::new(
        &crate::paths::claude_config_dir(),
        &crate::paths::data_dir(),
    );
    let changed = settings.install(&entry)?;
    Ok(if changed {
        format!("Added ClaudeWatch's hook to {}.", settings.path.display())
    } else {
        format!(
            "ClaudeWatch's hook is in place in {}.",
            settings.path.display()
        )
    })
}

/// `tokentally-agent remove-hook`: for uninstallers.
pub fn remove_now() -> Result<String, String> {
    let settings = SettingsFile::new(
        &crate::paths::claude_config_dir(),
        &crate::paths::data_dir(),
    );
    let removed = settings.uninstall()?;
    Ok(format!(
        "Removed {removed} ClaudeWatch hook entr{} from {}.",
        if removed == 1 { "y" } else { "ies" },
        settings.path.display()
    ))
}
