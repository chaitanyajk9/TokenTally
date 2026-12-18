//! This PC's identity.
//!
//! The device id is derived from the OS machine id and the OS user name with
//! an HMAC, so reinstalling the agent keeps the same device (and its history)
//! while the raw machine id never leaves the PC. One OS user on one PC is one
//! device.

use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::process::Command;

const KEY: &[u8] = b"tokentally-device-v1";

/// The OS machine id, or `None` when it cannot be read.
pub fn machine_id() -> Option<String> {
    let id = if cfg!(target_os = "linux") {
        ["/etc/machine-id", "/var/lib/dbus/machine-id"]
            .iter()
            .find_map(|p| std::fs::read_to_string(p).ok())
    } else if cfg!(target_os = "windows") {
        let out = Command::new("reg")
            .args([
                "query",
                r"HKLM\SOFTWARE\Microsoft\Cryptography",
                "/v",
                "MachineGuid",
            ])
            .output()
            .ok()?;
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .find(|l| l.contains("MachineGuid"))
            .and_then(|l| l.split_whitespace().last().map(str::to_string))
    } else if cfg!(target_os = "macos") {
        let out = Command::new("ioreg")
            .args(["-rd1", "-c", "IOPlatformExpertDevice"])
            .output()
            .ok()?;
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .find(|l| l.contains("IOPlatformUUID"))
            .and_then(|l| l.split('"').nth(3).map(str::to_string))
    } else {
        None
    };
    id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// The OS user running the agent.
pub fn os_user() -> String {
    ["USER", "USERNAME", "LOGNAME"]
        .iter()
        .find_map(|v| std::env::var(v).ok().filter(|s| !s.is_empty()))
        .or_else(|| {
            dirs::home_dir().and_then(|h| h.file_name().map(|n| n.to_string_lossy().into_owned()))
        })
        .unwrap_or_else(|| "user".into())
}

/// A UUID (version 8) from the machine id and user name.
pub fn device_id_from(machine_id: &str, user: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(KEY).expect("any key length works");
    mac.update(machine_id.as_bytes());
    mac.update(&[0]);
    mac.update(user.as_bytes());
    let mut b: [u8; 16] = mac.finalize().into_bytes()[..16]
        .try_into()
        .expect("16 bytes");
    b[6] = (b[6] & 0x0f) | 0x80; // version 8
    b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
    let h = hex::encode(b);
    format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    )
}

pub fn hostname() -> String {
    gethostname::gethostname().to_string_lossy().into_owned()
}

/// The platform name the dashboard uses (Node's names: linux, win32, darwin).
pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    }
}

pub fn arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

/// A readable OS name and version.
pub fn os_release() -> String {
    let text = if cfg!(target_os = "linux") {
        std::fs::read_to_string("/etc/os-release")
            .ok()
            .and_then(|t| {
                t.lines().find_map(|l| {
                    l.strip_prefix("PRETTY_NAME=")
                        .map(|v| v.trim_matches('"').to_string())
                })
            })
    } else if cfg!(target_os = "macos") {
        Command::new("sw_vers")
            .arg("-productVersion")
            .output()
            .ok()
            .map(|o| format!("macOS {}", String::from_utf8_lossy(&o.stdout).trim()))
    } else if cfg!(target_os = "windows") {
        Command::new("cmd")
            .args(["/C", "ver"])
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
    } else {
        None
    };
    text.filter(|s| !s.is_empty())
        .unwrap_or_else(|| std::env::consts::OS.to_string())
        .chars()
        .take(120)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stable_uuid_shape_and_user_sensitive() {
        let a = device_id_from("abc", "ada");
        assert_eq!(a, device_id_from("abc", "ada"));
        assert_ne!(a, device_id_from("abc", "bob"));
        assert_eq!(a.len(), 36);
        assert_eq!(&a[14..15], "8");
        assert!(matches!(&a[19..20], "8" | "9" | "a" | "b"));
    }
}
