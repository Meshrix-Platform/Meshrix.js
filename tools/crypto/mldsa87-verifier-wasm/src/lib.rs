//! Deterministic safe-Rust FIPS 204 `ML-DSA-87` signature verifier for WebAssembly.
//!
//! Verify-only boundary: accepts raw 2,592-byte `ML-DSA-87` verifying keys,
//! raw 4,627-byte `ML-DSA-87` signatures, and bounded message bytes, verifying
//! in FIPS 204 pure mode with an empty context string (`ctx = b""`).

#![forbid(unsafe_code)]

use std::cell::RefCell;

use ml_dsa::{EncodedVerifyingKey, MlDsa87, Signature, VerifyingKey};

pub const ML_DSA_87_PUBLIC_KEY_BYTES: usize = 2_592;
pub const ML_DSA_87_SIGNATURE_BYTES: usize = 4_627;
pub const MAX_VERIFIED_MESSAGE_BYTES: usize = 262_144;

struct VerifyScratch {
    pubkey: Vec<u8>,
    signature: Vec<u8>,
    message: Vec<u8>,
}

impl VerifyScratch {
    fn new() -> Self {
        Self {
            pubkey: vec![0u8; ML_DSA_87_PUBLIC_KEY_BYTES],
            signature: vec![0u8; ML_DSA_87_SIGNATURE_BYTES],
            message: vec![0u8; 4_096],
        }
    }
}

std::thread_local! {
    static SCRATCH: RefCell<VerifyScratch> = RefCell::new(VerifyScratch::new());
}

/// Verifies a raw 2,592-byte `ML-DSA-87` public key and raw 4,627-byte signature
/// over `message` in FIPS 204 pure mode (`ctx = b""`).
#[must_use]
pub fn verify_mldsa87_raw(pubkey: &[u8], message: &[u8], signature: &[u8]) -> bool {
    if pubkey.len() != ML_DSA_87_PUBLIC_KEY_BYTES
        || signature.len() != ML_DSA_87_SIGNATURE_BYTES
        || message.len() > MAX_VERIFIED_MESSAGE_BYTES
    {
        return false;
    }
    let Ok(encoded_key) = EncodedVerifyingKey::<MlDsa87>::try_from(pubkey) else {
        return false;
    };
    let verifying_key = VerifyingKey::<MlDsa87>::decode(&encoded_key);
    let Ok(parsed_sig) = Signature::<MlDsa87>::try_from(signature) else {
        return false;
    };
    verifying_key.verify_with_context(message, b"", &parsed_sig)
}

pub extern "C" fn mldsa87_pubkey_ptr() -> usize {
    SCRATCH.with(|cell| cell.borrow_mut().pubkey.as_mut_ptr() as usize)
}

pub extern "C" fn mldsa87_signature_ptr() -> usize {
    SCRATCH.with(|cell| cell.borrow_mut().signature.as_mut_ptr() as usize)
}

pub extern "C" fn mldsa87_prepare_message(msg_len: usize) -> usize {
    if msg_len > MAX_VERIFIED_MESSAGE_BYTES {
        return 0;
    }
    SCRATCH.with(|cell| {
        let mut scratch = cell.borrow_mut();
        let alloc_len = msg_len.max(1);
        if scratch.message.len() < alloc_len {
            scratch.message.resize(alloc_len, 0);
        }
        scratch.message.as_mut_ptr() as usize
    })
}

pub extern "C" fn mldsa87_verify(msg_len: usize) -> i32 {
    if msg_len > MAX_VERIFIED_MESSAGE_BYTES {
        return 0;
    }
    SCRATCH.with(|cell| {
        let mut scratch = cell.borrow_mut();
        if scratch.message.len() < msg_len {
            return 0;
        }
        let ok = verify_mldsa87_raw(
            &scratch.pubkey,
            &scratch.message[..msg_len],
            &scratch.signature,
        );
        scratch.message[..msg_len].fill(0);
        i32::from(ok)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ml_dsa::{KeyExport as _, Keypair as _, SignatureEncoding as _, Signer as _, SigningKey};

    #[test]
    fn verifies_deterministic_seed_signature_and_rejects_tampering() {
        let seed = [0x42u8; 32];
        let sk = SigningKey::<MlDsa87>::from_seed(&seed.into());
        let vk_bytes = sk.verifying_key().to_bytes();
        let msg = b"meshrix.policy.v2\0{\"cryptoSuite\":\"pq-mldsa87-v1\",\"v\":2}";
        let sig = sk.sign(msg).to_bytes();

        assert_eq!(vk_bytes.as_slice().len(), ML_DSA_87_PUBLIC_KEY_BYTES);
        assert_eq!(sig.as_slice().len(), ML_DSA_87_SIGNATURE_BYTES);
        assert!(verify_mldsa87_raw(vk_bytes.as_slice(), msg, sig.as_slice()));

        let mut bad_msg = msg.to_vec();
        bad_msg[0] ^= 0x01;
        assert!(!verify_mldsa87_raw(
            vk_bytes.as_slice(),
            &bad_msg,
            sig.as_slice()
        ));

        let mut bad_sig = sig.as_slice().to_vec();
        bad_sig[10] ^= 0x01;
        assert!(!verify_mldsa87_raw(vk_bytes.as_slice(), msg, &bad_sig));

        let mut bad_pk = vk_bytes.as_slice().to_vec();
        bad_pk[0] ^= 0x01;
        assert!(!verify_mldsa87_raw(&bad_pk, msg, sig.as_slice()));
    }
}
