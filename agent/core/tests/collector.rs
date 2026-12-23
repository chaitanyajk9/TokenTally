//! Golden tests for transcript collection.
//!
//! The lines below copy the shape of real Claude Code transcripts (2.1.3xx),
//! including the content fields the collector must never read: prompt text,
//! replies, tool inputs and outputs, generated titles.

use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use tokentally_core::collector::CollectorState;
use tokentally_core::events::Event;
use tokentally_core::queue::Queue;
use tokentally_core::usage::now_ms;

const SID: &str = "8ba59722-a649-4a45-a7be-d4998db4a10d";
const DEVICE: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SECRETS: [&str; 6] = [
    "sk-ant-SECRET-PROMPT-TOKEN",
    "PASSWORD=hunter2-in-reply",
    "TOOL-INPUT-rm-rf-secret",
    "TOOL-OUTPUT-private-key",
    "AI-TITLE-confidential-merger",
    "/home/ada/clients/secret-client-path",
];

fn ts(day: u32, h: u32, m: u32, s: u32) -> String {
    format!("2026-11-{day:02}T{h:02}:{m:02}:{s:02}.000Z")
}

/// One assistant line, as Claude Code streams it (same usage on every line of
/// one message id).
fn assistant(msg: &str, at: &str, model: &str, usage: [u64; 4], text: &str) -> String {
    json!({
        "parentUuid": "p", "isSidechain": false, "userType": "external",
        "cwd": "/home/ada/clients/secret-client-path/billing",
        "sessionId": SID, "version": "2.1.346", "gitBranch": "main",
        "message": {
            "id": msg, "type": "message", "role": "assistant", "model": model,
            "content": [{ "type": "text", "text": text },
                        { "type": "tool_use", "name": "Bash", "input": { "command": SECRETS[2] } }],
            "usage": {
                "input_tokens": usage[0], "output_tokens": usage[1],
                "cache_creation_input_tokens": usage[2], "cache_read_input_tokens": usage[3],
                "service_tier": "standard"
            }
        },
        "requestId": format!("req_{msg}"), "type": "assistant", "uuid": "u", "timestamp": at
    })
    .to_string()
}

fn noise() -> Vec<String> {
    vec![
        json!({"type":"user","message":{"role":"user","content":SECRETS[0]},"timestamp":ts(17,9,0,0)}).to_string(),
        json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":SECRETS[3]}]}}).to_string(),
        json!({"type":"ai-title","title":SECRETS[4]}).to_string(),
        json!({"type":"last-prompt","prompt":SECRETS[0]}).to_string(),
    ]
}

struct Fixture {
    _dir: tempfile::TempDir,
    claude: PathBuf,
    main: PathBuf,
}

impl Fixture {
    fn new() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let claude = dir.path().join(".claude");
        let project = claude.join("projects").join("-home-ada-billing");
        fs::create_dir_all(&project).unwrap();
        let main = project.join(format!("{SID}.jsonl"));
        Fixture {
            _dir: dir,
            claude,
            main,
        }
    }

    fn append(&self, path: &Path, lines: &[String]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        for line in lines {
            writeln!(file, "{line}").unwrap();
        }
    }

    fn append_raw(&self, path: &Path, bytes: &[u8]) {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        file.write_all(bytes).unwrap();
    }

    fn subagent(&self) -> PathBuf {
        self.main
            .with_extension("")
            .join("subagents")
            .join("agent-a535ee654e0c07807.jsonl")
    }
}

/// Polls and returns all emitted slot events as JSON.
fn poll(state: &mut CollectorState, claude: &Path) -> Vec<Value> {
    state.poll(claude, now_ms());
    state
        .take_slot_events(DEVICE, now_ms(), true)
        .into_iter()
        .map(|e| serde_json::to_value(&e).unwrap())
        .collect()
}

fn slots(events: &[Value]) -> Vec<(String, u64, u64)> {
    let mut out = Vec::new();
    for e in events {
        for s in e["payload"]["slots"].as_array().unwrap() {
            out.push((
                s["start"].as_str().unwrap().to_string(),
                s["totals"]["outputTokens"].as_u64().unwrap_or(0),
                s["messages"].as_u64().unwrap(),
            ));
        }
    }
    out
}

