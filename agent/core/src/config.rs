//! Build-time configuration (see `build.rs` and `.env.example`).

/// Parses a boolean build flag: `true`, `1` and `yes` (any case) are true.
const fn flag(value: &str) -> bool {
    matches!(
        value.as_bytes(),
        b"true" | b"TRUE" | b"True" | b"1" | b"yes" | b"YES" | b"Yes"
    )
}

/// Compiled-in server URL, without a trailing slash. Empty only in debug builds.
const BUILT_SERVER_URL: &str = env!("TT_SERVER_URL");

/// Enrollment token, if the server requires one. Empty when not set.
pub const ENROLLMENT_TOKEN: &str = env!("TT_ENROLLMENT_TOKEN");

/// The pause hook blocks when the policy is unknown or stale.
pub const FAIL_CLOSED: bool = flag(env!("TT_FAIL_CLOSED"));

/// Installers write Claude Code managed settings.
pub const LOCKED_MODE: bool = flag(env!("TT_LOCKED_MODE"));

/// Locked mode also sets `allowManagedHooksOnly` (switches off developers' own hooks).
pub const LOCKED_HOOKS_ONLY: bool = flag(env!("TT_LOCKED_HOOKS_ONLY"));

/// Show Quit in the tray.
pub const ALLOW_QUIT: bool = flag(env!("TT_ALLOW_QUIT"));

/// Public key that update packages must be signed with (`tauri signer
/// generate`). Empty: this build does not update itself.
pub const UPDATER_PUBKEY: &str = env!("TT_UPDATER_PUBKEY");

/// Hours after the last successful policy fetch before the hook stops trusting it.
pub fn policy_max_age_hours() -> u64 {
    env!("TT_POLICY_MAX_AGE_HOURS").parse().unwrap_or(72)
}

/// The server URL. Release builds use only the compiled-in value; debug builds
/// accept a runtime `TT_SERVER_URL` override for local development.
pub fn server_url() -> Option<String> {
    if cfg!(debug_assertions) {
        if let Ok(url) = std::env::var("TT_SERVER_URL") {
            let url = url.trim().trim_end_matches('/');
            if !url.is_empty() {
                return Some(url.to_string());
            }
        }
    }
    (!BUILT_SERVER_URL.is_empty()).then(|| BUILT_SERVER_URL.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flags_parse() {
        assert!(flag("true") && flag("1") && flag("YES"));
        assert!(!flag("") && !flag("false") && !flag("0") && !flag("nope"));
    }

    #[test]
    fn max_age_has_a_sane_default() {
        assert!(policy_max_age_hours() >= 1);
    }
}
