//! The tray app: a tray icon with the agent's status, a small window for
//! first-run setup and the privacy notice, and the agent on its own thread.

use crate::updates;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, State, WindowEvent, Wry};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_opener::OpenerExt as _;
use tokentally_core::agent::SelfLinker;
use tokentally_core::control::Controls;
use tokentally_core::setup::{Setup, PRIVACY_NOTICE};
use tokentally_core::status::Status;
use tokentally_core::{cli, config, paths};

/// The agent thread and what the tray reads from it.
struct Runner {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    status: Arc<Mutex<Status>>,
    sync: Arc<AtomicBool>,
    repair: Arc<AtomicBool>,
    linker: SelfLinker,
}

impl Runner {
    fn start() -> Result<Runner, String> {
        let controls = Controls::for_this_program();
        let repair = controls.repair_trigger();
        let mut agent = cli::build_agent(Box::new(controls))?;
        let stop = Arc::new(AtomicBool::new(false));
        let status = agent.status();
        let sync = agent.sync_trigger();
        let linker = agent.self_linker();
        let flag = Arc::clone(&stop);
        let thread = std::thread::Builder::new()
            .name("tokentally-agent".into())
            .spawn(move || agent.run(&flag))
            .map_err(|e| format!("Could not start the agent: {e}"))?;
        Ok(Runner {
            stop,
            thread: Some(thread),
            status,
            sync,
            repair,
            linker,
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
    problem: Mutex<Option<String>>,
    /// The outcome of the last tray action that failed, shown in the window.
    message: Mutex<Option<String>>,
}

struct TrayItems {
    headline: MenuItem<Wry>,
    today: MenuItem<Wry>,
    update: Option<MenuItem<Wry>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct View {
    setup: Option<Setup>,
    status: Option<Status>,
    notice: &'static str,
    server_url: Option<String>,
    version: &'static str,
    problem: Option<String>,
    allow_quit: bool,
    default_pc_name: String,
    message: Option<String>,
}

fn view(state: &AppState) -> View {
    let status = state
        .runner
        .lock()
        .unwrap()
        .as_ref()
        .map(|r| r.status.lock().unwrap().clone());
    View {
        setup: Setup::load(&paths::data_dir()),
        status,
        notice: PRIVACY_NOTICE,
        server_url: config::server_url(),
        version: tokentally_core::AGENT_VERSION,
        problem: state.problem.lock().unwrap().clone(),
        allow_quit: config::ALLOW_QUIT,
        default_pc_name: tokentally_core::identity::hostname(),
        message: state.message.lock().unwrap().take(),
    }
}

/// (Re)starts the agent with the saved setup.
fn restart_agent(state: &AppState) {
    let mut runner = state.runner.lock().unwrap();
    if let Some(mut old) = runner.take() {
        old.stop();
    }
    match Runner::start() {
        Ok(new) => {
            *runner = Some(new);
            *state.problem.lock().unwrap() = None;
        }
        Err(err) => {
            tracing::error!("{err}");
            *state.problem.lock().unwrap() = Some(err);
        }
    }
}

fn stop_agent(app: &AppHandle) {
    if let Some(mut runner) = app.state::<AppState>().runner.lock().unwrap().take() {
        runner.stop();
    }
}

fn start_agent(app: &AppHandle) {
    restart_agent(&app.state::<AppState>());
}

/// "Check for updates" / "Install update …": checks, then installs.
fn update_now(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let (a, b) = (app.clone(), app.clone());
        updates::install(app, move || stop_agent(&a), move || start_agent(&b)).await;
    });
}

/// Runs `tokentally-agent lock` as administrator (macOS password prompt).
fn enable_locked_mode(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let result = (|| -> Result<(), String> {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let exe = exe.to_string_lossy();
            if exe.contains(['\'', '"', '\\']) {
                return Err("the app's path contains quotes".into());
            }
            let script = format!(
                "do shell script \"'{exe}' lock --if-built-locked\" with administrator privileges"
            );
            let status = std::process::Command::new("osascript")
                .args(["-e", &script])
                .status()
                .map_err(|e| e.to_string())?;
            if status.success() {
                Ok(())
            } else {
                Err("locked mode was not turned on".into())
            }
        })();
        let message = match result {
            Ok(()) => "Locked mode is on.".to_string(),
            Err(err) => format!("Locked mode: {err}"),
        };
        tracing::info!("{message}");
        *app.state::<AppState>().message.lock().unwrap() = Some(message);
        // Let the hook guard see the change at once.
        repair_hook(app.state::<AppState>());
    });
}

