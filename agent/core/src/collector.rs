//! Finds Claude Code transcripts, reads them incrementally and turns their
//! usage into per-session, per-slot absolute figures for the server.
//!
//! A session's usage lives in its main transcript
//! `<config>/projects/<project>/<session>.jsonl` and in its subagents'
//! transcripts `<config>/projects/<project>/<session>/subagents/*.jsonl`, whose
//! usage is not repeated in the main file. A session's slot is the sum over
//! all of its files.
//!
//! The server stores each slot's absolute value and replaces it on every
//! report, so re-reading a file, reinstalling the agent or reopening an old
//! chat never counts anything twice.

use crate::events::{Event, EventKind};
use crate::transcript::FileCursor;
use crate::usage::{iso, Slot};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

/// Bump to make every PC re-read and re-report its history once. Careful:
/// a chat whose older files Claude Code has deleted is re-reported with less
/// than the server has, and the server takes the new figures.
pub const HISTORY_SCAN_VERSION: u32 = 1;
/// Bump to make every PC send the project name of each chat it reported
/// before, on its own (no figures, so nothing the server has is replaced).
pub const PROJECT_PASS_VERSION: u32 = 1;
/// Slots per `usage.slots` event.
pub const SLOTS_PER_EVENT: usize = 200;
/// A session's changed slots are reported at most this often.
pub const EMIT_EVERY_MS: i64 = 60_000;
/// No reply for this long: the chat is idle.
pub const IDLE_AFTER_MS: i64 = 10 * 60_000;
/// No reply for this long: the chat has ended.
pub const ENDED_AFTER_MS: i64 = 60 * 60_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrackedFile {
    pub session: String,
    pub cursor: FileCursor,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SessionInfo {
    /// Slots changed since they were last reported.
    pub pending: BTreeSet<i64>,
    /// When this session's slots were last reported, ms.
    pub emitted_at: i64,
    /// The activity state last reported: working, idle or ended.
    pub activity: Option<String>,
}

/// Everything the collector persists (inside the agent's state file).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CollectorState {
    pub history_scan_version: u32,
    /// The project-name pass done (see [`PROJECT_PASS_VERSION`]).
    #[serde(default)]
    pub project_pass_version: u32,
    /// Chats whose project name is still to be sent on its own.
    #[serde(default)]
    pub name_only: BTreeSet<String>,
    /// Path -> file cursor.
    pub files: BTreeMap<String, TrackedFile>,
    pub sessions: BTreeMap<String, SessionInfo>,
}

#[derive(Debug, Default)]
pub struct PollSummary {
    pub files_read: u32,
    pub new_replies: u32,
    pub bad_lines: u32,
    pub errors: Vec<String>,
}

/// Session ids are UUIDs; anything else in that position is not a transcript.
fn valid_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Every transcript under `<config>/projects`, with the session it belongs to.
pub fn discover(config_dir: &Path) -> Vec<(PathBuf, String)> {
    let mut found = Vec::new();
    let Ok(projects) = fs::read_dir(config_dir.join("projects")) else {
        return found;
    };
    for project in projects.flatten() {
        let Ok(entries) = fs::read_dir(project.path()) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let name = entry.file_name().to_string_lossy().into_owned();
            if kind.is_file() {
                if let Some(session) = name.strip_suffix(".jsonl") {
                    if valid_session_id(session) {
                        found.push((path, session.to_string()));
                    }
                }
            } else if kind.is_dir() && valid_session_id(&name) {
                let Ok(subs) = fs::read_dir(path.join("subagents")) else {
                    continue;
                };
                for sub in subs.flatten() {
                    let sub_path = sub.path();
                    let is_jsonl = sub_path.extension().is_some_and(|e| e == "jsonl");
                    if is_jsonl && sub.file_type().is_ok_and(|t| t.is_file()) {
                        found.push((sub_path, name.clone()));
                    }
                }
            }
        }
    }
    found.sort();
    found
}

fn mtime_ms(path: &Path) -> Option<(u64, i64)> {
    let meta = fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as i64;
    Some((meta.len(), mtime))
}

