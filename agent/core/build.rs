//! Bakes the build-time configuration into the binary.
//!
//! Every `TT_*` variable is read from the environment, or else from the
//! repository's `.env` file (local development), and handed to the compiler
//! with `cargo:rustc-env`, so `env!()` always sees a value (possibly empty).
//! A release build without `TT_SERVER_URL` fails here, on purpose.
//!
//! `TT_UNINSTALL_PASSWORD` is never compiled in: only a salted PBKDF2 hash of
//! it, as `TT_UNINSTALL_HASH`.

use std::{collections::HashMap, env, fs, path::PathBuf};

include!("src/pbkdf2.rs");

const VARS: &[&str] = &[
    "TT_SERVER_URL",
    "TT_ENROLLMENT_TOKEN",
    "TT_FAIL_CLOSED",
    "TT_LOCKED_MODE",
    "TT_LOCKED_HOOKS_ONLY",
    "TT_POLICY_MAX_AGE_HOURS",
    "TT_UPDATER_PUBKEY",
];

fn dotenv() -> HashMap<String, String> {
    let root = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("../../.env");
    println!("cargo:rerun-if-changed={}", root.display());
    let Ok(text) = fs::read_to_string(&root) else {
        return HashMap::new();
    };
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .filter_map(|l| l.split_once('='))
        .map(|(k, v)| {
            let v = v.trim().trim_matches('"').trim_matches('\'');
            (k.trim().to_string(), v.to_string())
        })
        .collect()
}

fn main() {
    let file = dotenv();
    let mut values = HashMap::new();
    for var in VARS {
        println!("cargo:rerun-if-env-changed={var}");
        let value = env::var(var)
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| file.get(*var).cloned())
            .unwrap_or_default();
        values.insert(*var, value.trim().to_string());
    }

    let url = values["TT_SERVER_URL"].trim_end_matches('/').to_string();
    if !url.is_empty() && !(url.starts_with("http://") || url.starts_with("https://")) {
        panic!("TT_SERVER_URL must start with http:// or https:// (got {url:?})");
    }
    if env::var("PROFILE").as_deref() == Ok("release") && url.is_empty() {
        panic!(
            "TT_SERVER_URL is required for a release build. Set it in the environment \
             (GitHub: repository variable TT_SERVER_URL) or in .env for local builds."
        );
    }
    values.insert("TT_SERVER_URL", url);

    println!("cargo:rerun-if-env-changed=TT_UNINSTALL_PASSWORD");
    println!("cargo:rerun-if-changed=src/pbkdf2.rs");
    let password = env::var("TT_UNINSTALL_PASSWORD")
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| file.get("TT_UNINSTALL_PASSWORD").cloned())
        .unwrap_or_default();
    values.insert("TT_UNINSTALL_HASH", uninstall_hash(&password));

    let hours = &values["TT_POLICY_MAX_AGE_HOURS"];
    if !hours.is_empty() && hours.parse::<u32>().map_or(true, |h| h == 0) {
        panic!("TT_POLICY_MAX_AGE_HOURS must be a positive whole number (got {hours:?})");
    }

    for (var, value) in values {
        println!("cargo:rustc-env={var}={value}");
    }
}

/// `pbkdf2-sha256$<rounds>$<salt hex>$<hash hex>`, or empty for no password.
fn uninstall_hash(password: &str) -> String {
    if password.is_empty() {
        return String::new();
    }
    if password.chars().count() < 10 {
        panic!("TT_UNINSTALL_PASSWORD must be at least 10 characters.");
    }
    // The salt only has to differ between builds, not be secret.
    use sha2::Digest;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    let seed = sha2::Sha256::digest(format!(
        "{nanos}:{}:{}",
        std::process::id(),
        env!("CARGO_PKG_VERSION")
    ));
    let salt = &seed[..16];
    let hash = pbkdf2_sha256(password.as_bytes(), salt, PBKDF2_ROUNDS);
    format!(
        "pbkdf2-sha256${PBKDF2_ROUNDS}${}${}",
        to_hex(salt),
        to_hex(&hash)
    )
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
