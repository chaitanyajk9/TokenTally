//! The agent's command-line modes without the tray, for machines that cannot
//! build the Tauri app (and for scripts/e2e.mjs during development):
//! `cargo run -p tokentally-core --example cli -- sync`.

use std::process::ExitCode;
use tokentally_core::agent::NoExtensions;
use tokentally_core::cli;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--headless") => cli::headless(Box::new(NoExtensions)),
        Some("setup") => cli::setup(&args[1..]),
        Some("status") => cli::status(),
        Some("sync") => cli::sync(Box::new(NoExtensions)),
        _ => {
            eprintln!(
                "usage: cli --headless | setup [--pc-name N] [--developer N] | status | sync"
            );
            ExitCode::from(64)
        }
    }
}