impl CollectorState {
    /// Reads every new or changed transcript, however old: Claude Code
    /// deletes them after a while, so whatever is still there is read.
    pub fn poll(&mut self, config_dir: &Path, _now: i64) -> PollSummary {
        if self.history_scan_version < HISTORY_SCAN_VERSION {
            // Read everything again from the start; the server replaces slots.
            self.files.clear();
            self.history_scan_version = HISTORY_SCAN_VERSION;
        }
        if self.project_pass_version < PROJECT_PASS_VERSION {
            // Chats read before project names were kept: find each one's
            // project, to send on its own.
            for (path, tracked) in self.files.iter_mut() {
                if tracked.cursor.project.is_none() {
                    if let Ok(Some(project)) = crate::transcript::project_of_file(Path::new(path)) {
                        tracked.cursor.project = Some(project);
                        self.name_only.insert(tracked.session.clone());
                    }
                }
            }
            self.project_pass_version = PROJECT_PASS_VERSION;
        }
        let mut summary = PollSummary::default();
        let found = discover(config_dir);
        let present: BTreeSet<String> = found
            .iter()
            .map(|(p, _)| p.to_string_lossy().into_owned())
            .collect();

        for (path, session) in found {
            let key = path.to_string_lossy().into_owned();
            let Some((size, mtime)) = mtime_ms(&path) else {
                continue;
            };
            match self.files.get(&key) {
                Some(t) if t.cursor.size == size && t.cursor.mtime == mtime => continue,
                _ => {}
            }
            let tracked = self
                .files
                .entry(key.clone())
                .or_insert_with(|| TrackedFile {
                    session: session.clone(),
                    cursor: FileCursor::default(),
                });
            match tracked.cursor.read(&path) {
                Ok(outcome) => {
                    summary.files_read += 1;
                    summary.new_replies += outcome.new_replies;
                    summary.bad_lines += outcome.bad_lines;
                    if !outcome.changed.is_empty() {
                        self.sessions
                            .entry(session)
                            .or_default()
                            .pending
                            .extend(outcome.changed);
                    }
                }
                Err(err) => summary.errors.push(format!("{}: {err}", path.display())),
            }
        }

        // Forget files Claude Code has deleted, and sessions with no files left
        // and nothing waiting to be reported. The server keeps their history.
        self.files.retain(|k, _| present.contains(k));
        let live: BTreeSet<&String> = self.files.values().map(|t| &t.session).collect();
        self.sessions
            .retain(|id, info| live.contains(id) || !info.pending.is_empty());
        summary
    }

