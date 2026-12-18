//! The device token, kept in the OS keychain (rule: never in a plain file).
//!
//! Where no keychain is available (a headless Linux machine without a Secret
//! Service, for example) the token is kept in memory only. The agent then
//! registers again after each restart, which the server allows because the
//! device id is stable and registration always issues a fresh token.

use std::sync::Mutex;

/// The product's earlier name, kept so PCs set up before the rename to
/// ClaudeWatch keep their saved token.
const SERVICE: &str = "TokenTally";
const ACCOUNT: &str = "device-token";

pub struct TokenStore {
    memory: Mutex<Option<String>>,
    keychain: bool,
}

impl Default for TokenStore {
    fn default() -> Self {
        Self::new()
    }
}

impl TokenStore {
    pub fn new() -> TokenStore {
        // Tests and CI set this so they never touch the developer's keychain.
        let keychain = std::env::var_os("TOKENTALLY_NO_KEYCHAIN").is_none();
        TokenStore {
            memory: Mutex::new(None),
            keychain,
        }
    }

    fn entry() -> Option<keyring::Entry> {
        keyring::Entry::new(SERVICE, ACCOUNT).ok()
    }

    pub fn get(&self) -> Option<String> {
        if let Some(token) = self.memory.lock().unwrap().clone() {
            return Some(token);
        }
        if !self.keychain {
            return None;
        }
        let token = Self::entry()?.get_password().ok()?;
        *self.memory.lock().unwrap() = Some(token.clone());
        Some(token)
    }

    /// Stores the token. Returns false when only the in-memory copy was kept.
    pub fn set(&self, token: &str) -> bool {
        *self.memory.lock().unwrap() = Some(token.to_string());
        if !self.keychain {
            return false;
        }
        match Self::entry().map(|e| e.set_password(token)) {
            Some(Ok(())) => true,
            _ => {
                tracing::warn!("no OS keychain available; the device token is kept in memory only");
                false
            }
        }
    }

    pub fn clear(&self) {
        *self.memory.lock().unwrap() = None;
        if self.keychain {
            if let Some(entry) = Self::entry() {
                let _ = entry.delete_credential();
            }
        }
    }
}
