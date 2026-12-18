//! `tokentally-agent uninstall-user`: what an uninstaller runs for each
//! person before removing the program. It takes out the pause hook, the
//! device token, the agent's data and the start-at-login entry. It needs the
//! uninstall password, and exits 1 without it, which stops the uninstaller.

use std::process::ExitCode;

/// The name the autostart entry is registered under: the product's earlier
/// name, kept so entries made before the rename to ClaudeWatch are found.
pub const AUTOSTART_NAME: &str = "TokenTally";

fn autostart() -> Result<auto_launch::AutoLaunch, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut builder = auto_launch::AutoLaunchBuilder::new();
    builder.set_app_name(AUTOSTART_NAME);
    builder.set_app_path(&exe.display().to_string());
    builder.set_args(&["--minimized"]);
    #[cfg(target_os = "macos")]
    builder.set_macos_launch_mode(auto_launch::MacOSLaunchMode::LaunchAgent);
    builder.build().map_err(|e| e.to_string())
}

/// The uninstall password: from `--password` (the MSI passes its
/// UNINSTALLPASSWORD property), the environment, a terminal prompt, or on
/// Windows without a terminal, a small window.
fn authorize(args: &[String]) -> Result<(), String> {
    use tokentally_core::protect;
    if !protect::required() {
        return Ok(());
    }
    let given = args
        .iter()
        .position(|a| a == "--password")
        .and_then(|i| args.get(i + 1))
        .filter(|p| !p.is_empty());
    if let Some(password) = given {
        return protect::check(password);
    }
    let from_terminal =
        protect::from_env().is_some() || std::io::IsTerminal::is_terminal(&std::io::stdin());
    if cfg!(windows) && !from_terminal {
        return if crate::password_window::ask() {
            Ok(())
        } else {
            Err("ClaudeWatch was not removed: the uninstall password was not given.".into())
        };
    }
    protect::authorize("Removing ClaudeWatch", protect::Prompt::Terminal)
}

pub fn run(args: &[String]) -> ExitCode {
    if let Err(err) = authorize(args) {
        eprintln!("{err}");
        return ExitCode::from(1);
    }
    for line in tokentally_core::cli::uninstall_user() {
        println!("{line}");
    }
    match autostart().and_then(|a| {
        if a.is_enabled().unwrap_or(false) {
            a.disable().map_err(|e| e.to_string())?;
        }
        Ok(())
    }) {
        Ok(()) => println!("Removed the start-at-login entry (if it was there)."),
        Err(err) => println!("Start at login: {err}"),
    }
    ExitCode::SUCCESS
}

/// The .deb (/etc/xdg/autostart) and the per-machine MSI (HKLM Run key)
/// start ClaudeWatch for everyone, so a per-person entry would only duplicate it.
pub fn system_autostart() -> bool {
    if cfg!(target_os = "linux") {
        return std::path::Path::new("/etc/xdg/autostart/tokentally-agent.desktop").exists();
    }
    if cfg!(windows) {
        return std::process::Command::new("reg")
            .args([
                "query",
                r"HKLM\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                AUTOSTART_NAME,
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
    }
    false
}
