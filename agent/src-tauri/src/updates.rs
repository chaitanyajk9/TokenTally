//! Self-update from the company's own server: `<server>/updates/latest.json`,
//! published there by the administrator (scripts/publish-update.sh).
//!
//! Packages must carry a signature made with the release key whose public half
//! is compiled in (TT_UPDATER_PUBKEY), and the signed version must match the
//! announced one, so a tampered or replayed manifest cannot install anything
//! else. That is why a plain-http server on the office network is acceptable.
//!
//! Updates install by themselves, quietly, where the person may install
//! software: the per-user Windows installer and macOS. Machine-wide installs
//! (the .deb and the per-machine MSI) need an administrator, so they are
//! updated the way they were installed (apt, Intune, Group Policy).

use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_updater::UpdaterExt;
use tokentally_core::config;

const FIRST_CHECK: Duration = Duration::from_secs(120);
const CHECK_EVERY: Duration = Duration::from_secs(6 * 3600);

/// One update at a time.
#[derive(Default)]
pub struct UpdateState {
    pub busy: Mutex<bool>,
}

/// Can this installation replace itself without an administrator?
fn self_update_allowed() -> bool {
    if cfg!(target_os = "linux") {
        return false;
    }
    if cfg!(windows) {
        // The per-user installer puts the program under %LOCALAPPDATA%; the
        // per-machine MSI under Program Files.
        let (Ok(exe), Some(local)) = (std::env::current_exe(), std::env::var_os("LOCALAPPDATA"))
        else {
            return false;
        };
        let exe = exe.to_string_lossy().to_lowercase();
        let local = local.to_string_lossy().to_lowercase();
        return !local.is_empty() && exe.starts_with(&local);
    }
    true
}

/// The manifest address, when this build updates itself.
pub fn endpoint() -> Option<String> {
    if config::UPDATER_PUBKEY.trim().is_empty() || !self_update_allowed() {
        return None;
    }
    config::server_url().map(|url| format!("{url}/updates/latest.json"))
}

/// Puts the updater's settings into the app's configuration before it starts.
/// They depend on the build-time server address, so they cannot be static.
pub fn configure<R: Runtime>(context: &mut tauri::Context<R>) -> bool {
    let Some(endpoint) = endpoint() else {
        return false;
    };
    let settings = serde_json::json!({
        "pubkey": config::UPDATER_PUBKEY.trim(),
        "endpoints": [endpoint],
        "requireSignedVersion": true,
        // Integrity comes from the signature, not the transport (see above).
        "dangerousInsecureTransportProtocol": endpoint.starts_with("http://"),
        "windows": { "installMode": "quiet" }
    });
    context
        .config_mut()
        .plugins
        .0
        .insert("updater".into(), settings);
    true
}

/// Checks now. Returns the newer version, if there is one.
async fn check<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Option<tauri_plugin_updater::Update>, String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    updater.check().await.map_err(|e| e.to_string())
}

/// Downloads and installs, then restarts into the new version. The agent is
/// stopped first so its state is saved and nothing is lost.
pub async fn install<R: Runtime>(
    app: AppHandle<R>,
    before: impl FnOnce(),
    after_failure: impl FnOnce(),
) {
    let state = app.state::<UpdateState>();
    {
        let mut busy = state.busy.lock().unwrap();
        if *busy {
            return;
        }
        *busy = true;
    }
    let result = async {
        let Some(update) = check(&app).await? else {
            return Ok(None);
        };
        let version = update.version.clone();
        before();
        update
            .download_and_install(|_, _| {}, || {})
            .await
            .map_err(|e| format!("could not install {version}: {e}"))?;
        Ok::<_, String>(Some(version))
    }
    .await;
    *state.busy.lock().unwrap() = false;
    match result {
        Ok(Some(version)) => {
            tracing::info!("updated to {version}; restarting");
            app.restart();
        }
        Ok(None) => tracing::info!("no update available"),
        Err(err) => {
            tracing::warn!("update: {err}");
            after_failure();
        }
    }
}

/// Checks two minutes after start and then every six hours, on its own thread.
pub fn spawn_checks<R: Runtime>(
    app: AppHandle<R>,
    stop_agent: fn(&AppHandle<R>),
    start_agent: fn(&AppHandle<R>),
) {
    std::thread::spawn(move || {
        std::thread::sleep(FIRST_CHECK);
        loop {
            tauri::async_runtime::block_on(async {
                match check(&app).await {
                    Ok(Some(update)) => {
                        tracing::info!("update {} available; installing", update.version);
                        let (a, b) = (app.clone(), app.clone());
                        install(app.clone(), move || stop_agent(&a), move || start_agent(&b)).await;
                    }
                    Ok(None) => {}
                    Err(err) => tracing::debug!("update check: {err}"),
                }
            });
            std::thread::sleep(CHECK_EVERY);
        }
    });
}
