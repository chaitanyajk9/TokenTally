//! `tokentally-agent uninstall-user`: what an uninstaller runs for each
//! person before removing the program. It takes out the pause hook, the
//! device token, the agent's data and the start-at-login entry.

use std::process::ExitCode;

/// The name the autostart entry is registered under (the product name).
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

pub fn run() -> ExitCode {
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
/// start TokenTally for everyone, so a per-person entry would only duplicate it.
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
