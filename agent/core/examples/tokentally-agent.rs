//! The agent's command-line modes without the tray, for machines that cannot
//! build the Tauri app (and for scripts/e2e.mjs during development):
//! `cargo run -p tokentally-core --example tokentally-agent -- sync`.

use std::process::ExitCode;
use tokentally_core::cli;
use tokentally_core::control::Controls;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("hook") => cli::hook(&args[1..]),
        Some("--headless") => cli::headless(Box::new(Controls::for_this_program())),
        Some("setup") => cli::setup(&args[1..]),
        Some("status") => cli::status(),
        Some("sync") => cli::sync(Box::new(Controls::for_this_program())),
        Some("repair-hook") => cli::repair_hook(),
        Some("remove-hook") => cli::remove_hook(),
        Some("lock") => cli::lock(&args[1..]),
        Some("unlock") => cli::unlock(),
        _ => {
            eprintln!(
                "usage: tokentally-agent --headless | setup [--pc-name N] [--developer N] | status | sync | hook EVENT | repair-hook | remove-hook"
            );
            ExitCode::from(64)
        }
    }
}