#[tauri::command]
fn get_view(state: State<'_, AppState>) -> View {
    view(&state)
}

#[tauri::command]
fn save_setup(
    app: AppHandle,
    state: State<'_, AppState>,
    pc_name: String,
    developer_name: String,
) -> Result<View, String> {
    let setup = Setup::complete(&pc_name, &developer_name)?;
    setup
        .save(&paths::data_dir())
        .map_err(|e| format!("Could not save the setup: {e}"))?;
    // Start with the computer from now on, so usage is not missed.
    if !crate::uninstall::system_autostart() {
        if let Err(err) = app.autolaunch().enable() {
            tracing::warn!("could not turn on start at login: {err}");
        }
    }
    restart_agent(&state);
    Ok(view(&state))
}

#[tauri::command]
fn sync_now(state: State<'_, AppState>) {
    if let Some(runner) = state.runner.lock().unwrap().as_ref() {
        runner.sync.store(true, Ordering::Relaxed);
    }
}

/// Puts the pause hook back in Claude Code's settings (and sends health now).
#[tauri::command]
fn repair_hook(state: State<'_, AppState>) {
    if let Some(runner) = state.runner.lock().unwrap().as_ref() {
        runner.repair.store(true, Ordering::Relaxed);
        runner.sync.store(true, Ordering::Relaxed);
    }
}

#[tauri::command]
async fn open_dashboard(app: AppHandle) -> Result<(), String> {
    open_dashboard_blocking(app).await
}

async fn open_dashboard_blocking(app: AppHandle) -> Result<(), String> {
    let linker = {
        let state = app.state::<AppState>();
        let runner = state.runner.lock().unwrap();
        runner.as_ref().map(|r| r.linker.clone())
    }
    .ok_or_else(|| "TokenTally is not set up yet.".to_string())?;
    // Blocking HTTP must stay off the async runtime's threads.
    let url = tauri::async_runtime::spawn_blocking(move || linker.link())
        .await
        .map_err(|e| e.to_string())??;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn format_tokens(n: u64) -> String {
    match n {
        0..=9_999 => n.to_string(),
        10_000..=999_999 => format!("{:.1}k", n as f64 / 1e3),
        1_000_000..=999_999_999 => format!("{:.1}M", n as f64 / 1e6),
        _ => format!("{:.2}B", n as f64 / 1e9),
    }
}

/// Keeps the tray's two status lines and tooltip current.
fn refresh_tray(app: &AppHandle) {
    let state = app.state::<AppState>();
    let items = app.state::<TrayItems>();
    let status = state
        .runner
        .lock()
        .unwrap()
        .as_ref()
        .map(|r| r.status.lock().unwrap().clone());
    let (headline, today) = match (status, state.problem.lock().unwrap().clone()) {
        (_, Some(problem)) => (format!("Not running: {problem}"), String::new()),
        (None, None) => ("Not set up yet".to_string(), String::new()),
        (Some(s), None) => (
            s.headline(),
            format!("Today: {} tokens recorded", format_tokens(s.today_tokens)),
        ),
    };
    let _ = items.headline.set_text(&headline);
    let _ = items
        .today
        .set_text(if today.is_empty() { "—" } else { &today });
    if let Some(item) = &items.update {
        let available = app
            .state::<updates::UpdateState>()
            .available
            .lock()
            .unwrap()
            .clone();
        let _ = item.set_text(match available {
            Some(version) => format!("Install update {version}…"),
            None => "Check for updates".to_string(),
        });
    }
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(format!("TokenTally: {headline}")));
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let headline = MenuItem::with_id(app, "headline", "Starting…", false, None::<&str>)?;
    let today = MenuItem::with_id(app, "today", "—", false, None::<&str>)?;
    let dashboard = MenuItem::with_id(app, "dashboard", "Open my dashboard", true, None::<&str>)?;
    let sync = MenuItem::with_id(app, "sync", "Sync now", true, None::<&str>)?;
    let repair = MenuItem::with_id(
        app,
        "repair",
        "Repair Claude Code connection",
        true,
        None::<&str>,
    )?;
    let details = MenuItem::with_id(app, "details", "Status and privacy…", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let separator2 = PredefinedMenuItem::separator(app)?;
    let mut items: Vec<&dyn tauri::menu::IsMenuItem<Wry>> = vec![
        &headline, &today, &separator, &dashboard, &sync, &repair, &details,
    ];
    let update = updates::endpoint()
        .map(|_| MenuItem::with_id(app, "update", "Check for updates", true, None::<&str>))
        .transpose()?;
    if let Some(update) = &update {
        items.push(update);
    }
    // macOS has no installer step that runs as administrator, so locked mode
    // is turned on from here, with the system's own password prompt.
    let lock =
        (cfg!(target_os = "macos") && config::LOCKED_MODE && !tokentally_core::locked::is_locked())
            .then(|| MenuItem::with_id(app, "lock", "Enable locked mode…", true, None::<&str>))
            .transpose()?;
    if let Some(lock) = &lock {
        items.push(lock);
    }
    // Quit only when the build allows it: otherwise the agent keeps running
    // as long as the person is signed in (they can still see it in the tray).
    let quit = MenuItem::with_id(app, "quit", "Quit TokenTally", true, None::<&str>)?;
    if config::ALLOW_QUIT {
        items.push(&separator2);
        items.push(&quit);
    }
    let menu = Menu::with_items(app, &items)?;
    app.manage(TrayItems {
        headline,
        today,
        update: update.clone(),
    });

    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("TokenTally")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "dashboard" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(err) = open_dashboard_blocking(app.clone()).await {
                        tracing::warn!("open dashboard: {err}");
                        *app.state::<AppState>().message.lock().unwrap() = Some(err);
                        show_window(&app);
                    }
                });
            }
            "sync" => sync_now(app.state::<AppState>()),
            "update" => update_now(app),
            "lock" => enable_locked_mode(app),
            "repair" => repair_hook(app.state::<AppState>()),
            "details" => show_window(app),
            "quit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

