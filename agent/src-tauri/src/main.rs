// No console window on Windows in release builds. The hook subcommand still
// gets its stdio: Claude Code starts hooks with pipes, which a GUI-subsystem
// process inherits.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Command-line modes are dispatched before anything else, so the Claude Code
    // hook never loads a webview or meets the single-instance lock.
    match args.first().map(String::as_str) {
        Some("--version") | Some("-V") => {
            println!("tokentally-agent {}", tokentally_core::AGENT_VERSION);
            ExitCode::SUCCESS
        }
        _ => {
            tauri::Builder::default()
                .run(tauri::generate_context!())
                .expect("TokenTally could not start its window");
            ExitCode::SUCCESS
        }
    }
}
