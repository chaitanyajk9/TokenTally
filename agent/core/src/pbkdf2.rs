// PBKDF2-HMAC-SHA256 (RFC 8018), for the uninstall password. Shared with
// build.rs through `include!`, so the build hashes the password exactly the way
// the agent checks it.

/// Rounds for a new hash. About 0.1 s in a release build.
pub const PBKDF2_ROUNDS: u32 = 200_000;

/// PBKDF2-HMAC-SHA256 with a 32-byte result.
pub fn pbkdf2_sha256(password: &[u8], salt: &[u8], rounds: u32) -> [u8; 32] {
    use hmac::{Hmac, Mac};
    type HmacSha256 = Hmac<sha2::Sha256>;
    let prf = HmacSha256::new_from_slice(password).expect("HMAC accepts any key length");
    let mut first = prf.clone();
    first.update(salt);
    first.update(&1u32.to_be_bytes());
    let mut block = first.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&block);
    for _ in 1..rounds {
        let mut next = prf.clone();
        next.update(&block);
        block = next.finalize().into_bytes();
        for (o, b) in out.iter_mut().zip(block.iter()) {
            *o ^= b;
        }
    }
    out
}