#[test]
fn streaming_duplicates_count_once() {
    let f = Fixture::new();
    // One reply streamed as three lines, plus a second reply.
    let a = assistant(
        "msg_1",
        &ts(17, 9, 1, 0),
        "claude-opus-5-5",
        [10, 100, 50, 1000],
        "part",
    );
    f.append(&f.main, &[a.clone(), a.clone(), a]);
    f.append(
        &f.main,
        &[assistant(
            "msg_2",
            &ts(17, 9, 2, 0),
            "claude-opus-5-5",
            [1, 20, 0, 1100],
            "x",
        )],
    );
    let mut state = CollectorState::default();
    let events = poll(&mut state, &f.claude);
    assert_eq!(slots(&events), vec![(ts(17, 9, 0, 0), 120, 2)]);
    let slot = &events[0]["payload"]["slots"][0];
    assert_eq!(slot["totals"]["inputTokens"], 11);
    assert_eq!(slot["totals"]["cacheReadInputTokens"], 2100);
    assert_eq!(slot["models"], json!({ "claude-opus-5-5": 2 }));
    // The project is reported by name only (this folder is not in a git
    // repository, so its own name); the git branch never is.
    assert_eq!(events[0]["payload"]["project"], "billing");
    assert!(events[0]["payload"].get("gitBranch").is_none());

    // The same message appearing again later (another streamed line) is not new.
    f.append(
        &f.main,
        &[assistant(
            "msg_2",
            &ts(17, 9, 2, 0),
            "claude-opus-5-5",
            [1, 20, 0, 1100],
            "x",
        )],
    );
    assert!(poll(&mut state, &f.claude).is_empty());
}

#[test]
fn slot_boundaries_at_00_and_15() {
    let f = Fixture::new();
    f.append(
        &f.main,
        &[
            assistant("m1", &ts(17, 9, 0, 0), "claude-opus-5-5", [0, 1, 0, 0], ""),
            assistant(
                "m2",
                "2026-11-17T09:14:59.999Z",
                "claude-opus-5-5",
                [0, 2, 0, 0],
                "",
            ),
            assistant("m3", &ts(17, 9, 15, 0), "claude-opus-5-5", [0, 4, 0, 0], ""),
            assistant(
                "m4",
                "2026-11-17T10:15:00.000+01:00",
                "claude-opus-5-5",
                [0, 8, 0, 0],
                "",
            ),
        ],
    );
    let events = poll(&mut CollectorState::default(), &f.claude);
    assert_eq!(
        slots(&events),
        vec![(ts(17, 9, 0, 0), 3, 2), (ts(17, 9, 15, 0), 12, 2)],
        "a +01:00 timestamp is filed by its UTC instant"
    );
}

#[test]
fn synthetic_models_are_not_replies() {
    let f = Fixture::new();
    f.append(
        &f.main,
        &[
            assistant("m1", &ts(17, 9, 0, 0), "claude-opus-5-5", [1, 1, 0, 0], ""),
            assistant("m2", &ts(17, 9, 1, 0), "<synthetic>", [0, 0, 0, 0], ""),
        ],
    );
    let events = poll(&mut CollectorState::default(), &f.claude);
    assert_eq!(slots(&events), vec![(ts(17, 9, 0, 0), 1, 1)]);
    assert_eq!(
        events[0]["payload"]["slots"][0]["models"],
        json!({ "claude-opus-5-5": 1 })
    );
}

#[test]
fn a_truncated_last_line_waits_until_it_is_complete() {
    let f = Fixture::new();
    f.append(
        &f.main,
        &[assistant(
            "m1",
            &ts(17, 9, 0, 0),
            "claude-opus-5-5",
            [0, 1, 0, 0],
            "",
        )],
    );
    let line = assistant("m2", &ts(17, 9, 1, 0), "claude-opus-5-5", [0, 2, 0, 0], "");
    let (head, tail) = line.split_at(line.len() / 2);
    f.append_raw(&f.main, head.as_bytes());

    let mut state = CollectorState::default();
    assert_eq!(
        slots(&poll(&mut state, &f.claude)),
        vec![(ts(17, 9, 0, 0), 1, 1)]
    );

    f.append_raw(&f.main, format!("{tail}\n").as_bytes());
    assert_eq!(
        slots(&poll(&mut state, &f.claude)),
        vec![(ts(17, 9, 0, 0), 3, 2)],
        "absolute slot value, now including the completed reply"
    );
}

#[test]
fn a_reopened_old_chat_reports_only_the_new_slot_and_keeps_history_on_its_day() {
    let f = Fixture::new();
    f.append(
        &f.main,
        &[assistant(
            "m1",
            &ts(10, 9, 0, 0),
            "claude-opus-5-5",
            [0, 5, 0, 0],
            "",
        )],
    );
    let mut state = CollectorState::default();
    // The old file must look recent to be read at all (56-day window).
    assert_eq!(
        slots(&poll(&mut state, &f.claude)),
        vec![(ts(10, 9, 0, 0), 5, 1)]
    );

    // A week later the chat is resumed.
    f.append(
        &f.main,
        &[assistant(
            "m2",
            &ts(17, 14, 0, 0),
            "claude-opus-5-5",
            [0, 7, 0, 0],
            "",
        )],
    );
    assert_eq!(
        slots(&poll(&mut state, &f.claude)),
        vec![(ts(17, 14, 0, 0), 7, 1)]
    );
}

