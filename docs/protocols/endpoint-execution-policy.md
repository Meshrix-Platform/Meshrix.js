# Post-Quantum Multi-Signature Envelopes and Endpoint Execution Policy Contracts

> Contract sources:
> - `packages/contracts/src/crypto/` (`@meshrix/contracts/crypto`)
> - `packages/contracts/src/endpoint-policy.ts` (`@meshrix/contracts/endpoint-policy`)
> - `tools/crypto/mldsa87-verifier-wasm/` (reproducible `#![forbid(unsafe_code)]` Rust `wasm32-unknown-unknown` verifier crate)

This document specifies the implemented wire contracts for post-quantum `ML-DSA-87` multi-signature envelopes, signed multi-stage endpoint execution policies (`meshrix.policy.v2\0`), signed task dispatch envelopes (`meshrix.dispatch.v2\0`), ordered stage checkpoints and offline reconciliation, and lightweight mailbox step notifications, verdicts, and unified text patches.

## 1. Post-Quantum Multi-Signature Envelope (`@meshrix/contracts/crypto`)

### 1.1 Cryptographic Profile

- **Active suite:** `cryptoSuite: "pq-mldsa87-v1"`, requiring `alg: "ml-dsa-87"` (FIPS 204 Security Category 5, pure mode with empty context `ctx = ""`).
- **Reserved hybrid suite identifiers:** `"hybrid-mldsa87-ed25519-v1"` and `"hybrid-mldsa87-p384-v1"` are exported as reserved constants and rejected by default unless a verifier explicitly enables them alongside custom algorithm verifiers.
- **Exact wire sizes for `ml-dsa-87`:**
  - Raw public key: **`2,592` bytes**, encoded as **`3,456` characters** of canonical RFC 4648 §4 standard Base64.
  - Raw signature: **`4,627` bytes**, encoded as **`6,172` characters** of canonical RFC 4648 §4 standard Base64 ending in `==` (non-zero trailing Base64 pad bits are rejected).
  - ASN.1 DER interoperability helpers (`extractRawMlDsa87PublicKeyFromSpki`, `encodeMlDsa87PublicKeyToSpki`, `encodeMlDsa87SeedToPkcs8`) bridge `2,614`-byte SPKI DER public keys and `54`-byte PKCS#8 seed DER private keys to the raw wire format.
- **Runtime portability:** `@meshrix/contracts/crypto` executes signature verification through a zero-import safe-Rust WebAssembly module (`mldsa87_verifier.wasm`), exposing identical behavior across Node.js (`22`, `24`, `26+`) and WebAssembly edge Worker runtimes (`workerd` conditional export).

### 1.2 Canonical Signing Input

```text
signing_input = UTF-8("<domain>\0" + RFC8785_JCS(envelope_core))
```

- `<domain>\0` is a non-empty ASCII domain separator terminated by a single NUL byte (`\0`).
- `envelope_core` is the top-level JSON object with `signatures` removed (`v` and `cryptoSuite` remain inside `envelope_core` and are covered by every signature).
- `RFC8785_JCS` enforces the strict safe-integer JSON Canonicalization Scheme profile: numbers must satisfy `Number.isSafeInteger` (`-0` normalizes to `0`; floating-point numbers, `NaN`, and `Infinity` fail closed), strings must be well-formed UTF-16 without unpaired surrogates, object keys sort lexicographically by UTF-16 code units, and `parseStrictEnvelopeJson` rejects duplicate JSON object keys.

### 1.3 Envelope Structure and Verification Rules

```json
{
  "v": 2,
  "cryptoSuite": "pq-mldsa87-v1",
  "signatures": [
    {
      "alg": "ml-dsa-87",
      "keyId": "k_policy_authority_2026_01",
      "pubkey": "<3456-char standard Base64>",
      "sig": "<6172-char standard Base64>"
    }
  ]
}
```

Verification (`verifyEnvelope` / `verifyEnvelopeSync`) fails closed on every check:

1. `signatures` must contain `1..4` closed entries (`alg`, `keyId`, `pubkey`, `sig` only), with `keyId` matching `^[A-Za-z0-9][A-Za-z0-9._:-]{1,159}$` and unique `(alg, keyId)` pairs.
2. `cryptoSuite` must match `allowedCryptoSuites` (default `["pq-mldsa87-v1"]`), and `requiredAlgorithms` cannot omit any algorithm required by `cryptoSuite`.
3. Every entry in `signatures` must use a permitted algorithm and decode strictly to the exact raw key and signature byte lengths.
4. For each required algorithm, at least one signature entry must resolve a caller-pinned public key via `resolvePinnedKey({ alg, keyId })`, match the pinned key byte-for-byte in constant time (self-authenticated unpinned keys never verify), and pass `ML-DSA-87` verification over `signing_input`.
5. Total envelope size is bounded by `ENVELOPE_MAX_SERIALIZED_BYTES` (`64 KiB` default).

