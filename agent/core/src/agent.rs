//! The agent's main loop: collect, queue, deliver, report health.
//!
//! One thread, plain blocking calls, a few timers. A file watcher wakes the
//! loop when a transcript changes; a periodic poll catches anything the
//! watcher missed (some filesystems do not report changes).

use crate::api::{Api, ApiError, HeartbeatRequest, RegisterRequest};
use crate::collector::CollectorState;
use crate::queue::Queue;
use crate::secrets::TokenStore;
use crate::setup::Setup;
use crate::status::{Status, StatusFile};
use crate::usage::{iso, now_ms};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const POLL_EVERY_MS: i64 = 15_000;
const ACTIVITY_EVERY_MS: i64 = 30_000;
const SAVE_EVERY_MS: i64 = 30_000;
const HEARTBEAT_EVERY_MS: i64 = 60_000;
const STATUS_EVERY_MS: i64 = 5_000;
const REGISTER_EVERY_MS: i64 = 120_000;
const BATCH: usize = 100;
const MAX_SERVER_FAULTS: u32 = 12;
const BACKOFF_BASE_MS: i64 = 2_000;
const BACKOFF_MAX_MS: i64 = 300_000;

/// Hooks for the parts added in later milestones (policy, hook guard, log
/// out), so the loop stays the single place where timing lives.
pub trait Extensions: Send {
    /// Called every tick; may talk to the server with the device token.
    fn tick(&mut self, _ctx: &mut TickContext<'_>) {}
    /// Fields this extension adds to the heartbeat.
    fn heartbeat_fields(&self, _req: &mut HeartbeatRequest) {}
    /// Handles the policy and commands a heartbeat returned.
    fn on_heartbeat(&mut self, _ctx: &mut TickContext<'_>, _resp: &crate::api::HeartbeatResponse) {}
}

/// No extensions: collection and delivery only.
pub struct NoExtensions;
impl Extensions for NoExtensions {}

pub struct TickContext<'a> {
    pub now: i64,
    pub api: &'a Api,
    pub token: Option<String>,
    pub device_id: &'a str,
    pub status: &'a mut Status,
}

pub struct AgentConfig {
    pub claude_dir: PathBuf,
    pub data_dir: PathBuf,
    pub server_url: String,
    pub device_id: String,
    pub setup: Setup,
}

pub struct Agent {
    cfg: AgentConfig,
    api: Api,
    tokens: Arc<TokenStore>,
    collector: CollectorState,
    queue: Queue,
    status: Arc<Mutex<Status>>,
    sync_requested: Arc<AtomicBool>,
    ext: Box<dyn Extensions>,
    // timers (ms)
    next_poll: i64,
    next_activity: i64,
    next_save: i64,
    next_heartbeat: i64,
    next_status: i64,
    next_register: i64,
    next_flush: i64,
    flush_failures: u32,
    dirty: bool,
    rng: u64,
}

fn state_path(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join("collector.json")
}

impl Agent {
    pub fn new(cfg: AgentConfig, ext: Box<dyn Extensions>) -> std::io::Result<Agent> {
        std::fs::create_dir_all(&cfg.data_dir)?;
        let collector: CollectorState =
            crate::fsutil::read_json(&state_path(&cfg.data_dir)).unwrap_or_default();
        let queue = Queue::open(cfg.data_dir.join("queue"))?;
        let status = Status {
            server_url: cfg.server_url.clone(),
            device_id: cfg.device_id.clone(),
            pc_name: cfg.setup.pc_name.clone(),
            developer_name: cfg.setup.developer_name.clone(),
            ..Status::default()
        };
        Ok(Agent {
            api: Api::new(&cfg.server_url),
            tokens: Arc::new(TokenStore::new()),
            collector,
            queue,
            status: Arc::new(Mutex::new(status)),
            sync_requested: Arc::new(AtomicBool::new(false)),
            ext,
            next_poll: 0,
            next_activity: 0,
            next_save: 0,
            next_heartbeat: 0,
            next_status: 0,
            next_register: 0,
            next_flush: 0,
            flush_failures: 0,
            dirty: false,
            rng: (now_ms() as u64) | 1,
            cfg,
        })
    }

    /// Shared, live status for the tray.
    pub fn status(&self) -> Arc<Mutex<Status>> {
        Arc::clone(&self.status)
    }

    /// What the tray needs to open the developer's dashboard while the
    /// agent runs on its own thread.
    pub fn self_linker(&self) -> SelfLinker {
        SelfLinker {
            server_url: self.cfg.server_url.clone(),
            device_id: self.cfg.device_id.clone(),
            tokens: Arc::clone(&self.tokens),
        }
    }

