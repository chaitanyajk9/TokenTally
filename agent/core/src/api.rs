//! The server's device API (`/api/v1/devices/*`).

use crate::events::Event;
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Debug)]
pub enum ApiError {
    /// The server could not be reached (or timed out).
    Network(String),
    /// The server answered with an error status.
    Http { status: u16, message: String },
    /// The answer was not what this agent understands.
    Decode(String),
}

impl ApiError {
    pub fn status(&self) -> Option<u16> {
        match self {
            ApiError::Http { status, .. } => Some(*status),
            _ => None,
        }
    }
    /// The credential was refused: register again.
    pub fn unauthorized(&self) -> bool {
        matches!(self.status(), Some(401 | 403))
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ApiError::Network(e) => write!(f, "cannot reach the server ({e})"),
            ApiError::Http { status, message } => write!(f, "server answered {status}: {message}"),
            ApiError::Decode(e) => write!(f, "unexpected answer from the server ({e})"),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterRequest {
    pub device_id: String,
    pub device_name: String,
    pub developer_name: String,
    pub hostname: String,
    pub platform: String,
    pub os_release: String,
    pub arch: String,
    pub agent_version: String,
    pub claude_code_version: Option<String>,
    pub enrollment_token: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterResponse {
    pub status: String,
    pub device_token: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatRequest {
    pub device_id: String,
    /// The names from this PC's setup, so a rename there (which needs the
    /// uninstall password) reaches the server; registering sends them once.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pc_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub developer_name: Option<String>,
    pub agent_version: String,
    pub claude_code_version: Option<String>,
    pub hook_status: Option<String>,
    pub hook_status_at: Option<String>,
    pub logged_in: Option<bool>,
    pub last_collected_at: Option<String>,
    pub queued_events: u64,
    pub dropped_events: u64,
    pub paused: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub message: String,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Command {
    pub id: i64,
    pub kind: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatResponse {
    pub ok: bool,
    #[serde(default)]
    pub action: String,
    pub policy: Option<Policy>,
    #[serde(default)]
    pub commands: Vec<Command>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyResponse {
    #[serde(flatten)]
    pub policy: Policy,
    #[serde(default)]
    pub commands: Vec<Command>,
}

#[derive(Debug, Deserialize)]
pub struct EventsResponse {
    #[serde(default)]
    pub accepted: u64,
    #[serde(default)]
    pub duplicates: Vec<String>,
    #[serde(default)]
    pub rejected: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EventsRequest<'a> {
    device_id: &'a str,
    sent_at: String,
    events: Vec<&'a Event>,
}

#[derive(Debug, Deserialize)]
struct ErrorBody {
    error: Option<String>,
    message: Option<String>,
}

pub struct Api {
    server: String,
    base: String,
    http: reqwest::blocking::Client,
}

impl Api {
    pub fn new(server_url: &str) -> Api {
        let http = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(20))
            .connect_timeout(Duration::from_secs(8))
            // The product's earlier name; servers and logs may know it.
            .user_agent(format!("TokenTally-Agent/{}", crate::AGENT_VERSION))
            .build()
            .expect("HTTP client");
        let server = server_url.trim_end_matches('/').to_string();
        Api {
            base: format!("{server}/api/v1"),
            server,
            http,
        }
    }

    fn send<T: for<'de> Deserialize<'de>>(
        &self,
        request: reqwest::blocking::RequestBuilder,
    ) -> Result<T, ApiError> {
        let response = request.send().map_err(|e| ApiError::Network(short(e)))?;
        let status = response.status();
        let text = response.text().map_err(|e| ApiError::Network(short(e)))?;
        if !status.is_success() {
            let message = serde_json::from_str::<ErrorBody>(&text)
                .ok()
                .and_then(|b| b.error.or(b.message))
                .unwrap_or_default();
            return Err(ApiError::Http {
                status: status.as_u16(),
                message,
            });
        }
        serde_json::from_str(&text).map_err(|e| ApiError::Decode(e.to_string()))
    }

    pub fn register(&self, body: &RegisterRequest) -> Result<RegisterResponse, ApiError> {
        self.send(
            self.http
                .post(format!("{}/devices/register", self.base))
                .json(body),
        )
    }

    pub fn heartbeat(
        &self,
        token: &str,
        body: &HeartbeatRequest,
    ) -> Result<HeartbeatResponse, ApiError> {
        self.send(
            self.http
                .post(format!("{}/devices/heartbeat", self.base))
                .bearer_auth(token)
                .json(body),
        )
    }

    pub fn policy(&self, token: &str, device_id: &str) -> Result<PolicyResponse, ApiError> {
        self.send(
            self.http
                // The id is a UUID (hex digits and dashes): safe in a URL as is.
                .get(format!("{}/devices/policy?deviceId={device_id}", self.base))
                .bearer_auth(token),
        )
    }

    pub fn events(
        &self,
        token: &str,
        device_id: &str,
        events: &[&Event],
    ) -> Result<EventsResponse, ApiError> {
        let body = EventsRequest {
            device_id,
            sent_at: crate::usage::iso(crate::usage::now_ms()),
            events: events.to_vec(),
        };
        self.send(
            self.http
                .post(format!("{}/devices/events", self.base))
                .bearer_auth(token)
                .json(&body),
        )
    }

    pub fn command_result(
        &self,
        token: &str,
        device_id: &str,
        id: i64,
        ok: bool,
        detail: &str,
    ) -> Result<serde_json::Value, ApiError> {
        self.send(
            self.http
                .post(format!("{}/devices/commands/{id}/result", self.base))
                .bearer_auth(token)
                .json(&serde_json::json!({ "deviceId": device_id, "ok": ok, "detail": detail })),
        )
    }

    /// A one-time link (valid 60 s) to the developer's own dashboard view.
    pub fn self_link(&self, token: &str, device_id: &str) -> Result<String, ApiError> {
        #[derive(Deserialize)]
        struct Link {
            path: String,
        }
        let link: Link = self.send(
            self.http
                .post(format!("{}/devices/self-link", self.base))
                .bearer_auth(token)
                .json(&serde_json::json!({ "deviceId": device_id })),
        )?;
        if !link.path.starts_with("/auth/self?") {
            return Err(ApiError::Decode("unexpected link".into()));
        }
        Ok(format!("{}{}", self.server, link.path))
    }
}

/// A short error description without the URL's query string.
fn short(err: reqwest::Error) -> String {
    let mut text = err.without_url().to_string();
    text.truncate(200);
    text
}
