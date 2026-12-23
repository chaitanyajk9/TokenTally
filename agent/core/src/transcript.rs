//! Reading Claude Code session transcripts, incrementally and metadata-only.
//!
//! ## What is read
//!
//! Each line is deserialised into [`Line`], which names only usage metadata:
//! the line type, timestamp, working folder, Claude Code version, message id,
//! request id, model and the token counts. serde skips every other field
//! without keeping it, so prompt text, replies, code, tool inputs and
//! outputs, Claude Code's generated chat titles and the git branch never
//! enter the agent. Only the project's *name* (the git repository's folder
//! name, not its path) leaves this module.
//!
//! ## Counting rules (verified on real transcripts, see docs/ARCHITECTURE.md F4)
//!
//! - Claude Code writes 1–6 lines per API reply while streaming and repeats the
//!   same `usage` on each, so a reply is counted once, keyed by `message.id`
//!   (falling back to `requestId`). A line with neither is not counted.
//! - Placeholder models such as `<synthetic>` are not replies and are ignored.
//! - Usage is filed in the 15-minute slot of the reply's own timestamp.
//!
//! ## Incremental reads
//!
//! A [`FileCursor`] remembers how far a file was read, the reply ids already
//! counted and the file's per-slot usage. Only complete lines are consumed; a
//! half-written last line waits for the next read. A file that shrank or whose
//! first bytes changed was replaced, and is read again from the start.

use crate::usage::{slot_start, Slot, Totals};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;

/// How many leading bytes identify a file.
const HEAD_BYTES: usize = 1024;
/// Upper bound on one read, so a huge transcript never loads into memory whole.
const CHUNK: u64 = 32 * 1024 * 1024;

#[derive(Deserialize)]
struct Line {
    #[serde(rename = "type")]
    kind: Option<String>,
    timestamp: Option<String>,
    /// The working folder, read only to name the project (see [`project_name`]).
    cwd: Option<String>,
    // The git branch on each line is not read.
    version: Option<String>,
    #[serde(rename = "requestId")]
    request_id: Option<String>,
    message: Option<Message>,
}

#[derive(Deserialize)]
struct Message {
    id: Option<String>,
    model: Option<String>,
    usage: Option<RawUsage>,
}

#[derive(Deserialize)]
struct RawUsage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
    output_tokens_details: Option<OutputDetails>,
}

#[derive(Deserialize)]
struct OutputDetails {
    thinking_tokens: Option<u64>,
}

/// What the agent remembers about one transcript file.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FileCursor {
    /// Bytes consumed so far (always at a line boundary).
    pub offset: u64,
    /// File size at the last read.
    pub size: u64,
    /// SHA-256 of the first `head_len` bytes, to notice a replaced file.
    pub head: Option<String>,
    pub head_len: u64,
    /// Reply ids already counted.
    pub seen: HashSet<String>,
    /// This file's usage per slot start (ms).
    pub slots: BTreeMap<i64, Slot>,
    /// The project's name: the folder name of the git repository the newest
    /// reply was made in (or of the working folder outside a repository).
    #[serde(default)]
    pub project: Option<String>,
    /// The working folder `project` was worked out from; kept in memory only,
    /// so the repository is looked up once per folder, not once per line.
    #[serde(skip)]
    cwd: Option<String>,
    pub version: Option<String>,
    /// Oldest and newest counted reply, ms.
    pub first_at: Option<i64>,
    pub last_at: Option<i64>,
    /// File modification time at the last read, ms.
    pub mtime: i64,
}

/// The outcome of reading new lines from a file.
#[derive(Debug, Default)]
pub struct ReadOutcome {
    /// Slot starts whose usage changed (including slots that disappeared
    /// because the file was replaced).
    pub changed: Vec<i64>,
    /// Replies newly counted.
    pub new_replies: u32,
    /// The file was replaced and re-read from the start.
    pub reset: bool,
    /// Lines that were not valid JSON.
    pub bad_lines: u32,
}

/// The last part of a path, on any OS's path syntax.
fn folder_name(path: &str) -> Option<String> {
    path.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty() && !s.ends_with(':'))
        .map(|s| s.chars().take(200).collect())
}

