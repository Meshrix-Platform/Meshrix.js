# Meshrix ML-DSA-87 WebAssembly Verifier Crate

Deterministic, `#![forbid(unsafe_code)]` Rust crate compiling FIPS 204 `ML-DSA-87` signature verification (`ml-dsa` `0.1.1`, pure mode with empty context `ctx = b""`) to a zero-import `wasm32-unknown-unknown` module for `@meshrix/contracts/crypto`.

## Boundary

- **Verify-only:** accepts raw `2,592`-byte `ML-DSA-87` public keys, raw `4,627`-byte `ML-DSA-87` signatures, and bounded UTF-8/binary messages (`<= 256 KiB`). No key generation, private-key handling, or host RNG imports are included in the WebAssembly binary.
- **Reproducible build:** rebuild and verify the committed artifact (`packages/contracts/src/crypto/mldsa87_verifier.wasm`) via:

```bash
node --conditions=source tools/generators/build-mldsa87-verifier-wasm.ts
node --conditions=source tools/generators/build-mldsa87-verifier-wasm.ts --check
```
