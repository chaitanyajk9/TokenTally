//! The command-line side of the agent: headless mode, setup, status and the
//! one-shot sync. The tray app (src-tauri) uses the same pieces.

use crate::agent::{Agent, AgentConfig, Extensions};
use crate::setup::{Setup, PRIVACY_NOTICE};
use crate::status::StatusFile;
use std::io::{self, BufRead, IsTerminal, Write};
use std::path::Path;
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// This PC's device id: derived from the machine id and OS user. On the rare
/// system without a machine id, a random id is generated once and kept.
pub fn device_id(data_dir: &Path) -> String {
    if let Some(machine) = crate::identity::machine_id() {
        return crate::identity::device_id_from(&machine, &crate::identity::os_user());
    }
    let file = data_dir.join("device-id");
    if let Ok(id) = std::fs::read_to_string(&file) {
        let id = id.trim().to_string();
        if id.len() == 36 {
            return id;
        }
    }
    let mut seed = [0u8; 32];
    let now = crate::usage::now_ms().to_le_bytes();
    seed[..8].copy_from_slice(&now);
    seed[8..16].copy_from_slice(&(std::process::id() as u64).to_le_bytes());
    let id = crate::identity::device_id_from(&hex::encode(seed), &crate::identity::os_user());
    let _ = crate::fsutil::atomic_write(&file, id.as_bytes());
    id
}

/// Logs to `<data>/logs/agent.log` (and stderr when asked). Never logs
/// tokens, prompts or transcript content: only counts and errors.
pub fn init_logging(data_dir: &Path, to_stderr: bool) {
    use tracing_subscriber::{fmt, prelude::*, EnvFilter};
    let logs = data_dir.join("logs");
    let _ = std::fs::create_dir_all(&logs);
    let path = logs.join("agent.log");
    // Keep the log small: start over past 5 MB.
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > 5 * 1024 * 1024) {
        let _ = std::fs::rename(&path, logs.join("agent.old.log"));
    }
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .ok();
    let filter =
        EnvFilter::try_from_env("TOKENTALLY_LOG").unwrap_or_else(|_| EnvFilter::new("info"));
    let registry = tracing_subscriber::registry().with(filter);
    let file_layer = file.map(|f| {
        fmt::layer()
            .with_ansi(false)
            .with_writer(std::sync::Mutex::new(f))
    });
    let err_layer = to_stderr.then(|| fmt::layer().with_writer(io::stderr));
    let _ = registry.with(file_layer).with(err_layer).try_init();
}

fn prompt(label: &str, default: &str) -> io::Result<String> {
    let mut out = io::stdout();
    if default.is_empty() {
        write!(out, "{label}: ")?;
    } else {
        write!(out, "{label} [{default}]: ")?;
    }
    out.flush()?;
    let mut line = String::new();
    io::stdin().lock().read_line(&mut line)?;
    let line = line.trim();
    Ok(if line.is_empty() {
        default.to_string()
    } else {
        line.to_string()
    })
}

fn flag_value(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
        .or_else(|| {
            let prefix = format!("{name}=");
            args.iter()
                .find_map(|a| a.strip_prefix(&prefix).map(str::to_string))
        })
}

/// `tokentally-agent setup [--pc-name NAME] [--developer NAME]`
pub fn setup(args: &[String]) -> ExitCode {
    let data_dir = crate::paths::data_dir();
    let existing = Setup::load(&data_dir);
    let default_pc = existing
        .as_ref()
        .map(|s| s.pc_name.clone())
        .unwrap_or_else(crate::identity::hostname);
    let default_dev = existing
        .as_ref()
        .map(|s| s.developer_name.clone())
        .unwrap_or_default();

    // Once set up, renaming needs the uninstall password: the names decide
    // whose pause applies, so a free rename would be a way around a pause.
    if existing.is_some() {
        if let Err(err) =
            crate::protect::authorize("Changing the names", crate::protect::Prompt::Terminal)
        {
            eprintln!("{err}");
            return ExitCode::from(1);
        }
    }

    println!("{PRIVACY_NOTICE}\n");
    let interactive = io::stdin().is_terminal();
    let pc = match flag_value(args, "--pc-name") {
        Some(v) => v,
        None if interactive => prompt("PC name", &default_pc).unwrap_or_default(),
        None => default_pc,
    };
    let dev = match flag_value(args, "--developer") {
        Some(v) => v,
        None if interactive => prompt("Your name", &default_dev).unwrap_or_default(),
        None => default_dev,
    };
    match Setup::complete(&pc, &dev).and_then(|s| s.save(&data_dir).map_err(|e| e.to_string())) {
        Ok(()) => {
            println!("Saved. ClaudeWatch will record Claude Code usage for {dev} on {pc}.");
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("{err}");
            ExitCode::from(2)
        }
    }
}

