//! The pause hook on its own: a small program with no window libraries, so
//! Claude Code waits only a few milliseconds before each prompt. Installed
//! next to tokentally-agent, which falls back to its own `hook` command when
//! this program is missing.
//!
//! Accepts the same arguments as `tokentally-agent hook …`:
//!   tokentally-hook [hook] user-prompt-submit|pre-tool-use [--data-dir DIR]
//! Started bare (a Claude Code that ignores `args`) it acts as
//! user-prompt-submit.

use std::process::ExitCode;

fn main() -> ExitCode {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("hook") {
        args.remove(0);
    }
    if args.is_empty() {
        args.push("user-prompt-submit".into());
    }
    tokentally_core::cli::hook(&args)
}
