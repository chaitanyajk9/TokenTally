//! The offline queue: one file per event in `<data>/queue/`, delivered in
//! order. A LAN outage, a sleeping laptop or a server upgrade loses nothing.

use crate::events::Event;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::PathBuf;

/// Events kept while the server is unreachable; beyond this the oldest go.
pub const MAX_EVENTS: usize = 20_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Queued {
    pub seq: u64,
    pub event: Event,
    #[serde(default)]
    pub attempts: u32,
}

pub struct Queue {
    dir: PathBuf,
    next_seq: u64,
    ids: HashSet<String>,
    seqs: Vec<u64>,
    /// Events dropped because the queue was full, since the agent started.
    pub dropped: u64,
}

fn file_name(seq: u64) -> String {
    format!("{seq:020}.json")
}

impl Queue {
    pub fn open(dir: PathBuf) -> io::Result<Queue> {
        fs::create_dir_all(&dir)?;
        let mut seqs = Vec::new();
        let mut ids = HashSet::new();
        for entry in fs::read_dir(&dir)?.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(seq) = name
                .strip_suffix(".json")
                .and_then(|s| s.parse::<u64>().ok())
            else {
                // A leftover temporary file from an interrupted write.
                if name.ends_with(".tmp") {
                    let _ = fs::remove_file(entry.path());
                }
                continue;
            };
            match crate::fsutil::read_json::<Queued>(&entry.path()) {
                Some(q) => {
                    ids.insert(q.event.event_id);
                    seqs.push(seq);
                }
                None => {
                    let _ = fs::remove_file(entry.path()); // unreadable: cannot be sent anyway
                }
            }
        }
        seqs.sort_unstable();
        let next_seq = seqs.last().map_or(1, |s| s + 1);
        Ok(Queue {
            dir,
            next_seq,
            ids,
            seqs,
            dropped: 0,
        })
    }

    pub fn len(&self) -> usize {
        self.seqs.len()
    }

    pub fn is_empty(&self) -> bool {
        self.seqs.is_empty()
    }

    /// Adds an event unless one with the same id is already waiting.
    pub fn push(&mut self, event: Event) -> io::Result<bool> {
        if self.ids.contains(&event.event_id) {
            return Ok(false);
        }
        while self.seqs.len() >= MAX_EVENTS {
            let oldest = self.seqs.remove(0);
            if let Some(q) = self.read(oldest) {
                self.ids.remove(&q.event.event_id);
            }
            let _ = fs::remove_file(self.dir.join(file_name(oldest)));
            self.dropped += 1;
            tracing::warn!("offline queue full; dropped the oldest event");
        }
        let seq = self.next_seq;
        self.next_seq += 1;
        let item = Queued {
            seq,
            event,
            attempts: 0,
        };
        crate::fsutil::write_json(&self.dir.join(file_name(seq)), &item)?;
        self.ids.insert(item.event.event_id);
        self.seqs.push(seq);
        Ok(true)
    }

    fn read(&self, seq: u64) -> Option<Queued> {
        crate::fsutil::read_json(&self.dir.join(file_name(seq)))
    }

    /// The oldest `n` events, in order.
    pub fn peek(&self, n: usize) -> Vec<Queued> {
        self.seqs
            .iter()
            .take(n)
            .filter_map(|&s| self.read(s))
            .collect()
    }

    /// Removes delivered (or permanently refused) events.
    pub fn remove(&mut self, seqs: &[u64]) {
        for &seq in seqs {
            if let Some(q) = self.read(seq) {
                self.ids.remove(&q.event.event_id);
            }
            let _ = fs::remove_file(self.dir.join(file_name(seq)));
        }
        self.seqs.retain(|s| !seqs.contains(s));
    }

    /// Records one more failed attempt; returns the new count.
    pub fn bump_attempts(&mut self, seq: u64) -> u32 {
        let Some(mut q) = self.read(seq) else {
            return 0;
        };
        q.attempts += 1;
        let _ = crate::fsutil::write_json(&self.dir.join(file_name(seq)), &q);
        q.attempts
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::EventKind;
    use serde_json::json;

    fn event(n: i32) -> Event {
        Event::new("d", EventKind::UsageSlots, "s", json!({ "n": n }))
    }

    #[test]
    fn fifo_survives_a_restart_and_dedups() {
        let dir = tempfile::tempdir().unwrap();
        let mut q = Queue::open(dir.path().to_path_buf()).unwrap();
        assert!(q.push(event(1)).unwrap());
        assert!(q.push(event(2)).unwrap());
        assert!(!q.push(event(1)).unwrap(), "same id is not queued twice");

        let q = Queue::open(dir.path().to_path_buf()).unwrap();
        let items = q.peek(10);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].event.payload["n"], 1);
        assert_eq!(items[1].event.payload["n"], 2);
    }

    #[test]
    fn removing_and_continuing_keeps_order() {
        let dir = tempfile::tempdir().unwrap();
        let mut q = Queue::open(dir.path().to_path_buf()).unwrap();
        for n in 1..=3 {
            q.push(event(n)).unwrap();
        }
        let first = q.peek(1)[0].seq;
        q.remove(&[first]);
        let mut q = Queue::open(dir.path().to_path_buf()).unwrap();
        q.push(event(4)).unwrap();
        let order: Vec<i64> = q
            .peek(10)
            .iter()
            .map(|i| i.event.payload["n"].as_i64().unwrap())
            .collect();
        assert_eq!(order, vec![2, 3, 4]);
        assert!(
            q.push(event(1)).unwrap(),
            "a delivered id may be queued again"
        );
    }
}
