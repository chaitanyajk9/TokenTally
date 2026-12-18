//! A small window that asks for the uninstall password, for uninstallers on
//! Windows, which run `tokentally-agent uninstall-user` without a terminal.

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{AppHandle, WebviewWindowBuilder};

/// Set once the right password was typed.
static ACCEPTED: AtomicBool = AtomicBool::new(false);

/// Nobody answering (an unattended uninstall without the password): give up.
const GIVE_UP_AFTER: Duration = Duration::from_secs(10 * 60);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct View {
    mode: &'static str,
    version: &'static str,
}

#[tauri::command]
fn get_view() -> View {
    View {
        mode: "password",
        version: tokentally_core::AGENT_VERSION,
    }
}

#[tauri::command]
fn submit_password(app: AppHandle, password: String) -> Result<(), String> {
    tokentally_core::protect::check(&password)?;
    ACCEPTED.store(true, Ordering::SeqCst);
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn cancel(app: AppHandle) {
    app.exit(1);
}

/// Shows the window and waits. True when the right password was typed.
pub fn ask() -> bool {
    let result = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![get_view, submit_password, cancel])
        .setup(|app| {
            let handle = app.handle().clone();
            let config = app
                .config()
                .app
                .windows
                .first()
                .cloned()
                .ok_or("no window configuration")?;
            let window = WebviewWindowBuilder::from_config(&handle, &config)?
                .title("Uninstall ClaudeWatch")
                .inner_size(440.0, 340.0)
                .always_on_top(true)
                .build()?;
            window.show()?;
            let _ = window.set_focus();
            std::thread::spawn(move || {
                std::thread::sleep(GIVE_UP_AFTER);
                handle.exit(1);
            });
            Ok(())
        })
        .build(crate::context());
    match result {
        Ok(app) => {
            app.run_return(|_, _| {});
            ACCEPTED.load(Ordering::SeqCst)
        }
        Err(err) => {
            tracing::error!("could not open the password window: {err}");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn view_is_password_mode() {
        assert_eq!(super::get_view().mode, "password");
    }
}
