//! Dry run: reads this PC's transcripts the way the agent does and prints the
//! totals it would report. Sends nothing, writes nothing.
//!
//!     cargo run -p tokentally-core --example scan

use tokentally_core::collector::CollectorState;
use tokentally_core::usage::now_ms;

fn main() {
    let dir = tokentally_core::paths::claude_config_dir();
    let mut state = CollectorState::default();
    let summary = state.poll(&dir, now_ms());
    let events = state.take_slot_events("00000000-0000-8000-8000-000000000000", now_ms(), true);
    let (mut tokens, mut replies, mut slots) = (0u64, 0u64, 0usize);
    for e in &events {
        for s in e.payload["slots"].as_array().unwrap() {
            slots += 1;
            replies += s["messages"].as_u64().unwrap_or(0);
            for k in [
                "inputTokens",
                "outputTokens",
                "cacheCreationInputTokens",
                "cacheReadInputTokens",
            ] {
                tokens += s["totals"][k].as_u64().unwrap_or(0);
            }
        }
    }
    println!("config dir  {}", dir.display());
    println!(
        "files read  {}  (unreadable lines skipped: {})",
        summary.files_read, summary.bad_lines
    );
    println!("sessions    {}", state.sessions.len());
    println!("slots       {slots}  in {} events", events.len());
    println!("replies     {replies}");
    println!("tokens      {tokens}");
}