/// Runs the tray app until the person quits (if allowed) or signs out.
/// `minimized`: started at login, so the window stays hidden unless setup is
/// still needed.
pub fn run(minimized: bool) {
    cli::init_logging(&paths::data_dir(), cfg!(debug_assertions));
    let mut context = tauri::generate_context!();
    let updating = updates::configure(&mut context);
    let mut builder = tauri::Builder::default();
    if updating {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }
    let result = builder
        // A second launch shows the running instance's window instead.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // A second start at login (two autostart entries) stays quiet; a
            // person opening the app again sees the window.
            if !args.iter().any(|a| a == "--minimized") {
                show_window(app);
            }
        }))
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name(crate::uninstall::AUTOSTART_NAME)
                .args(["--minimized"])
                // macOS: a LaunchAgent, the builder's default.
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .manage(updates::UpdateState::default())
        .invoke_handler(tauri::generate_handler![
            get_view,
            save_setup,
            sync_now,
            repair_hook,
            open_dashboard
        ])
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let handle = app.handle().clone();
            build_tray(&handle)?;
            let set_up = Setup::load(&paths::data_dir()).is_some();
            if set_up {
                restart_agent(&handle.state::<AppState>());
            }
            if !set_up || !minimized {
                show_window(&handle);
            }
            if updating {
                updates::spawn_checks(handle.clone(), stop_agent, start_agent);
            }
            std::thread::spawn(move || loop {
                refresh_tray(&handle);
                std::thread::sleep(Duration::from_secs(3));
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window hides it; the agent keeps running in the tray.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(context);
    let app = match result {
        Ok(app) => app,
        Err(err) => {
            tracing::error!("TokenTally could not start its window: {err}");
            return;
        }
    };
    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(mut runner) = handle.state::<AppState>().runner.lock().unwrap().take() {
                runner.stop();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::format_tokens;

    #[test]
    fn token_counts_are_short() {
        assert_eq!(format_tokens(950), "950");
        assert_eq!(format_tokens(12_345), "12.3k");
        assert_eq!(format_tokens(4_200_000), "4.2M");
        assert_eq!(format_tokens(1_736_722_103), "1.74B");
    }
}
