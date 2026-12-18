//! The uninstall password: removing ClaudeWatch, taking out its pause hook, or
//! changing the names after setup needs it.
//!
//! It is set at build time (`TT_UNINSTALL_PASSWORD`) and compiled in only as a
//! salted PBKDF2 hash (`TT_UNINSTALL_HASH`, made by build.rs). A build without
//! it asks for nothing.
//!
//! This stops the normal ways of switching ClaudeWatch off. It cannot stop an
//! administrator of the PC deleting files by hand; the dashboard shows such a
//! PC as silent.

use std::io::IsTerminal;

include!("pbkdf2.rs");

/// Lets installers and scripts pass the password without a prompt.
pub const PASSWORD_ENV: &str = "TOKENTALLY_UNINSTALL_PASSWORD";

const BUILT_HASH: &str = env!("TT_UNINSTALL_HASH");

/// Does this build need the uninstall password?
pub fn required() -> bool {
    !BUILT_HASH.is_empty()
}

/// Is this the uninstall password? Always true when none is set.
pub fn verify(password: &str) -> bool {
    !required() || verify_against(BUILT_HASH, password)
}

/// Checks `password` against `pbkdf2-sha256$<rounds>$<salt hex>$<hash hex>`.
fn verify_against(spec: &str, password: &str) -> bool {
    let parts: Vec<&str> = spec.split('$').collect();
    let [scheme, rounds, salt, hash] = parts[..] else {
        return false;
    };
    let (Ok(rounds), Ok(salt), Ok(hash)) =
        (rounds.parse::<u32>(), hex::decode(salt), hex::decode(hash))
    else {
        return false;
    };
    if scheme != "pbkdf2-sha256" || rounds == 0 || hash.len() != 32 {
        return false;
    }
    let derived = pbkdf2_sha256(password.as_bytes(), &salt, rounds);
    // Constant time: every byte is compared.
    derived
        .iter()
        .zip(&hash)
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

/// The password from the environment, if given (empty counts as not given).
pub fn from_env() -> Option<String> {
    std::env::var(PASSWORD_ENV).ok().filter(|p| !p.is_empty())
}

/// How to get the password when it is not in the environment.
pub enum Prompt {
    /// Ask on the terminal, if there is one.
    Terminal,
    /// Never ask.
    Never,
}

/// Allows `action` (e.g. "Removing ClaudeWatch") if no password is needed, or
/// the right one is given in the environment or typed on the terminal.
pub fn authorize(action: &str, prompt: Prompt) -> Result<(), String> {
    if !required() {
        return Ok(());
    }
    let password = match (from_env(), prompt) {
        (Some(p), _) => p,
        (None, Prompt::Terminal) if std::io::stdin().is_terminal() => {
            rpassword::prompt_password(format!("{action} needs the ClaudeWatch uninstall password: "))
                .map_err(|e| format!("Could not read the password: {e}"))?
        }
        (None, _) => {
            return Err(format!(
                "{action} needs the ClaudeWatch uninstall password. Run it in a terminal, or set {PASSWORD_ENV}."
            ))
        }
    };
    check(&password)
}

/// Verifies a typed password, slowing down guessing after a wrong one.
pub fn check(password: &str) -> Result<(), String> {
    if verify(password) {
        Ok(())
    } else {
        tracing::warn!("wrong uninstall password");
        std::thread::sleep(std::time::Duration::from_secs(2));
        Err("Wrong uninstall password.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pbkdf2_matches_the_standard_vectors() {
        // RFC 7914 section 11 (first 32 bytes) and the common 4096-round vector.
        assert_eq!(
            hex::encode(pbkdf2_sha256(b"passwd", b"salt", 1)),
            "55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc"
        );
        assert_eq!(
            hex::encode(pbkdf2_sha256(b"password", b"salt", 4096)),
            "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"
        );
    }

    #[test]
    fn only_the_right_password_passes() {
        let salt = b"0123456789abcdef";
        let spec = format!(
            "pbkdf2-sha256$1000${}${}",
            hex::encode(salt),
            hex::encode(pbkdf2_sha256(b"correct horse", salt, 1000))
        );
        assert!(verify_against(&spec, "correct horse"));
        assert!(!verify_against(&spec, "correct hors"));
        assert!(!verify_against(&spec, ""));
        assert!(!verify_against("garbage", "correct horse"));
        assert!(!verify_against("pbkdf2-sha256$0$00$00", ""));
    }
}