/// The project name for a working folder: the folder name of the git
/// repository it is in, so work in `shop/src/api` shows as `shop`. Outside a
/// repository, the working folder's own name. A repository at the home
/// folder or above it (a dotfiles repository) does not count.
pub fn project_name(cwd: &str) -> Option<String> {
    let path = Path::new(cwd);
    let home = dirs::home_dir();
    let root = path
        .ancestors()
        .filter(|p| !p.as_os_str().is_empty())
        .take_while(|p| home.as_deref().is_none_or(|h| !h.starts_with(p)))
        .find(|p| p.join(".git").exists());
    match root {
        Some(root) => folder_name(&root.to_string_lossy()),
        None => folder_name(cwd),
    }
}

/// The project of a transcript already read: from the working folder on its
/// last line that has one. Only `cwd` is parsed; everything else on the line
/// is skipped. For chats read before the agent kept project names.
pub fn project_of_file(path: &Path) -> io::Result<Option<String>> {
    #[derive(Deserialize)]
    struct CwdOnly {
        cwd: Option<String>,
    }
    let reader = io::BufReader::new(File::open(path)?);
    let mut last: Option<String> = None;
    for line in io::BufRead::split(reader, b'\n') {
        let line = line?;
        if !contains(&line, b"\"cwd\"") {
            continue;
        }
        if let Ok(CwdOnly { cwd: Some(cwd) }) = serde_json::from_slice(&line) {
            if !cwd.is_empty() {
                last = Some(cwd);
            }
        }
    }
    Ok(last.as_deref().and_then(project_name))
}

fn head_hash(file: &mut File, len: u64) -> io::Result<String> {
    let mut buf = vec![0u8; len as usize];
    file.seek(SeekFrom::Start(0))?;
    file.read_exact(&mut buf)?;
    Ok(hex::encode(Sha256::digest(&buf)))
}

impl FileCursor {
    /// Reads everything appended since the last call. `mtime_fallback` dates a
    /// reply that has no usable timestamp (rare).
    pub fn read(&mut self, path: &Path) -> io::Result<ReadOutcome> {
        let mut file = File::open(path)?;
        let meta = file.metadata()?;
        let size = meta.len();
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or_else(crate::usage::now_ms);

        let mut outcome = ReadOutcome::default();

        // Replaced? Shorter than before, or different first bytes.
        let replaced = size < self.size
            || (self.head.is_some()
                && (size < self.head_len
                    || head_hash(&mut file, self.head_len)? != *self.head.as_ref().unwrap()));
        if replaced {
            outcome.reset = true;
            outcome.changed.extend(self.slots.keys().copied());
            *self = FileCursor::default();
        }

        let mut offset = self.offset;
        let mut carry: Vec<u8> = Vec::new();
        while offset + (carry.len() as u64) < size {
            let start = offset + carry.len() as u64;
            let len = (size - start).min(CHUNK);
            let mut buf = vec![0u8; len as usize];
            file.seek(SeekFrom::Start(start))?;
            file.read_exact(&mut buf)?;
            carry.extend_from_slice(&buf);
            // Consume complete lines only.
            let Some(last_nl) = carry.iter().rposition(|&b| b == b'\n') else {
                continue;
            };
            let complete: Vec<u8> = carry.drain(..=last_nl).collect();
            let text = if offset == 0 {
                crate::fsutil::strip_bom(&complete)
            } else {
                &complete[..]
            };
            self.parse(text, mtime, &mut outcome);
            offset += complete.len() as u64;
        }

        self.offset = offset;
        self.size = size;
        self.mtime = mtime;
        if self.head.is_none() && size > 0 {
            let len = size.min(HEAD_BYTES as u64);
            self.head = Some(head_hash(&mut file, len)?);
            self.head_len = len;
        } else if self.head_len < HEAD_BYTES as u64 && size > self.head_len {
            // Grow the fingerprint until it covers HEAD_BYTES.
            let len = size.min(HEAD_BYTES as u64);
            self.head = Some(head_hash(&mut file, len)?);
            self.head_len = len;
        }
        outcome.changed.sort_unstable();
        outcome.changed.dedup();
        Ok(outcome)
    }

