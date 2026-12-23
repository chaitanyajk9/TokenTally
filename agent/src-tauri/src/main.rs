// No console window on Windows in release builds. Command-line modes attach
// to the parent console (see console.rs). The hook subcommand gets its stdio
// from Claude Code's pipes, which a GUI-subsystem process inherits.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod console;
mod password_window;
mod uninstall;
mod updates;

use std::process::ExitCode;
use tokentally_core::cli;
use tokentally_core::control::Controls;

const USAGE: &str = "\
ClaudeWatch agent: records Claude Code usage metadata for your team.

Usage:
  tokentally-agent                 run in the background (asks for the names the first time)
  tokentally-agent --headless      run in this terminal (servers, no desktop)
  tokentally-agent setup [--pc-name NAME] [--developer NAME]   (changing names: password)
  tokentally-agent status          show what the agent is doing
  tokentally-agent sync            collect and send once, then exit
  tokentally-agent repair-hook     put the pause hook back in Claude Code's settings
  tokentally-agent remove-hook     take it out (password)
  tokentally-agent uninstall-user [--password P]   remove the hook, token, data and
                                   autostart; uninstallers run it (password)
  tokentally-agent check-uninstall-password [--no-prompt]
  tokentally-agent lock            locked mode: the hook in Claude Code's managed settings (admin)
  tokentally-agent unlock          remove it (admin)
  tokentally-agent hook user-prompt-submit   run by Claude Code before each prompt
  tokentally-agent hook pre-tool-use         and before each tool call
  tokentally-agent --version";

/// The app's configuration and embedded window files, made once.
pub(crate) fn context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Command-line modes are dispatched before anything else, so they never
    // load a webview or meet the tray's single-instance lock.
    match args.first().map(String::as_str) {
        // The hook comes first and does as little as possible: it must answer
        // Claude Code within milliseconds.
        Some("hook") => cli::hook(&args[1..]),
        None if cli::started_as_bare_hook() => cli::hook(&["user-prompt-submit".into()]),
        None | Some("--minimized") => {
            app::run();
            ExitCode::SUCCESS
        }
        Some(cmd) => {
            console::attach();
            match cmd {
                "--version" | "-V" => {
                    println!("tokentally-agent {}", tokentally_core::AGENT_VERSION);
                    ExitCode::SUCCESS
                }
                "--headless" => cli::headless(Box::new(Controls::for_this_program())),
                "setup" => cli::setup(&args[1..]),
                "status" => cli::status(),
                "sync" => cli::sync(Box::new(Controls::for_this_program())),
                "repair-hook" => cli::repair_hook(),
                "remove-hook" => cli::remove_hook(),
                "uninstall-user" => uninstall::run(&args[1..]),
                "check-uninstall-password" => cli::check_uninstall_password(&args[1..]),
                "lock" => cli::lock(&args[1..]),
                "unlock" => cli::unlock(),
                "help" | "--help" | "-h" => {
                    println!("{USAGE}");
                    ExitCode::SUCCESS
                }
                other => {
                    eprintln!("Unknown command: {other}\n\n{USAGE}");
                    ExitCode::from(64)
                }
            }
        }
    }
}