#[test]
fn a_file_that_shrinks_is_reread_and_vanished_slots_are_zeroed() {
    let f = Fixture::new();
    f.append(
        &f.main,
        &[
            assistant("m1", &ts(17, 9, 0, 0), "claude-opus-5-5", [0, 5, 0, 0], ""),
            assistant("m2", &ts(17, 10, 0, 0), "claude-opus-5-5", [0, 6, 0, 0], ""),
        ],
    );
    let mut state = CollectorState::default();
    poll(&mut state, &f.claude);

    // Rewritten with only a different, shorter history.
    fs::write(
        &f.main,
        format!(
            "{}\n",
            assistant("m9", &ts(17, 9, 5, 0), "claude-opus-5-5", [0, 1, 0, 0], "")
        ),
    )
    .unwrap();
    assert_eq!(
        slots(&poll(&mut state, &f.claude)),
        vec![(ts(17, 9, 0, 0), 1, 1), (ts(17, 10, 0, 0), 0, 0)]
    );
}

#[test]
fn a_replaced_file_of_the_same_size_is_noticed() {
    let f = Fixture::new();
    let one = assistant(
        "aaaa",
        &ts(17, 9, 0, 0),
        "claude-opus-5-5",
        [0, 5, 0, 0],
        "",
    );
    f.append(&f.main, &[one]);
    let mut state = CollectorState::default();
    poll(&mut state, &f.claude);
    let two = assistant(
        "bbbb",
        &ts(17, 9, 0, 0),
        "claude-opus-5-5",
        [0, 6, 0, 0],
        "",
    );
    fs::write(&f.main, format!("{two}\n")).unwrap();
    // Make the size equal but content different, then append so mtime/size change.
    f.append(
        &f.main,
        &[assistant(
            "cccc",
            &ts(17, 9, 1, 0),
            "claude-opus-5-5",
            [0, 1, 0, 0],
            "",
        )],
    );
    assert_eq!(
        slots(&poll(&mut state, &f.claude)),
        vec![(ts(17, 9, 0, 0), 7, 2)]
    );
}

#[test]
fn subagent_usage_is_added_to_its_parent_session() {
    let f = Fixture::new();
    f.append(
        &f.main,
        &[assistant(
            "m1",
            &ts(17, 9, 0, 0),
            "claude-opus-5-5",
            [0, 10, 0, 0],
            "",
        )],
    );
    f.append(
        &f.subagent(),
        &[assistant(
            "s1",
            &ts(17, 9, 3, 0),
            "claude-haiku-5-5",
            [0, 4, 0, 0],
            "",
        )],
    );
    let events = poll(&mut CollectorState::default(), &f.claude);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["payload"]["sessionId"], SID);
    assert_eq!(slots(&events), vec![(ts(17, 9, 0, 0), 14, 2)]);
    assert_eq!(
        events[0]["payload"]["slots"][0]["models"],
        json!({ "claude-opus-5-5": 1, "claude-haiku-5-5": 1 })
    );
}

#[test]
fn a_bom_and_corrupt_lines_do_not_stop_collection() {
    let f = Fixture::new();
    f.append_raw(&f.main, b"\xEF\xBB\xBF");
    f.append(
        &f.main,
        &[
            assistant("m1", &ts(17, 9, 0, 0), "claude-opus-5-5", [0, 1, 0, 0], ""),
            "{not json, \"assistant\"".to_string(),
            assistant("m2", &ts(17, 9, 1, 0), "claude-opus-5-5", [0, 2, 0, 0], ""),
        ],
    );
    assert_eq!(
        slots(&poll(&mut CollectorState::default(), &f.claude)),
        vec![(ts(17, 9, 0, 0), 3, 2)]
    );
}

#[test]
/// However old a transcript is, it is read: Claude Code deletes them after a
/// while, so whatever is still on the PC counts (as it did in ClaudeWatch).
fn old_transcripts_are_read_too() {
    let f = Fixture::new();
    f.append(
        &f.main,
        &[assistant(
            "m1",
            &ts(17, 9, 0, 0),
            "claude-opus-5-5",
            [0, 1, 0, 0],
            "",
        )],
    );
    let mut state = CollectorState::default();
    let far_future = now_ms() + 400 * 86_400_000;
    state.poll(&f.claude, far_future);
    assert_eq!(state.take_slot_events(DEVICE, far_future, true).len(), 1);
}

