import crypto from "node:crypto";
import zlib from "node:zlib";

import { describe, expect, it } from "vitest";

import {
  PQ_CRYPTO_SUITE_MLDSA87_V1,
  SIGNATURE_ALG_ML_DSA_87,
  encodeEnvelopeSigningInput,
  encodeMlDsa87SeedToPkcs8,
  encodeStandardBase64,
  extractRawMlDsa87PublicKeyFromSpki
} from "@meshrix/contracts/crypto";
import {
  ENDPOINT_DISPATCH_SIGNING_DOMAIN,
  ENDPOINT_POLICY_SIGNING_DOMAIN,
  WORKFLOW_MAILBOX_PATCH_MAX_BYTES,
  assertEndpointDispatchCore,
  assertEndpointExecutionPolicyCore,
  assertEndpointPipelineReconcileRequest,
  assertEndpointStageCheckpoint,
  assertMailboxTextPatch,
  assertWorkflowStepReadyEvent,
  assertWorkflowStepSubmission,
  computeEndpointPolicyDigest,
  verifySignedEndpointDispatch,
  verifySignedEndpointDispatchSync,
  verifySignedEndpointExecutionPolicy,
  verifySignedEndpointExecutionPolicySync,
  type EndpointDispatchCoreV2,
  type EndpointExecutionPolicyCoreV2
} from "@meshrix/contracts/endpoint-policy";

function createTestAuthority(label: string, keyId: string) {
  const seed = new Uint8Array(crypto.createHash("sha256").update(label, "utf8").digest());
  const privateKey = crypto.createPrivateKey({
    key: Buffer.from(encodeMlDsa87SeedToPkcs8(seed)),
    format: "der",
    type: "pkcs8"
  });
  const publicKey = crypto.createPublicKey(privateKey);
  const rawPublicKey = extractRawMlDsa87PublicKeyFromSpki(
    new Uint8Array(publicKey.export({ format: "der", type: "spki" }))
  );
  const publicKeyBase64 = encodeStandardBase64(rawPublicKey);
  return {
    keyId,
    rawPublicKey,
    publicKeyBase64,
    sign<T extends Record<string, unknown>>(domain: string, core: T) {
      const { signingInput } = encodeEnvelopeSigningInput(domain, core, {
        stripSignatures: false
      });
      const sigBytes = new Uint8Array(crypto.sign(null, signingInput, privateKey));
      return {
        ...core,
        signatures: [
          {
            alg: SIGNATURE_ALG_ML_DSA_87,
            keyId,
            pubkey: publicKeyBase64,
            sig: encodeStandardBase64(sigBytes)
          }
        ]
      };
    }
  };
}

const VALID_POLICY_CORE: EndpointExecutionPolicyCoreV2 = {
  v: 2,
  cryptoSuite: PQ_CRYPTO_SUITE_MLDSA87_V1,
  policyId: "pol_pipeline_2026_001",
  organizationId: "org_engineering",
  pipelineId: "pipe_candidate_001",
  issuedAt: 1797746400000,
  expiresAt: 1797750000000,
  repositoryScope: {
    allowedRepositories: ["Meshrix-Platform/Meshrix.js"],
    allowedRefPatterns: ["refs/heads/cand/*"],
    protectedRefs: ["main", "nightly", "release", "refs/tags/*"]
  },
  sandboxPosture: {
    osIsolation: "required",
    stripCredentials: true,
    verifyRegistrySeal: true,
    gitEnvironmentScrub: true
  },
  stages: [
    {
      stageSeq: 1,
      stageId: "worker",
      kind: "worker",
      roleBinding: "role.worker.isolated",
      sandboxMode: "isolated-no-push",
      networkAccess: "none",
      allowGitPush: false,
      hookRulePackId: "hooks.no-direct-push"
    },
    {
      stageSeq: 2,
      stageId: "local-verifier",
      kind: "verifier",
      roleBinding: "role.verifier.readonly",
      sandboxMode: "readonly",
      networkAccess: "none",
      allowGitPush: false
    },
    {
      stageSeq: 3,
      stageId: "local-privacy-gate",
      kind: "privacy-gate",
      sandboxMode: "gate-isolated",
      networkAccess: "none",
      allowGitPush: false
    },
    {
      stageSeq: 4,
      stageId: "candidate-publish",
      kind: "approval-publish",
      sandboxMode: "publish-bridge",
      networkAccess: "candidate-push-only",
      allowGitPush: true,
      requiresAuditReceipt: true
    }
  ]
};

