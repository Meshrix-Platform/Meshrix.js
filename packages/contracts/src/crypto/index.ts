import { readFileSync } from "node:fs";

import {
  createBoundMlDsa87Crypto,
  type EnvelopeVerificationResult,
  type VerifyEnvelopeOptions,
  type VerifyEnvelopeSyncOptions
} from "./envelope.ts";

export * from "./envelope.ts";

let cachedWasmModule: WebAssembly.Module | null = null;

function loadNodeWasmModule(): WebAssembly.Module {
  if (!cachedWasmModule) {
    const wasmBytes = readFileSync(new URL("./mldsa87_verifier.wasm", import.meta.url));
    cachedWasmModule = new WebAssembly.Module(wasmBytes);
  }
  return cachedWasmModule;
}

const bound = createBoundMlDsa87Crypto(loadNodeWasmModule);

export const verifyMlDsa87: (
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array
) => boolean = bound.verifyMlDsa87;

export const verifyEnvelopeSync: (
  envelope: unknown,
  options: VerifyEnvelopeSyncOptions
) => EnvelopeVerificationResult = bound.verifyEnvelopeSync;

export const verifyEnvelope: (
  envelope: unknown,
  options: VerifyEnvelopeOptions
) => Promise<EnvelopeVerificationResult> = bound.verifyEnvelope;
