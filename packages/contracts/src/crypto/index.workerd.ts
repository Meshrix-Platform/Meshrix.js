// @ts-expect-error Precompiled WebAssembly module provided by the edge Worker bundler (`workerd` condition).
import wasmModule from "./mldsa87_verifier.wasm";

import {
  createBoundMlDsa87Crypto,
  type EnvelopeVerificationResult,
  type VerifyEnvelopeOptions,
  type VerifyEnvelopeSyncOptions
} from "./envelope.ts";

export * from "./envelope.ts";

const bound = createBoundMlDsa87Crypto(wasmModule as WebAssembly.Module);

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