describe("signed multi-stage endpoint execution policy, dispatch, reconcile, and mailbox patch contracts", () => {
  const authority = createTestAuthority("policy-authority-test-seed", "k_policy_root_01");

  it("verifies a signed 4-stage meshrix.policy.v2 envelope and computes deterministic policyDigest", async () => {
    const signedPolicy = authority.sign(ENDPOINT_POLICY_SIGNING_DOMAIN, VALID_POLICY_CORE);
    const syncRes = verifySignedEndpointExecutionPolicySync(signedPolicy, {
      verifyAtMs: 1797747000000,
      resolvePinnedKey: ({ keyId }) => (keyId === authority.keyId ? authority.rawPublicKey : null)
    });
    expect(syncRes.ok).toBe(true);
    if (syncRes.ok) {
      expect(syncRes.payload.stages).toHaveLength(4);
      expect(syncRes.payload.sandboxPosture.stripCredentials).toBe(true);
    }

    const asyncRes = await verifySignedEndpointExecutionPolicy(signedPolicy, {
      verifyAtMs: 1797747000000,
      resolvePinnedKey: async ({ keyId }) =>
        keyId === authority.keyId ? authority.publicKeyBase64 : null
    });
    expect(asyncRes.ok).toBe(true);

    const digestFromSigned = await computeEndpointPolicyDigest(signedPolicy);
    const digestFromCore = await computeEndpointPolicyDigest(VALID_POLICY_CORE);
    expect(digestFromSigned).toBe(digestFromCore);
    expect(digestFromSigned).toMatch(/^sha256:[0-9a-f]{64}$/u);

    // Expired or not-yet-valid window fails closed
    expect(
      verifySignedEndpointExecutionPolicySync(signedPolicy, {
        verifyAtMs: 1797750000001,
        resolvePinnedKey: () => authority.rawPublicKey
      })
    ).toMatchObject({ ok: false, code: "endpoint_policy_expired_or_not_yet_valid" });
  });

  it("rejects privilege-escalating stage postures, non-contiguous stageSeq, and unknown policy fields", () => {
    // Worker stage attempting allowGitPush: true -> rejected
    expect(() =>
      assertEndpointExecutionPolicyCore({
        ...VALID_POLICY_CORE,
        stages: [
          {
            ...VALID_POLICY_CORE.stages[0]!,
            allowGitPush: true
          }
        ]
      })
    ).toThrow(/must never permit allowGitPush/u);

    // Verifier stage not using readonly sandboxMode -> rejected
    expect(() =>
      assertEndpointExecutionPolicyCore({
        ...VALID_POLICY_CORE,
        stages: [
          {
            ...VALID_POLICY_CORE.stages[1]!,
            stageSeq: 1,
            sandboxMode: "isolated-no-push"
          }
        ]
      })
    ).toThrow(/readonly sandboxMode/u);

    // approval-publish with allowGitPush: true but missing requiresAuditReceipt: true -> rejected
    expect(() =>
      assertEndpointExecutionPolicyCore({
        ...VALID_POLICY_CORE,
        stages: [
          {
            stageSeq: 1,
            stageId: "publish",
            kind: "approval-publish",
            sandboxMode: "publish-bridge",
            networkAccess: "candidate-push-only",
            allowGitPush: true,
            requiresAuditReceipt: false
          }
        ]
      })
    ).toThrow(/requiresAuditReceipt=true/u);

    // stripCredentials: false -> rejected
    expect(() =>
      assertEndpointExecutionPolicyCore({
        ...VALID_POLICY_CORE,
        sandboxPosture: {
          ...VALID_POLICY_CORE.sandboxPosture,
          stripCredentials: false
        }
      })
    ).toThrow(/stripCredentials must be true/u);

    // Non-contiguous stageSeq [1, 3] -> rejected
    expect(() =>
      assertEndpointExecutionPolicyCore({
        ...VALID_POLICY_CORE,
        stages: [
          VALID_POLICY_CORE.stages[0]!,
          { ...VALID_POLICY_CORE.stages[1]!, stageSeq: 3 }
        ]
      })
    ).toThrow(/contiguous starting at 1/u);

    // Unknown field on policy core -> rejected
    expect(() =>
      assertEndpointExecutionPolicyCore({
        ...VALID_POLICY_CORE,
        extra: "forbidden"
      })
    ).toThrow(/Unknown field/u);
  });

  it("verifies signed meshrix.dispatch.v2 envelopes bound to policyDigest and rejects unsafe refs", async () => {
    const policyDigest = await computeEndpointPolicyDigest(VALID_POLICY_CORE);
    const dispatchCore: EndpointDispatchCoreV2 = {
      v: 2,
      cryptoSuite: PQ_CRYPTO_SUITE_MLDSA87_V1,
      dispatchId: "disp_2026_0001",
      taskId: "mtask_28ee5adb2d12d451a6fadb1a4f254b590f852d33bc5765e96841ed1d424d7bae",
      pipelineId: VALID_POLICY_CORE.pipelineId,
      policyId: VALID_POLICY_CORE.policyId,
      policyDigest,
      organizationId: VALID_POLICY_CORE.organizationId,
      endpointId: "ep_workstation_01",
      workspaceId: "ws_meshrix_js",
      capabilityId: "agent.pipeline.run",
      repository: "Meshrix-Platform/Meshrix.js",
      baseSha: "91fce20a1b2c3d4e5f60718293a4b5c6d7e8f901",
      targetCandidateRef: "refs/heads/cand/task-0001",
      parameters: { dryRun: false, maxTurns: 12 },
      issuedAt: 1797746410000,
      expiresAt: 1797750010000
    };

    const signedDispatch = authority.sign(ENDPOINT_DISPATCH_SIGNING_DOMAIN, dispatchCore);
    const okSync = verifySignedEndpointDispatchSync(signedDispatch, {
      verifyAtMs: 1797746500000,
      expectedPolicyDigest: policyDigest,
      resolvePinnedKey: ({ keyId }) => (keyId === authority.keyId ? authority.rawPublicKey : null)
    });
    expect(okSync.ok).toBe(true);

    const okAsync = await verifySignedEndpointDispatch(signedDispatch, {
      verifyAtMs: 1797746500000,
      expectedPolicyDigest: policyDigest,
      resolvePinnedKey: async () => authority.publicKeyBase64
    });
    expect(okAsync.ok).toBe(true);

    // Mismatched policyDigest fails closed
    expect(
      verifySignedEndpointDispatchSync(signedDispatch, {
        expectedPolicyDigest: `sha256:${"f".repeat(64)}`,
        resolvePinnedKey: () => authority.rawPublicKey
      })
    ).toMatchObject({ ok: false, code: "endpoint_dispatch_policy_digest_mismatch" });

    // Protected branch targetCandidateRef or all-zero baseSha fails closed
    expect(() =>
      assertEndpointDispatchCore({
        ...dispatchCore,
        targetCandidateRef: "refs/heads/nightly"
      })
    ).toThrow(/targetCandidateRef/u);

    expect(() =>
      assertEndpointDispatchCore({
        ...dispatchCore,
        targetCandidateRef: "refs/heads/cand/../main"
      })
    ).toThrow(/targetCandidateRef/u);

    expect(() =>
      assertEndpointDispatchCore({
        ...dispatchCore,
        targetCandidateRef: "refs/heads/cand/a..b"
      })
    ).toThrow(/safe Git reference/u);

    expect(() =>
      assertEndpointDispatchCore({
        ...dispatchCore,
        targetCandidateRef: "refs/heads/cand/task.lock"
      })
    ).toThrow(/safe Git reference/u);

    expect(() =>
      assertEndpointDispatchCore({
        ...dispatchCore,
        baseSha: "0".repeat(40)
      })
    ).toThrow(/baseSha/u);
  });

  it("validates ordered stage checkpoints and offline pipeline reconcile invariants", () => {
    const cp1 = assertEndpointStageCheckpoint({
      pipelineId: "pipe_candidate_001",
      taskId: "mtask_0001",
      leaseId: "lease_abcdef1234",
      stageSeq: 1,
      stageId: "worker",
      state: "succeeded",
      baseSha: "1".repeat(40),
      headSha: "2".repeat(40),
      treeSha: "3".repeat(40),
      recordedAt: 1797746450000
    });
    const cp3 = assertEndpointStageCheckpoint({
      pipelineId: "pipe_candidate_001",
      taskId: "mtask_0001",
      leaseId: "lease_abcdef1234",
      stageSeq: 3,
      stageId: "local-privacy-gate",
      state: "succeeded",
      baseSha: "1".repeat(40),
      headSha: "2".repeat(40),
      treeSha: "3".repeat(40),
      auditReceiptDigest: `sha256:${"a".repeat(64)}`,
      recordedAt: 1797746460000
    });

    const reconciled = assertEndpointPipelineReconcileRequest({
      pipelineId: "pipe_candidate_001",
      taskId: "mtask_0001",
      leaseId: "lease_abcdef1234",
      leaseSeq: 4,
      latestStageSeq: 3,
      headSha: "2".repeat(40),
      treeSha: "3".repeat(40),
      checkpoints: [cp1, cp3]
    });
    expect(reconciled.checkpoints).toHaveLength(2);

    // Out-of-order checkpoints fail closed
    expect(() =>
      assertEndpointPipelineReconcileRequest({
        pipelineId: "pipe_candidate_001",
        taskId: "mtask_0001",
        leaseId: "lease_abcdef1234",
        leaseSeq: 4,
        latestStageSeq: 3,
        checkpoints: [cp3, cp1]
      })
    ).toThrow(/strictly increasing/u);

    // Conflicting headSha fails closed
    expect(() =>
      assertEndpointPipelineReconcileRequest({
        pipelineId: "pipe_candidate_001",
        taskId: "mtask_0001",
        leaseId: "lease_abcdef1234",
        leaseSeq: 4,
        latestStageSeq: 3,
        headSha: "9".repeat(40),
        checkpoints: [cp1, cp3]
      })
    ).toThrow(/headSha disagrees/u);
  });

  it("validates lightweight workflow.step.ready events, verdict submissions, and <= 128 KiB unified text patches while rejecting binary blobs, git bundles, zip bombs, and path traversal", () => {
    const ready = assertWorkflowStepReadyEvent({
      kind: "workflow.step.ready",
      workflowId: "wf_public_verify_01",
      stepId: "step_linux_check",
      repository: "Meshrix-Platform/Meshrix.js",
      candidateRef: "refs/heads/cand/task-0042",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      treeSha: "c".repeat(40),
      issuedAt: 1797746500000
    });
    expect(ready.kind).toBe("workflow.step.ready");

    const verdict = assertWorkflowStepSubmission({
      kind: "verdict",
      workflowId: "wf_public_verify_01",
      stepId: "step_linux_check",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      verdict: "rework",
      summary: "Linux x86_64 test uncovered one deterministic path-separator mismatch.",
      findings: [
        {
          code: "posix_path_assumption",
          severity: "blocking",
          message: "Use path.posix.join for archive paths.",
          file: "packages/contracts/src/sample.ts",
          line: 42
        }
      ],
      submittedAt: 1797746600000
    });
    expect(verdict.kind).toBe("verdict");

    const validDiff = [
      "From 1111111111111111111111111111111111111111 Mon Sep 17 00:00:00 2001",
      "Subject: [PATCH] fix portable archive path",
      "",
      "diff --git a/packages/contracts/src/sample.ts b/packages/contracts/src/sample.ts",
      "index 1111111..2222222 100644",
      "--- a/packages/contracts/src/sample.ts",
      "+++ b/packages/contracts/src/sample.ts",
      "@@ -1,2 +1,2 @@",
      '-export const sep = "\\\\";',
      '+export const sep = "/";',
      ""
    ].join("\n");

    const utf8Patch = assertMailboxTextPatch({
      encoding: "utf8",
      patch: validDiff,
      baseSha: "a".repeat(40)
    });
    expect(utf8Patch.touchedPaths).toEqual(["packages/contracts/src/sample.ts"]);

    const gzipPatchBase64 = encodeStandardBase64(
      new Uint8Array(zlib.gzipSync(Buffer.from(validDiff, "utf8")))
    );
    const patchSubmission = assertWorkflowStepSubmission({
      kind: "patch",
      workflowId: "wf_public_verify_01",
      stepId: "step_draft_patch",
      baseSha: "a".repeat(40),
      encoding: "gzip+base64",
      patch: gzipPatchBase64,
      summary: "Portable path fix for Linux runner",
      submittedAt: 1797746650000
    });
    expect(patchSubmission.kind).toBe("patch");

    // 1. Oversized UTF-8 patch (> 128 KiB) -> rejected!
    const hugeDiff = `${validDiff}+${"x".repeat(WORKFLOW_MAILBOX_PATCH_MAX_BYTES)}\n`;
    expect(() =>
      assertMailboxTextPatch({
        encoding: "utf8",
        patch: hugeDiff,
        baseSha: "a".repeat(40)
      })
    ).toThrow(/128 KiB/u);

    // 2. Gzip decompression bomb (small compressed wire bytes -> > 128 KiB uncompressed) -> rejected!
    const bombBase64 = encodeStandardBase64(
      new Uint8Array(zlib.gzipSync(Buffer.from(hugeDiff, "utf8")))
    );
    expect(Buffer.byteLength(bombBase64, "utf8")).toBeLessThan(4096);
    expect(() =>
      assertMailboxTextPatch({
        encoding: "gzip+base64",
        patch: bombBase64,
        baseSha: "a".repeat(40)
      })
    ).toThrow(/128 KiB/u);

    // 3. Binary git patch & Binary files differ (both raw and gzipped) -> rejected!
    const binaryGitPatch = [
      "diff --git a/assets/icon.png b/assets/icon.png",
      "GIT binary patch",
      "literal 12",
      "TcmZQzU|?i000000000000000",
      ""
    ].join("\n");
    expect(() =>
      assertMailboxTextPatch({
        encoding: "utf8",
        patch: binaryGitPatch,
        baseSha: "a".repeat(40)
      })
    ).toThrow(/Binary git patches/u);

    expect(() =>
      assertMailboxTextPatch({
        encoding: "gzip+base64",
        patch: encodeStandardBase64(
          new Uint8Array(zlib.gzipSync(Buffer.from(binaryGitPatch, "utf8")))
        ),
        baseSha: "a".repeat(40)
      })
    ).toThrow(/Binary git patches/u);

    // 4. Git bundle archive -> rejected!
    expect(() =>
      assertMailboxTextPatch({
        encoding: "utf8",
        patch: "# v2 git bundle\n1111111111111111111111111111111111111111 refs/heads/cand/x\n\n",
        baseSha: "a".repeat(40)
      })
    ).toThrow(/Git bundle archives are forbidden/u);

    // 5. NUL byte inside patch -> rejected!
    expect(() =>
      assertMailboxTextPatch({
        encoding: "utf8",
        patch: `${validDiff}\0`,
        baseSha: "a".repeat(40)
      })
    ).toThrow(/Binary control bytes/u);

    // 6. Path traversal or .git hook overwrite in diff header -> rejected!
    const traversalDiff = [
      "diff --git a/../../etc/passwd b/../../etc/passwd",
      "--- a/../../etc/passwd",
      "+++ b/../../etc/passwd",
      "@@ -1 +1 @@",
      "-a",
      "+b"
    ].join("\n");
    expect(() =>
      assertMailboxTextPatch({
        encoding: "utf8",
        patch: traversalDiff,
        baseSha: "a".repeat(40)
      })
    ).toThrow(/traverse parent directories/u);

    const dotGitDiff = [
      "diff --git a/.git/hooks/post-checkout b/.git/hooks/post-checkout",
      "--- /dev/null",
      "+++ b/.git/hooks/post-checkout",
      "@@ -0,0 +1 @@",
      "+#!/bin/sh"
    ].join("\n");
    expect(() =>
      assertMailboxTextPatch({
        encoding: "utf8",
        patch: dotGitDiff,
        baseSha: "a".repeat(40)
      })
    ).toThrow(/\.git metadata/u);

    // 7. Disallowed shard/bundle submission kind -> rejected!
    expect(() =>
      assertWorkflowStepSubmission({
        kind: "bundle-shard",
        workflowId: "wf_1",
        stepId: "s_1"
      })
    ).toThrow(/verdict or patch/u);
  });
});