    fn parse(&mut self, text: &[u8], mtime: i64, outcome: &mut ReadOutcome) {
        for raw in text.split(|&b| b == b'\n') {
            if raw.is_empty() {
                continue;
            }
            // Cheap pre-filter: only assistant lines carry usage.
            if !contains(raw, b"\"assistant\"") {
                continue;
            }
            let line: Line = match serde_json::from_slice(raw) {
                Ok(line) => line,
                Err(_) => {
                    outcome.bad_lines += 1;
                    continue;
                }
            };
            if line.kind.as_deref() != Some("assistant") {
                continue;
            }
            if let Some(cwd) = line.cwd.filter(|c| !c.is_empty()) {
                if self.cwd.as_deref() != Some(cwd.as_str()) {
                    self.project = project_name(&cwd);
                    self.cwd = Some(cwd);
                }
            }
            if let Some(version) = line.version.filter(|v| !v.is_empty()) {
                self.version = Some(version.chars().take(40).collect());
            }
            let Some(message) = line.message else {
                continue;
            };
            let Some(usage) = message.usage else { continue };
            let model = message.model.unwrap_or_default();
            if model.starts_with('<') {
                continue; // <synthetic> and similar placeholders are not replies
            }
            let Some(key) = message.id.or(line.request_id).filter(|k| !k.is_empty()) else {
                continue; // cannot de-duplicate safely, so do not count
            };
            if !self.seen.insert(key) {
                continue;
            }

            let at = line
                .timestamp
                .as_deref()
                .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
                .map(|t| t.timestamp_millis())
                .unwrap_or(mtime);
            let totals = Totals {
                input_tokens: usage.input_tokens,
                output_tokens: usage.output_tokens,
                cache_creation_input_tokens: usage.cache_creation_input_tokens,
                cache_read_input_tokens: usage.cache_read_input_tokens,
                thinking_tokens: usage.output_tokens_details.and_then(|d| d.thinking_tokens),
            };
            let start = slot_start(at);
            let slot = self.slots.entry(start).or_default();
            slot.totals.add(&totals);
            slot.messages += 1;
            if !model.is_empty() {
                *slot
                    .models
                    .entry(model.chars().take(120).collect())
                    .or_default() += 1;
            }
            slot.last_at = slot.last_at.max(at);
            self.first_at = Some(self.first_at.map_or(at, |f| f.min(at)));
            self.last_at = Some(self.last_at.map_or(at, |l| l.max(at)));
            outcome.changed.push(start);
            outcome.new_replies += 1;
        }
    }
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::project_name;

    #[test]
    fn project_is_the_git_repository_folder() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("shop");
        let deep = repo.join("src").join("api");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        assert_eq!(
            project_name(&deep.to_string_lossy()).as_deref(),
            Some("shop")
        );
        assert_eq!(
            project_name(&repo.to_string_lossy()).as_deref(),
            Some("shop")
        );
        // A worktree or submodule has a .git file instead of a folder.
        let worktree = dir.path().join("shop-fix");
        std::fs::create_dir_all(worktree.join("lib")).unwrap();
        std::fs::write(worktree.join(".git"), "gitdir: ../shop/.git/worktrees/x").unwrap();
        assert_eq!(
            project_name(&worktree.join("lib").to_string_lossy()).as_deref(),
            Some("shop-fix")
        );
        // Outside a repository: the folder's own name.
        let plain = dir.path().join("notes").join("drafts");
        std::fs::create_dir_all(&plain).unwrap();
        assert_eq!(
            project_name(&plain.to_string_lossy()).as_deref(),
            Some("drafts")
        );
    }

    #[test]
    fn project_name_of_paths_from_any_os() {
        assert_eq!(
            project_name("/no/such/place/billing/").as_deref(),
            Some("billing")
        );
        assert_eq!(
            project_name(r"C:\Users\Ada\no-such\shop").as_deref(),
            Some("shop")
        );
        assert_eq!(project_name("/"), None);
        assert_eq!(project_name(r"C:\"), None);
    }
}