## 2. Multi-Stage Endpoint Execution Policy and Dispatch (`@meshrix/contracts/endpoint-policy`)

### 2.1 Signed Execution Policy (`meshrix.policy.v2\0`)

`EndpointExecutionPolicyCoreV2` defines a closed multi-stage execution policy signed under `ENDPOINT_POLICY_SIGNING_DOMAIN` (`"meshrix.policy.v2\0"`):

- Top-level core fields: `v` (`2`), `cryptoSuite` (`"pq-mldsa87-v1"`), `policyId`, `organizationId`, `pipelineId`, `issuedAt`, `expiresAt` (`expiresAt > issuedAt`), optional `repositoryScope` (`allowedRepositories`, `allowedRefPatterns`, optional `protectedRefs`), `sandboxPosture` (`osIsolation`, `stripCredentials: true`, `verifyRegistrySeal`, `gitEnvironmentScrub`), and `stages` (`1..16` entries).
- Ordered stages (`EndpointPolicyStage`): contiguous `stageSeq` (`1..N`), unique `stageId`, `kind` (`"worker" | "verifier" | "privacy-gate" | "approval-publish"`), `roleBinding` (required for `worker` and `verifier`), `sandboxMode` (`"isolated-no-push" | "readonly" | "gate-isolated" | "publish-bridge"`), `networkAccess` (`"none" | "restricted" | "candidate-push-only"`), `allowGitPush`, optional `hookRulePackId`, and optional `requiresAuditReceipt`.
- Anti-escalation invariants:
  - `worker`, `verifier`, and `privacy-gate` stages forbid `allowGitPush: true`, `publish-bridge`, and `candidate-push-only`.
  - `verifier` stages require `sandboxMode: "readonly"`.
  - `allowGitPush: true` is valid only when `kind === "approval-publish"`, `sandboxMode === "publish-bridge"`, and `requiresAuditReceipt === true`.

### 2.2 Signed Task Dispatch (`meshrix.dispatch.v2\0`)

`EndpointDispatchCoreV2` binds a task dispatch under `ENDPOINT_DISPATCH_SIGNING_DOMAIN` (`"meshrix.dispatch.v2\0"`) to a pinned policy digest (`policyDigest: "sha256:<64-hex>"` computed by `computeEndpointPolicyDigest`), `dispatchId`, `taskId`, `pipelineId`, `policyId`, `organizationId`, validity window (`issuedAt < expiresAt`), optional target `endpointId`, `workspaceId`, `capabilityId`, `repository`, non-zero `baseSha`, `targetCandidateRef` (`^refs/heads/cand/...`), and JCS-safe `parameters` (`<= 32 KiB`).

### 2.3 Ordered Stage Checkpoints and Offline Reconciliation

- `assertEndpointStageCheckpoint` validates closed per-stage progress records (`pipelineId`, `taskId`, `leaseId`, `stageSeq`, `stageId`, `state`, optional non-zero `baseSha`/`headSha`/`treeSha`, optional `auditReceiptDigest`/`approvalReceiptDigest`, `recordedAt`).
- `assertEndpointPipelineReconcileRequest` validates offline-resilient reconciliation batches (`pipelineId`, `taskId`, `leaseId`, `leaseSeq`, `latestStageSeq`, optional `headSha`/`treeSha`, `checkpoints`), requiring strictly increasing `stageSeq <= latestStageSeq`, identical `(pipelineId, taskId, leaseId)` across checkpoints, and consistent `headSha` against the latest commit-bearing checkpoint.

## 3. Lightweight Workflow Step Wake and Mailbox Patch Contracts

- **`workflow.step.ready` (`assertWorkflowStepReadyEvent`, `<= 4 KiB`):** closed wake notification carrying VCS coordinates (`workflowId`, `stepId`, `repository`, `candidateRef` under `refs/heads/cand/*`, non-zero `baseSha`, `headSha`, `treeSha`, `issuedAt`) without embedding repository archives.
- **`workflow.step.submit` (`assertWorkflowStepSubmission`):** closed union accepting only:
  - `kind: "verdict"` (`<= 64 KiB`): structured verification outcome (`verdict: "pass" | "rework" | "blocked"`, `summary <= 8 KiB`, optional bounded `findings`).
  - `kind: "patch"` (`<= 128 KiB` via `assertMailboxTextPatch`): unified Git text patch encoded as `"utf8"` or `"gzip+base64"`. Both wire payload and decompressed UTF-8 output are capped at `131,072` bytes (`128 KiB`); gzip bombs, NUL/control bytes, `GIT binary patch` blocks, `Binary files ... differ` markers, `git bundle` streams, and parent-directory or `.git/` path traversals fail closed.

## Verification

```bash
npm run verify:registry
npm run test:functional:backend:contract
```