    fn files_of<'a>(&'a self, session: &'a str) -> impl Iterator<Item = &'a FileCursor> + 'a {
        self.files
            .values()
            .filter(move |t| t.session == session)
            .map(|t| &t.cursor)
    }

    /// A session's absolute usage in one slot: the sum over its files.
    pub fn session_slot(&self, session: &str, start: i64) -> Slot {
        let mut total = Slot::default();
        for cursor in self.files_of(session) {
            if let Some(slot) = cursor.slots.get(&start) {
                total.absorb(slot);
            }
        }
        total
    }

    /// The newest reply time across a session's files, ms.
    pub fn last_reply(&self, session: &str) -> Option<i64> {
        self.files_of(session).filter_map(|c| c.last_at).max()
    }

    /// Replies and tokens recorded since `since` (ms), for "my usage today".
    pub fn usage_since(&self, since: i64) -> (u64, u32) {
        let mut tokens = 0u64;
        let mut replies = 0u32;
        for tracked in self.files.values() {
            for (_, slot) in tracked
                .cursor
                .slots
                .range(crate::usage::slot_start(since)..)
            {
                tokens = tokens.saturating_add(slot.totals.grand_total());
                replies = replies.saturating_add(slot.messages);
            }
        }
        (tokens, replies)
    }

    /// The Claude Code version in the most recently written transcript.
    pub fn claude_code_version(&self) -> Option<String> {
        self.files
            .values()
            .filter(|t| t.cursor.version.is_some())
            .max_by_key(|t| t.cursor.last_at.unwrap_or(0))
            .and_then(|t| t.cursor.version.clone())
    }

    /// The oldest and newest reply of a session across all its files, and the
    /// project of the most recently written one.
    fn span(&self, session: &str) -> (Option<i64>, Option<i64>, Option<String>) {
        let mut files: Vec<&FileCursor> = self.files_of(session).collect();
        files.sort_by_key(|c| std::cmp::Reverse(c.last_at));
        let first = files.iter().filter_map(|c| c.first_at).min();
        let last = files.iter().filter_map(|c| c.last_at).max();
        let project = files.iter().find_map(|c| c.project.clone());
        (first, last, project)
    }

    /// `usage.slots` events for sessions with changed slots. Unless `force`,
    /// a session is reported at most once per [`EMIT_EVERY_MS`].
    pub fn take_slot_events(&mut self, device_id: &str, now: i64, force: bool) -> Vec<Event> {
        let due: Vec<String> = self
            .sessions
            .iter()
            .filter(|(_, info)| {
                !info.pending.is_empty() && (force || now - info.emitted_at >= EMIT_EVERY_MS)
            })
            .map(|(id, _)| id.clone())
            .collect();

        let mut events = Vec::new();
        for session in due {
            let pending: Vec<i64> = self.sessions[&session].pending.iter().copied().collect();
            let (first, last, project) = self.span(&session);
            for chunk in pending.chunks(SLOTS_PER_EVENT) {
                let slots: Vec<serde_json::Value> = chunk
                    .iter()
                    .map(|&start| {
                        let slot = self.session_slot(&session, start);
                        json!({
                            "start": iso(start),
                            "lastAt": iso(if slot.last_at > 0 { slot.last_at } else { start }),
                            "totals": slot.totals,
                            "messages": slot.messages,
                            "models": slot.models,
                        })
                    })
                    .collect();
                let payload = json!({
                    "sessionId": session,
                    "firstAt": first.map(iso),
                    "lastAt": last.map(iso),
                    "project": project,
                    "slots": slots,
                });
                events.push(Event::new(
                    device_id,
                    EventKind::UsageSlots,
                    &session,
                    payload,
                ));
            }
            let info = self.sessions.get_mut(&session).expect("session exists");
            info.pending.clear();
            info.emitted_at = now;
        }
        // Project names for chats reported before they were kept, on their
        // own: no slots, so the figures the server has stay as they are.
        let named: Vec<String> = std::mem::take(&mut self.name_only).into_iter().collect();
        for session in named {
            let (_, _, project) = self.span(&session);
            if let Some(project) = project {
                let payload = json!({ "sessionId": session, "project": project, "slots": [] });
                events.push(Event::new(
                    device_id,
                    EventKind::UsageSlots,
                    &session,
                    payload,
                ));
            }
        }
        events
    }

    /// `session.activity` events for chats whose working / idle / ended state
    /// changed. Chats that ended before the agent first saw them are not
    /// announced, so the history scan does not flood the Live page.
    pub fn take_activity_events(&mut self, device_id: &str, now: i64) -> Vec<Event> {
        let mut events = Vec::new();
        let ids: Vec<String> = self.sessions.keys().cloned().collect();
        for session in ids {
            let Some(last) = self.last_reply(&session) else {
                continue;
            };
            let quiet = now - last;
            let (state, at) = if quiet < IDLE_AFTER_MS {
                ("working", last)
            } else if quiet < ENDED_AFTER_MS {
                ("idle", last + IDLE_AFTER_MS)
            } else {
                ("ended", last + ENDED_AFTER_MS)
            };
            let info = self.sessions.get_mut(&session).expect("session exists");
            if info.activity.as_deref() == Some(state) {
                continue;
            }
            let first_sighting = info.activity.is_none();
            info.activity = Some(state.to_string());
            if first_sighting && state == "ended" {
                continue;
            }
            let payload = json!({ "sessionId": session, "state": state, "at": iso(at) });
            events.push(Event::new(
                device_id,
                EventKind::SessionActivity,
                &session,
                payload,
            ));
        }
        events
    }
}