/// `tokentally-agent status`
pub fn status() -> ExitCode {
    let data_dir = crate::paths::data_dir();
    if Setup::load(&data_dir).is_none() {
        println!("ClaudeWatch is not set up on this PC yet. Run: tokentally-agent setup");
        return ExitCode::from(3);
    }
    match StatusFile::read(&data_dir) {
        Some(status) => {
            println!("{}", status.report());
            ExitCode::SUCCESS
        }
        None => {
            println!("ClaudeWatch is set up but has not run yet. Start it with: tokentally-agent --headless");
            ExitCode::from(3)
        }
    }
}

/// Builds an agent from the build-time server URL and the saved setup.
pub fn build_agent(ext: Box<dyn Extensions>) -> Result<Agent, String> {
    let server_url = crate::config::server_url().ok_or_else(|| {
        "This build of ClaudeWatch has no server address. It must be built with TT_SERVER_URL."
            .to_string()
    })?;
    let data_dir = crate::paths::data_dir();
    let setup = Setup::load(&data_dir)
        .ok_or_else(|| "ClaudeWatch is not set up yet. Run: tokentally-agent setup".to_string())?;
    let cfg = AgentConfig {
        claude_dir: crate::paths::claude_config_dir(),
        device_id: device_id(&data_dir),
        data_dir,
        server_url,
        setup,
    };
    Agent::new(cfg, ext).map_err(|e| format!("Could not open ClaudeWatch's data folder: {e}"))
}

/// `tokentally-agent --headless`: runs until Ctrl-C or SIGTERM.
pub fn headless(ext: Box<dyn Extensions>) -> ExitCode {
    let data_dir = crate::paths::data_dir();
    init_logging(&data_dir, true);
    if Setup::load(&data_dir).is_none() {
        if io::stdin().is_terminal() {
            if setup(&[]) != ExitCode::SUCCESS {
                return ExitCode::from(2);
            }
        } else {
            eprintln!("ClaudeWatch is not set up yet. Run: tokentally-agent setup --pc-name NAME --developer NAME");
            return ExitCode::from(2);
        }
    }
    let mut agent = match build_agent(ext) {
        Ok(agent) => agent,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::from(2);
        }
    };
    let stop = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&stop);
    let _ = ctrlc::set_handler(move || flag.store(true, Ordering::Relaxed));
    tracing::info!(
        version = crate::AGENT_VERSION,
        "ClaudeWatch agent started (headless)"
    );
    eprintln!("ClaudeWatch is recording Claude Code usage. `tokentally-agent status` shows what it is doing.");
    agent.run(&stop);
    tracing::info!("ClaudeWatch agent stopped");
    ExitCode::SUCCESS
}

/// `tokentally-agent sync`: collects and delivers once, prints the status.
pub fn sync(ext: Box<dyn Extensions>) -> ExitCode {
    init_logging(&crate::paths::data_dir(), true);
    let mut agent = match build_agent(ext) {
        Ok(agent) => agent,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::from(2);
        }
    };
    agent.sync_once();
    let status = agent.status();
    let status = status.lock().unwrap();
    println!("{}", status.report());
    if agent.queue_len() == 0 && status.registration == "approved" {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

/// `tokentally-agent hook user-prompt-submit|pre-tool-use [--data-dir DIR]`,
/// run by Claude Code before each prompt and each tool call.
pub fn hook(args: &[String]) -> ExitCode {
    let Some(event) = args
        .first()
        .and_then(|a| crate::policy::HookEvent::from_arg(a))
    else {
        // An event this version does not handle: never get in the way.
        return ExitCode::SUCCESS;
    };
    let drained = drain_stdin();
    let data_dir = flag_value(args, "--data-dir")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(crate::paths::data_dir);
    let code = crate::policy::run_hook(&data_dir, event);
    // Answer only once Claude Code has finished writing: a hook that exits
    // first leaves it writing to a closed pipe, which can count as a failed
    // hook, and a failed hook lets the prompt through.
    if let Some(done) = drained {
        let _ = done.recv_timeout(std::time::Duration::from_secs(2));
    }
    ExitCode::from(code)
}

/// Reads stdin to the end on a thread and throws it away (it holds the
/// prompt or the tool call, which ClaudeWatch never looks at). Not when
/// stdin is a terminal: someone testing by hand would have to press Ctrl-D.
fn drain_stdin() -> Option<std::sync::mpsc::Receiver<()>> {
    if io::stdin().is_terminal() {
        return None;
    }
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = io::copy(&mut io::stdin().lock(), &mut io::sink());
        let _ = tx.send(());
    });
    Some(rx)
}