    /// Set it to make the running loop collect and deliver now (tray "Sync now").
    pub fn sync_trigger(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.sync_requested)
    }

    fn jitter(&mut self, max: i64) -> i64 {
        // xorshift64: enough randomness to spread retries across an office.
        self.rng ^= self.rng << 13;
        self.rng ^= self.rng >> 7;
        self.rng ^= self.rng << 17;
        (self.rng % (max.max(1) as u64)) as i64
    }

    /// Runs until `stop` is set, then reports what is left and saves.
    pub fn run(&mut self, stop: &AtomicBool) {
        let (tx, rx) = mpsc::channel::<()>();
        let _watcher = watch(&self.cfg.claude_dir, tx);
        while !stop.load(Ordering::Relaxed) {
            if self.sync_requested.swap(false, Ordering::Relaxed) {
                self.next_flush = 0;
                self.flush_failures = 0;
                self.tick(true);
            } else {
                self.tick(false);
            }
            // Wake on a transcript change (then let writes settle) or in 1 s.
            if rx.recv_timeout(Duration::from_secs(1)).is_ok() {
                std::thread::sleep(Duration::from_millis(500));
                while rx.try_recv().is_ok() {}
                self.next_poll = 0;
            }
        }
        self.shutdown();
    }

    /// One pass: what is due runs. `once` forces everything (tests, `sync`).
    pub fn tick(&mut self, once: bool) {
        let now = now_ms();
        if once || now >= self.next_poll {
            self.collect(now);
            self.next_poll = now + POLL_EVERY_MS;
        }
        if once || now >= self.next_activity {
            let events = self
                .collector
                .take_activity_events(&self.cfg.device_id, now);
            self.enqueue(events);
            self.next_activity = now + ACTIVITY_EVERY_MS;
        }
        let events = self
            .collector
            .take_slot_events(&self.cfg.device_id, now, once);
        self.enqueue(events);
        if self.dirty && (once || now >= self.next_save) {
            self.save();
            self.next_save = now + SAVE_EVERY_MS;
        }

        if self.tokens.get().is_none() && (once || now >= self.next_register) {
            self.register(now);
        }
        // Before the heartbeat, so it carries what they found (hook state).
        {
            // Extensions may wait on the network or a log out: they work on a
            // copy so the tray can keep reading the status meanwhile. Only
            // this thread writes the status.
            let token = self.tokens.get();
            let mut status = self.status.lock().unwrap().clone();
            let mut ctx = TickContext {
                now,
                api: &self.api,
                token,
                device_id: &self.cfg.device_id,
                status: &mut status,
            };
            self.ext.tick(&mut ctx);
            *self.status.lock().unwrap() = status;
        }
        if once || now >= self.next_flush {
            self.flush(now, once);
        }
        if once || now >= self.next_heartbeat {
            self.heartbeat(now);
            self.next_heartbeat = now + HEARTBEAT_EVERY_MS;
        }
        if once || now >= self.next_status {
            self.publish_status(now);
            self.next_status = now + STATUS_EVERY_MS;
        }
    }

    fn collect(&mut self, now: i64) {
        let summary = self.collector.poll(&self.cfg.claude_dir, now);
        if summary.files_read > 0 {
            self.dirty = true;
        }
        if summary.bad_lines > 0 {
            tracing::debug!(
                lines = summary.bad_lines,
                "skipped unreadable transcript lines"
            );
        }
        for err in summary.errors.iter().take(3) {
            tracing::warn!("could not read a transcript: {err}");
        }
        let mut status = self.status.lock().unwrap();
        status.last_collected_at = Some(iso(now));
        if summary.new_replies > 0 {
            status.last_reply_seen_at = Some(iso(now));
        }
    }

    fn enqueue(&mut self, events: Vec<crate::events::Event>) {
        if events.is_empty() {
            return;
        }
        // Queue first, then save the state that says they were emitted, so a
        // crash in between re-emits (same ids) rather than losing anything.
        for event in events {
            if let Err(err) = self.queue.push(event) {
                tracing::error!("could not queue an event: {err}");
            }
        }
        self.dirty = true;
        self.save();
    }

    fn save(&mut self) {
        match crate::fsutil::write_json(&state_path(&self.cfg.data_dir), &self.collector) {
            Ok(()) => self.dirty = false,
            Err(err) => tracing::error!("could not save collector state: {err}"),
        }
    }