#[test]
fn activity_reports_working_then_idle_then_ended() {
    let f = Fixture::new();
    let now = now_ms();
    let at = tokentally_core::usage::iso(now - 60_000);
    f.append(
        &f.main,
        &[assistant("m1", &at, "claude-opus-5-5", [0, 1, 0, 0], "")],
    );
    let mut state = CollectorState::default();
    state.poll(&f.claude, now);
    let states = |events: Vec<Event>| -> Vec<String> {
        events
            .iter()
            .map(|e| e.payload["state"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(
        states(state.take_activity_events(DEVICE, now)),
        vec!["working"]
    );
    assert!(
        state.take_activity_events(DEVICE, now).is_empty(),
        "no repeat"
    );
    assert_eq!(
        states(state.take_activity_events(DEVICE, now + 11 * 60_000)),
        vec!["idle"]
    );
    assert_eq!(
        states(state.take_activity_events(DEVICE, now + 61 * 60_000)),
        vec!["ended"]
    );
}

/// Rule 1: usage metadata only, never content. Secret-looking text in
/// prompts, replies, tool inputs and outputs, titles and the folder path must
/// not reach the queue on disk or the body sent to the server, and neither
/// may the folder's path or the git branch (only the project's name may).
#[test]
fn no_content_leaks_into_what_is_stored_or_sent() {
    let f = Fixture::new();
    let mut lines = noise();
    lines.push(assistant(
        "m1",
        &ts(17, 9, 0, 0),
        "claude-opus-5-5",
        [1, 2, 3, 4],
        SECRETS[1],
    ));
    lines.push(assistant(
        "m1",
        &ts(17, 9, 0, 0),
        "claude-opus-5-5",
        [1, 2, 3, 4],
        SECRETS[1],
    ));
    f.append(&f.main, &lines);
    f.append(&f.subagent(), &noise());

    let mut state = CollectorState::default();
    state.poll(&f.claude, now_ms());
    let events = state.take_slot_events(DEVICE, now_ms(), true);
    assert_eq!(events.len(), 1);

    let queue_dir = f._dir.path().join("queue");
    let mut queue = Queue::open(queue_dir.clone()).unwrap();
    for e in &events {
        queue.push(e.clone()).unwrap();
    }
    let mut stored = String::new();
    for entry in fs::read_dir(&queue_dir).unwrap() {
        stored.push_str(&fs::read_to_string(entry.unwrap().path()).unwrap());
    }
    // What the HTTP request body would contain.
    let body = json!({ "deviceId": DEVICE, "events": events }).to_string();
    let state_file = serde_json::to_string(&state).unwrap();

    for secret in SECRETS {
        assert!(!stored.contains(secret), "queue file leaks {secret}");
        assert!(!body.contains(secret), "request body leaks {secret}");
        assert!(
            !state_file.contains(secret),
            "collector state leaks {secret}"
        );
    }
    // What leaves the PC, and what waits to leave it, has the project's name
    // but not the folder's path or the branch. (The state file stays on the
    // PC and names transcript files by path.)
    for (what, text) in [("request body", &body), ("queue file", &stored)] {
        assert!(!text.contains("/home/ada"), "{what} has the folder path");
        assert!(
            !text.contains("secret-client-path"),
            "{what} has the folder path"
        );
        assert!(
            text.contains("\"billing\""),
            "{what} lacks the project name"
        );
        assert!(!text.contains("\"main\""), "{what} has the git branch");
    }
    assert!(
        !state_file.contains("secret-client-path"),
        "collector state has the working folder"
    );
    assert!(
        !state_file.contains("\"main\""),
        "collector state has the git branch"
    );
}

/// A PC that read its chats before project names were kept sends each chat's
/// project once, on its own: no slots, so the server's figures are untouched.
#[test]
fn chats_read_before_projects_were_kept_get_their_name_alone() {
    let f = Fixture::new();
    f.append(
        &f.main,
        &[assistant(
            "m1",
            &ts(17, 9, 0, 0),
            "claude-opus-5-5",
            [1, 2, 3, 4],
            "hi",
        )],
    );
    let mut state = CollectorState::default();
    assert_eq!(poll(&mut state, &f.claude).len(), 1);

    // The state file as an older agent left it: no project names, no pass.
    let mut old = serde_json::to_value(&state).unwrap();
    for file in old["files"].as_object_mut().unwrap().values_mut() {
        file["cursor"].as_object_mut().unwrap().remove("project");
    }
    let old = old.as_object_mut().unwrap();
    old.remove("project_pass_version");
    old.remove("name_only");
    let mut state: CollectorState = serde_json::from_value(Value::Object(old.clone())).unwrap();

    let events = poll(&mut state, &f.claude);
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0]["kind"], "usage.slots");
    assert_eq!(events[0]["payload"]["project"], "billing");
    assert_eq!(events[0]["payload"]["slots"], json!([]));
    assert!(poll(&mut state, &f.claude).is_empty(), "sent once");
}