/// `tokentally-agent repair-hook`
pub fn repair_hook() -> ExitCode {
    match crate::control::repair_now() {
        Ok(message) => {
            println!("{message}");
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("{err}");
            ExitCode::from(1)
        }
    }
}

/// `tokentally-agent remove-hook` (uninstallers run it for each user).
pub fn remove_hook() -> ExitCode {
    if let Err(err) =
        crate::protect::authorize("Removing the pause hook", crate::protect::Prompt::Terminal)
    {
        eprintln!("{err}");
        return ExitCode::from(1);
    }
    match crate::control::remove_now() {
        Ok(message) => {
            println!("{message}");
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("{err}");
            ExitCode::from(1)
        }
    }
}

/// Claude Code starts hooks with `CLAUDE_PROJECT_DIR` set and the prompt on
/// stdin. A Claude Code too old to know the exec form's `args` would start
/// this program bare; it must then act as the hook, not open the tray.
pub fn started_as_bare_hook() -> bool {
    std::env::var_os("CLAUDE_PROJECT_DIR").is_some() && !io::stdin().is_terminal()
}

/// The agent's own files, which `uninstall-user` deletes. Only these names
/// are touched, so a data folder moved somewhere shared is never emptied.
const DATA_ENTRIES: &[&str] = &[
    "setup.json",
    "collector.json",
    "status.json",
    "policy.json",
    "control.json",
    "device-id",
    "queue",
    "logs",
    // Copies of Claude Code's settings.json, which can hold the person's own
    // secrets in "env".
    "backups",
];

/// Removes this person's ClaudeWatch traces: the hook entry, the device token
/// in the keychain and the agent's data. Returns what it did, line by line.
/// Autostart entries are the tray app's (see src-tauri).
pub fn uninstall_user() -> Vec<String> {
    let mut done = Vec::new();
    match crate::control::remove_now() {
        Ok(message) => done.push(message),
        Err(err) => done.push(format!("Hook: {err}")),
    }
    crate::secrets::TokenStore::new().clear();
    done.push("Removed the device token from the keychain (if it was there).".into());
    let data_dir = crate::paths::data_dir();
    let mut removed = 0;
    for name in DATA_ENTRIES {
        let path = data_dir.join(name);
        let result = if path.is_dir() {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_file(&path)
        };
        if result.is_ok() {
            removed += 1;
        }
    }
    // Leftover temporary files from interrupted writes are ours too.
    if let Ok(entries) = std::fs::read_dir(&data_dir) {
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().contains(".tokentally-") {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    let _ = std::fs::remove_dir(&data_dir); // only if now empty
    done.push(format!(
        "Removed {removed} item(s) from {}.",
        data_dir.display()
    ));
    done
}

/// `tokentally-agent lock [--if-built-locked]` and `unlock` (administrator).
pub fn lock(args: &[String]) -> ExitCode {
    report(crate::locked::lock(
        args.iter().any(|a| a == "--if-built-locked"),
    ))
}

pub fn unlock() -> ExitCode {
    report(crate::locked::unlock())
}

fn report(result: Result<String, String>) -> ExitCode {
    match result {
        Ok(message) => {
            println!("{message}");
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("{err}");
            ExitCode::from(1)
        }
    }
}

/// `tokentally-agent check-uninstall-password [--no-prompt]`: exit 0 when no
/// password is needed or the right one is given (in TOKENTALLY_UNINSTALL_PASSWORD,
/// or typed), 1 otherwise. Used by the .deb's pre-removal script.
pub fn check_uninstall_password(args: &[String]) -> ExitCode {
    let prompt = if args.iter().any(|a| a == "--no-prompt") {
        crate::protect::Prompt::Never
    } else {
        crate::protect::Prompt::Terminal
    };
    match crate::protect::authorize("Removing ClaudeWatch", prompt) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("{err}");
            ExitCode::from(1)
        }
    }
}
