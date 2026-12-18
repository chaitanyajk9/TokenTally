//! Token totals and 15-minute slots.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Usage is grouped into 15-minute slots: fine enough for any time zone's
/// midnight, coarse enough to stay small.
pub const SLOT_MS: i64 = 15 * 60 * 1000;

/// The start of the slot containing `ms` (milliseconds since the epoch, UTC).
pub fn slot_start(ms: i64) -> i64 {
    ms.div_euclid(SLOT_MS) * SLOT_MS
}

/// Token counts by type. `None` means "never reported", which the server and
/// dashboard keep distinct from zero.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Totals {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cache_creation_input_tokens: Option<u64>,
    pub cache_read_input_tokens: Option<u64>,
    pub thinking_tokens: Option<u64>,
}

fn add(a: Option<u64>, b: Option<u64>) -> Option<u64> {
    match (a, b) {
        (None, None) => None,
        (a, b) => Some(a.unwrap_or(0).saturating_add(b.unwrap_or(0))),
    }
}

impl Totals {
    pub fn add(&mut self, other: &Totals) {
        self.input_tokens = add(self.input_tokens, other.input_tokens);
        self.output_tokens = add(self.output_tokens, other.output_tokens);
        self.cache_creation_input_tokens = add(
            self.cache_creation_input_tokens,
            other.cache_creation_input_tokens,
        );
        self.cache_read_input_tokens =
            add(self.cache_read_input_tokens, other.cache_read_input_tokens);
        self.thinking_tokens = add(self.thinking_tokens, other.thinking_tokens);
    }

    /// Input + output + cache writes + cache reads. Thinking tokens are part
    /// of output, so they are not added again.
    pub fn grand_total(&self) -> u64 {
        [
            self.input_tokens,
            self.output_tokens,
            self.cache_creation_input_tokens,
            self.cache_read_input_tokens,
        ]
        .iter()
        .map(|v| v.unwrap_or(0))
        .fold(0u64, u64::saturating_add)
    }
}

/// One slot's usage: what the server stores per session and slot.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Slot {
    pub totals: Totals,
    pub messages: u32,
    /// Model name -> replies.
    pub models: BTreeMap<String, u32>,
    /// Newest reply in the slot, ms since the epoch.
    pub last_at: i64,
}

impl Slot {
    pub fn absorb(&mut self, other: &Slot) {
        self.totals.add(&other.totals);
        self.messages = self.messages.saturating_add(other.messages);
        for (model, count) in &other.models {
            *self.models.entry(model.clone()).or_default() += count;
        }
        self.last_at = self.last_at.max(other.last_at);
    }
}

/// ISO 8601 with milliseconds, UTC: the format the server stores.
pub fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap_or_default()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slots_start_on_quarter_hours() {
        let t = chrono::DateTime::parse_from_rfc3339("2026-11-17T09:14:59.999Z")
            .unwrap()
            .timestamp_millis();
        assert_eq!(iso(slot_start(t)), "2026-11-17T09:00:00.000Z");
        assert_eq!(iso(slot_start(t + 1)), "2026-11-17T09:15:00.000Z");
    }

    #[test]
    fn none_plus_none_stays_none() {
        let mut a = Totals::default();
        a.add(&Totals::default());
        assert_eq!(a.thinking_tokens, None);
        a.add(&Totals {
            input_tokens: Some(3),
            ..Default::default()
        });
        assert_eq!(a.input_tokens, Some(3));
        assert_eq!(a.output_tokens, None);
    }
}