    fn register(&mut self, now: i64) {
        self.next_register = now + REGISTER_EVERY_MS;
        let enrollment = crate::config::ENROLLMENT_TOKEN;
        let body = RegisterRequest {
            device_id: self.cfg.device_id.clone(),
            device_name: self.cfg.setup.pc_name.clone(),
            developer_name: self.cfg.setup.developer_name.clone(),
            hostname: crate::identity::hostname(),
            platform: crate::identity::platform().into(),
            os_release: crate::identity::os_release(),
            arch: crate::identity::arch().into(),
            agent_version: crate::AGENT_VERSION.into(),
            claude_code_version: self.collector.claude_code_version(),
            enrollment_token: (!enrollment.is_empty()).then(|| enrollment.to_string()),
        };
        let result = self.api.register(&body);
        let mut status = self.status.lock().unwrap();
        match result {
            Ok(resp) if resp.status == "approved" => match resp.device_token {
                Some(token) => {
                    self.tokens.set(&token);
                    status.registration = "approved".into();
                    status.message = None;
                    status.last_contact_at = Some(iso(now));
                    status.reachable = true;
                    self.next_flush = 0;
                    self.next_heartbeat = 0;
                    tracing::info!("registered with the server");
                }
                None => {
                    status.message =
                        Some("The server approved this PC but sent no credential.".into())
                }
            },
            Ok(resp) => {
                status.registration = resp.status.clone();
                status.message = resp.message;
                status.last_contact_at = Some(iso(now));
                status.reachable = true;
            }
            Err(err) => {
                status.reachable = !matches!(err, ApiError::Network(_));
                status.message = Some(err.to_string());
            }
        }
    }

    fn flush(&mut self, now: i64, once: bool) {
        let Some(token) = self.tokens.get() else {
            return;
        };
        loop {
            let batch = self.queue.peek(BATCH);
            if batch.is_empty() {
                self.flush_failures = 0;
                return;
            }
            let events: Vec<&crate::events::Event> = batch.iter().map(|q| &q.event).collect();
            let seqs: Vec<u64> = batch.iter().map(|q| q.seq).collect();
            match self.api.events(&token, &self.cfg.device_id, &events) {
                Ok(resp) => {
                    if !resp.rejected.is_empty() {
                        tracing::warn!(
                            count = resp.rejected.len(),
                            "the server refused some events"
                        );
                    }
                    self.queue.remove(&seqs);
                    self.flush_failures = 0;
                    let mut status = self.status.lock().unwrap();
                    status.reachable = true;
                    status.last_contact_at = Some(iso(now));
                    status.last_delivered_at = Some(iso(now));
                    // Keep going while there is more; a big backlog drains fast.
                }
                Err(err) => {
                    let retry_all = err.unauthorized() || matches!(err, ApiError::Network(_));
                    if err.unauthorized() {
                        // Kept queued: re-registering will let them through.
                        self.tokens.clear();
                        self.next_register = 0;
                    } else if let Some(status) = err.status().filter(|s| (400..500).contains(s)) {
                        tracing::warn!(
                            status,
                            "the server will never take these events; dropping them"
                        );
                        self.queue.remove(&seqs);
                        continue;
                    } else if !retry_all {
                        // A server fault: give up on an event after many tries.
                        let mut give_up = Vec::new();
                        for &seq in &seqs {
                            if self.queue.bump_attempts(seq) >= MAX_SERVER_FAULTS {
                                give_up.push(seq);
                            }
                        }
                        self.queue.remove(&give_up);
                    }
                    let mut status = self.status.lock().unwrap();
                    status.reachable = !matches!(err, ApiError::Network(_));
                    status.message = Some(err.to_string());
                    drop(status);
                    self.flush_failures += 1;
                    let ceiling =
                        (BACKOFF_BASE_MS << self.flush_failures.min(10)).min(BACKOFF_MAX_MS);
                    self.next_flush = now + self.jitter(ceiling).max(1_000);
                    return;
                }
            }
            if once && self.queue.is_empty() {
                return;
            }
        }
    }

