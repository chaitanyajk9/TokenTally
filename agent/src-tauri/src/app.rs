//! The background app. It has no tray icon and no window, except the one-time
//! setup window: the privacy notice and the two names. Once that is saved the
//! window goes away, and the agent runs on its own thread until sign-out.
//!
//! The setup window cannot be closed before setup is done, and the app turns
//! on its start-at-login entry on every start, so it comes back after a
//! restart even if someone switched that off.

use crate::updates;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use tauri::{AppHandle, Manager, RunEvent, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt as _;
use tokentally_core::control::Controls;
use tokentally_core::setup::Setup;
use tokentally_core::{cli, paths};

/// The agent on its own thread.
struct Runner {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Runner {
    fn start() -> Result<Runner, String> {
        let mut agent = cli::build_agent(Box::new(Controls::for_this_program()))?;
        let stop = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&stop);
        let thread = std::thread::Builder::new()
            .name("tokentally-agent".into())
            .spawn(move || agent.run(&flag))
            .map_err(|e| format!("Could not start the agent: {e}"))?;
        Ok(Runner {
            stop,
            thread: Some(thread),
        })
    }

    fn stop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[derive(Default)]
struct AppState {
    runner: Mutex<Option<Runner>>,
}

/// What the setup window shows: only the two names to fill in. The server
/// address, version and other details stay out of it on purpose.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct View {
    mode: &'static str,
    default_pc_name: String,
}

fn set_up() -> bool {
    Setup::load(&paths::data_dir()).is_some()
}

fn start_agent(app: &AppHandle) {
    let state = app.state::<AppState>();
    let mut runner = state.runner.lock().unwrap();
    if let Some(mut old) = runner.take() {
        old.stop();
    }
    match Runner::start() {
        Ok(new) => *runner = Some(new),
        Err(err) => tracing::error!("{err}"),
    }
}

fn stop_agent(app: &AppHandle) {
    if let Some(mut runner) = app.state::<AppState>().runner.lock().unwrap().take() {
        runner.stop();
    }
}

/// Shows the setup window, creating it if needed.
fn show_setup_window(app: &AppHandle) {
    let window = match app.get_webview_window("main") {
        Some(window) => window,
        None => {
            let Some(config) = app.config().app.windows.first() else {
                return;
            };
            match WebviewWindowBuilder::from_config(app, config).and_then(|b| b.build()) {
                Ok(window) => window,
                Err(err) => {
                    tracing::error!("could not open the setup window: {err}");
                    return;
                }
            }
        }
    };
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

/// Starts with the computer. The .deb and the per-machine MSI already do that
/// for everyone; a second, per-person entry would only start it twice.
fn ensure_autostart(app: &AppHandle) {
    // A development build must not make itself start at every login.
    if cfg!(debug_assertions) || crate::uninstall::system_autostart() {
        return;
    }
    let autolaunch = app.autolaunch();
    // On Windows the entry holds the program's path, which moves when an
    // update installs it elsewhere (TokenTally became ClaudeWatch), so it is
    // written again on every start.
    if cfg!(windows) || !autolaunch.is_enabled().unwrap_or(false) {
        if let Err(err) = autolaunch.enable() {
            tracing::warn!("could not turn on start at login: {err}");
        }
    }
}

#[tauri::command]
fn get_view() -> View {
    View {
        mode: "setup",
        default_pc_name: tokentally_core::identity::hostname(),
    }
}

/// Saves the names and starts recording. Only for the first setup: changing
/// the names later needs the uninstall password (`tokentally-agent setup`).
#[tauri::command]
fn save_setup(app: AppHandle, pc_name: String, developer_name: String) -> Result<(), String> {
    if set_up() {
        return Err("ClaudeWatch is already set up on this PC.".into());
    }
    let setup = Setup::complete(&pc_name, &developer_name)?;
    setup
        .save(&paths::data_dir())
        .map_err(|e| format!("Could not save the setup: {e}"))?;
    tracing::info!("set up for {developer_name} on {pc_name}");
    start_agent(&app);
    Ok(())
}

/// Closes the setup window once setup is done; the app keeps running.
#[tauri::command]
fn close_window(app: AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.destroy();
    }
}

/// Runs until sign-out.
pub fn run() {
    cli::init_logging(&paths::data_dir(), cfg!(debug_assertions));
    let mut context = crate::context();
    let updating = updates::configure(&mut context);
    let mut builder = tauri::Builder::default();
    if updating {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }
    let result = builder
        // Starting it again (from the app menu, or a second login entry) only
        // brings back the setup window when setup is not done yet.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if !set_up() {
                show_setup_window(app);
            }
        }))
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name(crate::uninstall::AUTOSTART_NAME)
                .args(["--minimized"])
                .build(),
        )
        .manage(AppState::default())
        .manage(updates::UpdateState::default())
        .invoke_handler(tauri::generate_handler![get_view, save_setup, close_window])
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let handle = app.handle().clone();
            ensure_autostart(&handle);
            if set_up() {
                start_agent(&handle);
            } else {
                show_setup_window(&handle);
            }
            if updating {
                updates::spawn_checks(handle, stop_agent, start_agent);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Setup has to be finished: the window stays until it is.
            if let WindowEvent::CloseRequested { api, .. } = event {
                if !set_up() {
                    api.prevent_close();
                    let _ = window.set_focus();
                }
            }
        })
        .build(context);
    let app = match result {
        Ok(app) => app,
        Err(err) => {
            tracing::error!("ClaudeWatch could not start: {err}");
            return;
        }
    };
    app.run(|handle, event| match event {
        // With no window left the app keeps running in the background. Only
        // an explicit exit (an update's restart) ends it, or signing out.
        RunEvent::ExitRequested {
            code: None, api, ..
        } => api.prevent_exit(),
        RunEvent::Exit => stop_agent(handle),
        _ => {}
    });
}

/// The `get_view` state for the window, so tests can see the shape.
#[cfg(test)]
mod tests {
    #[test]
    fn view_is_setup_mode() {
        let view = super::get_view();
        assert_eq!(view.mode, "setup");
        // Only the names: nothing about the server reaches the window.
        let shown = serde_json::to_string(&view).unwrap();
        assert!(
            !shown.contains("http"),
            "the window must not get the server address: {shown}"
        );
        assert!(!shown.contains("server"), "{shown}");
    }
}
