//! Events sent to the server, and their ids.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EventKind {
    #[serde(rename = "usage.slots")]
    UsageSlots,
    #[serde(rename = "session.activity")]
    SessionActivity,
}

impl EventKind {
    pub fn as_str(self) -> &'static str {
        match self {
            EventKind::UsageSlots => "usage.slots",
            EventKind::SessionActivity => "session.activity",
        }
    }
}

/// One event, in the shape the server's events endpoint takes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub event_id: String,
    pub kind: EventKind,
    pub created_at: String,
    pub payload: serde_json::Value,
}

impl Event {
    /// The id is a hash of the device, kind, session and content, so the same
    /// report made twice (after a crash, say) has the same id and the server
    /// keeps only one.
    pub fn new(
        device_id: &str,
        kind: EventKind,
        session: &str,
        payload: serde_json::Value,
    ) -> Event {
        let mut hash = Sha256::new();
        for part in [device_id, kind.as_str(), session, &payload.to_string()] {
            hash.update(part.as_bytes());
            hash.update(b"|");
        }
        let digest = hex::encode(hash.finalize());
        Event {
            event_id: digest[..32].to_string(),
            kind,
            created_at: crate::usage::iso(crate::usage::now_ms()),
            payload,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn same_content_same_id_different_content_different_id() {
        let a = Event::new("d", EventKind::UsageSlots, "s", json!({"x": 1}));
        let b = Event::new("d", EventKind::UsageSlots, "s", json!({"x": 1}));
        let c = Event::new("d", EventKind::UsageSlots, "s", json!({"x": 2}));
        assert_eq!(a.event_id, b.event_id);
        assert_ne!(a.event_id, c.event_id);
        assert_eq!(a.event_id.len(), 32);
    }

    #[test]
    fn serialises_in_the_server_shape() {
        let e = Event::new("d", EventKind::SessionActivity, "s", json!({}));
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(v["kind"], "session.activity");
        assert!(v["eventId"].is_string() && v["createdAt"].is_string());
    }
}
