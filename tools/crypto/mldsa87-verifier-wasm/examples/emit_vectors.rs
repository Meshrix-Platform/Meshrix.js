//! Deterministic FIPS 204 `ML-DSA-87` test-vector emitter (native development tool only).
//! Reads hex-encoded `(seed_32b_hex, message_hex)` lines from stdin and prints
//! `pubkey_2592b_hex:sig_4627b_hex` lines using `ml-dsa` pure mode (`ctx = b""`, `rnd = 0^32`).

#![forbid(unsafe_code)]

use std::io::{self, BufRead};

use ml_dsa::{KeyExport as _, Keypair as _, MlDsa87, SignatureEncoding as _, Signer as _, SigningKey};

fn decode_hex(hex: &str) -> Vec<u8> {
    assert!(hex.len() % 2 == 0, "hex input must have even length");
    (0..hex.len())
        .step_by(2)
        .map(|idx| u8::from_str_radix(&hex[idx..idx + 2], 16).expect("valid hex byte"))
        .collect()
}

fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn main() {
    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let line = line.expect("stdin line");
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let (seed_hex, msg_hex) = trimmed
            .split_once(':')
            .expect("expected <seed_hex>:<message_hex>");
        let seed_vec = decode_hex(seed_hex);
        let seed: [u8; 32] = seed_vec.try_into().expect("32-byte seed");
        let msg = decode_hex(msg_hex);

        let sk = SigningKey::<MlDsa87>::from_seed(&seed.into());
        let vk_bytes = sk.verifying_key().to_bytes();
        let sig_bytes = sk.sign(&msg).to_bytes();
        assert!(meshrix_mldsa87_verifier_wasm::verify_mldsa87_raw(
            vk_bytes.as_slice(),
            &msg,
            sig_bytes.as_slice()
        ));
        println!(
            "{}:{}",
            encode_hex(vk_bytes.as_slice()),
            encode_hex(sig_bytes.as_slice())
        );
    }
}