    fn heartbeat(&mut self, now: i64) {
        let Some(token) = self.tokens.get() else {
            return;
        };
        // Names changed with `setup` while the agent runs are picked up here.
        if let Some(setup) = Setup::load(&self.cfg.data_dir) {
            if setup != self.cfg.setup {
                tracing::info!(
                    pc = %setup.pc_name,
                    developer = %setup.developer_name,
                    "names changed in setup"
                );
                let mut status = self.status.lock().unwrap();
                status.pc_name = setup.pc_name.clone();
                status.developer_name = setup.developer_name.clone();
                drop(status);
                self.cfg.setup = setup;
            }
        }
        let credentials = self.cfg.claude_dir.join(".credentials.json");
        let mut req = HeartbeatRequest {
            device_id: self.cfg.device_id.clone(),
            pc_name: Some(self.cfg.setup.pc_name.clone()),
            developer_name: Some(self.cfg.setup.developer_name.clone()),
            agent_version: crate::AGENT_VERSION.into(),
            claude_code_version: self.collector.claude_code_version(),
            logged_in: Some(crate::logout::logged_in(&self.cfg.claude_dir, &credentials)),
            last_collected_at: self.status.lock().unwrap().last_collected_at.clone(),
            queued_events: self.queue.len() as u64,
            dropped_events: self.queue.dropped,
            ..HeartbeatRequest::default()
        };
        self.ext.heartbeat_fields(&mut req);
        match self.api.heartbeat(&token, &req) {
            Ok(resp) => {
                {
                    let mut status = self.status.lock().unwrap();
                    status.reachable = true;
                    status.last_contact_at = Some(iso(now));
                    status.registration = "approved".into();
                }
                if resp.action == "reregister" {
                    self.tokens.clear();
                    self.next_register = 0;
                }
                let token = self.tokens.get();
                let mut status = self.status.lock().unwrap().clone();
                let mut ctx = TickContext {
                    now,
                    api: &self.api,
                    token,
                    device_id: &self.cfg.device_id,
                    status: &mut status,
                };
                self.ext.on_heartbeat(&mut ctx, &resp);
                *self.status.lock().unwrap() = status;
            }
            Err(err) => {
                if err.unauthorized() {
                    self.tokens.clear();
                    self.next_register = 0;
                }
                let mut status = self.status.lock().unwrap();
                status.reachable = !matches!(err, ApiError::Network(_));
                status.message = Some(err.to_string());
            }
        }
    }

    fn publish_status(&mut self, now: i64) {
        let midnight = chrono::Local::now()
            .date_naive()
            .and_hms_opt(0, 0, 0)
            .and_then(|t| t.and_local_timezone(chrono::Local).earliest())
            .map(|t| t.timestamp_millis())
            .unwrap_or(now - 86_400_000);
        let (tokens, replies) = self.collector.usage_since(midnight);
        let mut status = self.status.lock().unwrap();
        status.today_tokens = tokens;
        status.today_replies = replies;
        status.queued_events = self.queue.len() as u64;
        status.updated_at = Some(iso(now));
        status.agent_version = crate::AGENT_VERSION.into();
        let _ = StatusFile::write(&self.cfg.data_dir, &status);
    }

    /// Reports everything still pending (no debounce), saves, tries to deliver.
    pub fn shutdown(&mut self) {
        let now = now_ms();
        let events = self
            .collector
            .take_slot_events(&self.cfg.device_id, now, true);
        self.enqueue(events);
        self.save();
        self.flush(now, true);
        self.publish_status(now);
    }

    /// Collects and delivers once, then returns (for `sync` and tests).
    pub fn sync_once(&mut self) {
        self.tick(true);
        self.save();
    }

    pub fn queue_len(&self) -> usize {
        self.queue.len()
    }

    pub fn device_token(&self) -> Option<String> {
        self.tokens.get()
    }

    pub fn api(&self) -> &Api {
        &self.api
    }

    pub fn device_id(&self) -> &str {
        &self.cfg.device_id
    }
}

/// Asks the server for a one-time link to the developer's own dashboard.
#[derive(Clone)]
pub struct SelfLinker {
    server_url: String,
    device_id: String,
    tokens: Arc<TokenStore>,
}

impl SelfLinker {
    pub fn link(&self) -> Result<String, String> {
        let token = self.tokens.get().ok_or_else(|| {
            "This PC is not registered with the server yet. Try again in a minute.".to_string()
        })?;
        Api::new(&self.server_url)
            .self_link(&token, &self.device_id)
            .map_err(|err| match err {
                e if e.unauthorized() => "The server has not approved this PC yet.".to_string(),
                ApiError::Network(_) => "Can't reach the ClaudeWatch server.".to_string(),
                e => format!("The server could not make a link: {e}"),
            })
    }
}

/// Watches `<config>/projects` (or `<config>` until it exists).
fn watch(claude_dir: &std::path::Path, tx: mpsc::Sender<()>) -> Option<notify::RecommendedWatcher> {
    use notify::{RecursiveMode, Watcher};
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if res.is_ok() {
            let _ = tx.send(());
        }
    })
    .ok()?;
    let projects = claude_dir.join("projects");
    let target = if projects.is_dir() {
        projects
    } else {
        claude_dir.to_path_buf()
    };
    if target.is_dir() {
        watcher.watch(&target, RecursiveMode::Recursive).ok()?;
    }
    Some(watcher)
}
