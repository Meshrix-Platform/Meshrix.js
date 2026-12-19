/**
 * Signed multi-stage endpoint execution policy (`meshrix.policy.v2\0`),
 * signed task dispatch envelope (`meshrix.dispatch.v2\0`), ordered stage
 * checkpoint / offline reconcile contracts, and lightweight mailbox verdict
 * and unified text-patch (`<= 128 KiB`) step contracts.
 *
 * All schemas are closed (`additionalProperties: false` semantics): unknown
 * fields, oversized payloads, binary patch blobs, and git bundle payloads fail
 * closed.
 */

import { gunzipSync } from "node:zlib";

import {
  ENVELOPE_VERSION_V2,
  PQ_CRYPTO_SUITE_MLDSA87_V1,
  decodeStrictStandardBase64,
  extractEnvelopeCore,
  jcsCanonicalize,
  verifyEnvelope,
  verifyEnvelopeSync,
  type ActiveCryptoSuiteId,
  type EnvelopeSignatureEntry,
  type VerifyEnvelopeOptions,
  type VerifyEnvelopeSyncOptions,
  type VerifiedSignatureMatch
} from "@meshrix/contracts/crypto";
import {
  MANAGED_CAPABILITY_ID_PATTERN,
  MANAGED_ENDPOINT_ID_PATTERN,
  MANAGED_LEASE_ID_PATTERN,
  MANAGED_WORKSPACE_ID_PATTERN,
  type ManagedJson
} from "./managed-endpoints.ts";

export const ENDPOINT_POLICY_PROTOCOL = "meshrix.endpoint-policy/2" as const;
export const ENDPOINT_POLICY_SIGNING_DOMAIN = "meshrix.policy.v2\0" as const;
export const ENDPOINT_DISPATCH_SIGNING_DOMAIN = "meshrix.dispatch.v2\0" as const;

export const ENDPOINT_POLICY_MAX_BYTES = 64 * 1024;
export const ENDPOINT_DISPATCH_MAX_BYTES = 64 * 1024;
export const ENDPOINT_DISPATCH_PARAMETERS_MAX_BYTES = 32 * 1024;
export const ENDPOINT_POLICY_MAX_STAGES = 16;

export const WORKFLOW_STEP_READY_MAX_BYTES = 4 * 1024;
export const WORKFLOW_STEP_VERDICT_MAX_BYTES = 64 * 1024;
export const WORKFLOW_STEP_SUMMARY_MAX_BYTES = 8 * 1024;
export const WORKFLOW_STEP_MAX_FINDINGS = 128;
export const WORKFLOW_MAILBOX_PATCH_MAX_BYTES = 128 * 1024;

export const ENDPOINT_POLICY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{3,127}$/u;
export const ENDPOINT_STAGE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
export const ENDPOINT_ROLE_BINDING_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;
export const ENDPOINT_HOOK_RULE_PACK_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
export const REPOSITORY_SLUG_PATTERN =
  /^(?!\.\.?\/)(?!.*\/\.\.?(?:\/|$))[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;
export const GIT_OBJECT_SHA_PATTERN = /^(?!0+$)(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
export const SHA256_DIGEST_REF_PATTERN = /^sha256:[0-9a-f]{64}$/u;
export const CANDIDATE_BRANCH_REF_PATTERN =
  /^refs\/heads\/cand\/[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u;
export const ALLOWED_REF_GLOB_PATTERN = /^refs\/heads\/[A-Za-z0-9._/*-]{1,160}$/u;
export const PROTECTED_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/*-]{0,159}$/u;

export type EndpointStageKind =
  | "worker"
  | "verifier"
  | "privacy-gate"
  | "approval-publish";

export type EndpointStageSandboxMode =
  | "isolated-no-push"
  | "readonly"
  | "gate-isolated"
  | "publish-bridge";

export type EndpointStageNetworkAccess =
  | "none"
  | "restricted"
  | "candidate-push-only";

export interface EndpointRepositoryScope {
  readonly allowedRepositories: readonly string[];
  readonly allowedRefPatterns: readonly string[];
  readonly protectedRefs?: readonly string[];
}

export interface EndpointSandboxPosture {
  readonly osIsolation: "required" | "preferred";
  readonly stripCredentials: true;
  readonly verifyRegistrySeal: boolean;
  readonly gitEnvironmentScrub: boolean;
}

export interface EndpointPolicyStage {
  readonly stageSeq: number;
  readonly stageId: string;
  readonly kind: EndpointStageKind;
  readonly roleBinding?: string;
  readonly sandboxMode: EndpointStageSandboxMode;
  readonly networkAccess: EndpointStageNetworkAccess;
  readonly allowGitPush: boolean;
  readonly hookRulePackId?: string;
  readonly requiresAuditReceipt?: boolean;
}

export interface EndpointExecutionPolicyCoreV2 {
  readonly v: typeof ENVELOPE_VERSION_V2;
  readonly cryptoSuite: ActiveCryptoSuiteId;
  readonly policyId: string;
  readonly organizationId: string;
  readonly pipelineId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly repositoryScope?: EndpointRepositoryScope;
  readonly sandboxPosture: EndpointSandboxPosture;
  readonly stages: readonly EndpointPolicyStage[];
}

export interface SignedEndpointExecutionPolicyV2 extends EndpointExecutionPolicyCoreV2 {
  readonly signatures: readonly EnvelopeSignatureEntry[];
}

export interface EndpointDispatchCoreV2 {
  readonly v: typeof ENVELOPE_VERSION_V2;
  readonly cryptoSuite: ActiveCryptoSuiteId;
  readonly dispatchId: string;
  readonly taskId: string;
  readonly pipelineId: string;
  readonly policyId: string;
  readonly policyDigest: string;
  readonly organizationId: string;
  readonly endpointId?: string;
  readonly workspaceId?: string;
  readonly capabilityId?: string;
  readonly repository?: string;
  readonly baseSha?: string;
  readonly targetCandidateRef?: string;
  readonly parameters?: ManagedJson;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface SignedEndpointDispatchV2 extends EndpointDispatchCoreV2 {
  readonly signatures: readonly EnvelopeSignatureEntry[];
}

export type EndpointStageExecutionState =
  | "running"
  | "succeeded"
  | "failed"
  | "blocked"
  | "cancelled";

export interface EndpointStageCheckpoint {
  readonly pipelineId: string;
  readonly taskId: string;
  readonly leaseId: string;
  readonly stageSeq: number;
  readonly stageId: string;
  readonly state: EndpointStageExecutionState;
  readonly baseSha?: string;
  readonly headSha?: string;
  readonly treeSha?: string;
  readonly auditReceiptDigest?: string;
  readonly approvalReceiptDigest?: string;
  readonly recordedAt: number;
}

export interface EndpointPipelineReconcileRequest {
  readonly pipelineId: string;
  readonly taskId: string;
  readonly leaseId: string;
  readonly leaseSeq: number;
  readonly latestStageSeq: number;
  readonly headSha?: string;
  readonly treeSha?: string;
  readonly checkpoints: readonly EndpointStageCheckpoint[];
}

export interface WorkflowStepReadyEvent {
  readonly kind: "workflow.step.ready";
  readonly workflowId: string;
  readonly stepId: string;
  readonly repository: string;
  readonly candidateRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly treeSha: string;
  readonly issuedAt: number;
}

export interface WorkflowVerdictFinding {
  readonly code: string;
  readonly severity: "blocking" | "advisory";
  readonly message: string;
  readonly file?: string;
  readonly line?: number;
}

export interface WorkflowStepVerdictSubmission {
  readonly kind: "verdict";
  readonly workflowId: string;
  readonly stepId: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly verdict: "pass" | "rework" | "blocked";
  readonly summary: string;
  readonly findings?: readonly WorkflowVerdictFinding[];
  readonly submittedAt: number;
}

export type MailboxPatchEncoding = "utf8" | "gzip+base64";

export interface MailboxTextPatchInput {
  readonly encoding: MailboxPatchEncoding;
  readonly patch: string;
  readonly baseSha: string;
}

export interface ValidatedMailboxTextPatch {
  readonly encoding: MailboxPatchEncoding;
  readonly patch: string;
  readonly baseSha: string;
  readonly uncompressedPatchText: string;
  readonly wireBytes: number;
  readonly uncompressedBytes: number;
  readonly touchedPaths: readonly string[];
}

export interface WorkflowStepPatchSubmission {
  readonly kind: "patch";
  readonly workflowId: string;
  readonly stepId: string;
  readonly baseSha: string;
  readonly encoding: MailboxPatchEncoding;
  readonly patch: string;
  readonly summary?: string;
  readonly submittedAt: number;
}

export type WorkflowStepSubmission =
  | WorkflowStepVerdictSubmission
  | WorkflowStepPatchSubmission;

export type VerifiedPolicyResult<TCore> =
  | {
      readonly ok: true;
      readonly payload: TCore;
      readonly canonicalCoreJson: string;
      readonly verifiedSignatures: readonly VerifiedSignatureMatch[];
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly reason: string;
    };

export interface VerifyPolicyEnvelopeSyncOptions
  extends Omit<VerifyEnvelopeSyncOptions, "domain" | "allowedCoreKeys"> {
  readonly verifyAtMs?: number;
}

export interface VerifyPolicyEnvelopeOptions
  extends Omit<VerifyEnvelopeOptions, "domain" | "allowedCoreKeys"> {
  readonly verifyAtMs?: number;
}

export interface VerifyDispatchEnvelopeSyncOptions extends VerifyPolicyEnvelopeSyncOptions {
  readonly expectedPolicyDigest?: string;
}

export interface VerifyDispatchEnvelopeOptions extends VerifyPolicyEnvelopeOptions {
  readonly expectedPolicyDigest?: string;
}

const textEncoder = new TextEncoder();
const fatalUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

export class EndpointPolicyContractError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string) {
    super(message);
    this.name = "EndpointPolicyContractError";
    this.code = code;
    this.statusCode = 400;
  }
}

function fail(code: string, message: string): never {
  throw new EndpointPolicyContractError(code, message);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertExactKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  code: string,
  context: string
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) {
      fail(code, `Unknown field in ${context}: ${key}`);
    }
  }
}

function assertRequiredString(
  value: unknown,
  field: string,
  code: string,
  options: { readonly max?: number; readonly pattern?: RegExp } = {}
): string {
  if (typeof value !== "string" || value.length === 0) {
    fail(code, `Field ${field} must be a non-empty string.`);
  }
  const max = options.max ?? 160;
  if (value.length > max) {
    fail(code, `Field ${field} exceeds maximum length.`);
  }
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    fail(code, `Field ${field} contains control characters.`);
  }
  if (options.pattern && !options.pattern.test(value)) {
    fail(code, `Field ${field} does not match contract format.`);
  }
  return value;
}

function assertOptionalString(
  value: unknown,
  field: string,
  code: string,
  options: { readonly max?: number; readonly pattern?: RegExp } = {}
): string | undefined {
  if (value === undefined) return undefined;
  return assertRequiredString(value, field, code, options);
}

function assertSafeInteger(
  value: unknown,
  field: string,
  code: string,
  options: { readonly min?: number; readonly max?: number } = {}
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    fail(code, `Field ${field} must be a safe integer.`);
  }
  const min = options.min ?? 0;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (value < min || value > max) {
    fail(code, `Field ${field} is outside allowed bounds.`);
  }
  return value;
}

function assertUniqueStringArray(
  value: unknown,
  field: string,
  code: string,
  options: { readonly minItems: number; readonly maxItems: number; readonly pattern: RegExp }
): readonly string[] {
  if (!Array.isArray(value)) {
    fail(code, `Field ${field} must be an array.`);
  }
  if (value.length < options.minItems || value.length > options.maxItems) {
    fail(code, `Field ${field} item count is out of bounds.`);
  }
  const items = value.map((entry) =>
    assertRequiredString(entry, field, code, { max: 200, pattern: options.pattern })
  );
  if (new Set(items).size !== items.length) {
    fail(code, `Field ${field} must not contain duplicate entries.`);
  }
  return Object.freeze(items);
}

function assertSafeGitRefPath(ref: string, field: string, code: string): void {
  if (
    ref.includes("..") ||
    ref.includes("//") ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.endsWith(".lock") ||
    ref.includes("@{") ||
    /[\s~^:?*[\\]/u.test(ref)
  ) {
    fail(code, `Field ${field} is not a safe Git reference.`);
  }
}

function assertCandidateRef(value: unknown, field: string, code: string): string {
  const ref = assertRequiredString(value, field, code, {
    max: 160,
    pattern: CANDIDATE_BRANCH_REF_PATTERN
  });
  assertSafeGitRefPath(ref, field, code);
  return ref;
}

export const ENDPOINT_POLICY_CORE_KEYS: readonly string[] = Object.freeze([
  "v",
  "cryptoSuite",
  "policyId",
  "organizationId",
  "pipelineId",
  "issuedAt",
  "expiresAt",
  "repositoryScope",
  "sandboxPosture",
  "stages"
]);

const REPOSITORY_SCOPE_KEYS = Object.freeze([
  "allowedRepositories",
  "allowedRefPatterns",
  "protectedRefs"
]);

const SANDBOX_POSTURE_KEYS = Object.freeze([
  "osIsolation",
  "stripCredentials",
  "verifyRegistrySeal",
  "gitEnvironmentScrub"
]);

const POLICY_STAGE_KEYS = Object.freeze([
  "stageSeq",
  "stageId",
  "kind",
  "roleBinding",
  "sandboxMode",
  "networkAccess",
  "allowGitPush",
  "hookRulePackId",
  "requiresAuditReceipt"
]);

const VALID_STAGE_KINDS = new Set<EndpointStageKind>([
  "worker",
  "verifier",
  "privacy-gate",
  "approval-publish"
]);

const VALID_SANDBOX_MODES = new Set<EndpointStageSandboxMode>([
  "isolated-no-push",
  "readonly",
  "gate-isolated",
  "publish-bridge"
]);

const VALID_NETWORK_ACCESS = new Set<EndpointStageNetworkAccess>([
  "none",
  "restricted",
  "candidate-push-only"
]);

function assertRepositoryScope(value: unknown, code: string): EndpointRepositoryScope {
  if (!isPlainRecord(value)) {
    fail(code, "repositoryScope must be an object.");
  }
  assertExactKeys(value, REPOSITORY_SCOPE_KEYS, code, "repositoryScope");
  const allowedRepositories = assertUniqueStringArray(
    value.allowedRepositories,
    "repositoryScope.allowedRepositories",
    code,
    { minItems: 1, maxItems: 64, pattern: REPOSITORY_SLUG_PATTERN }
  );
  const allowedRefPatterns = assertUniqueStringArray(
    value.allowedRefPatterns,
    "repositoryScope.allowedRefPatterns",
    code,
    { minItems: 1, maxItems: 32, pattern: ALLOWED_REF_GLOB_PATTERN }
  );
  for (const pattern of allowedRefPatterns) {
    if (pattern.includes("..") || pattern.includes("//")) {
      fail(code, "repositoryScope.allowedRefPatterns contains unsafe path traversal.");
    }
  }
  const protectedRefs =
    value.protectedRefs === undefined
      ? undefined
      : assertUniqueStringArray(value.protectedRefs, "repositoryScope.protectedRefs", code, {
          minItems: 0,
          maxItems: 32,
          pattern: PROTECTED_REF_PATTERN
        });
  return Object.freeze({
    allowedRepositories,
    allowedRefPatterns,
    ...(protectedRefs !== undefined ? { protectedRefs } : {})
  });
}

function assertSandboxPosture(value: unknown, code: string): EndpointSandboxPosture {
  if (!isPlainRecord(value)) {
    fail(code, "sandboxPosture must be an object.");
  }
  assertExactKeys(value, SANDBOX_POSTURE_KEYS, code, "sandboxPosture");
  if (value.osIsolation !== "required" && value.osIsolation !== "preferred") {
    fail(code, "sandboxPosture.osIsolation must be required or preferred.");
  }
  if (value.stripCredentials !== true) {
    fail(code, "sandboxPosture.stripCredentials must be true.");
  }
  if (typeof value.verifyRegistrySeal !== "boolean") {
    fail(code, "sandboxPosture.verifyRegistrySeal must be a boolean.");
  }
  if (typeof value.gitEnvironmentScrub !== "boolean") {
    fail(code, "sandboxPosture.gitEnvironmentScrub must be a boolean.");
  }
  return Object.freeze({
    osIsolation: value.osIsolation,
    stripCredentials: true,
    verifyRegistrySeal: value.verifyRegistrySeal,
    gitEnvironmentScrub: value.gitEnvironmentScrub
  });
}

function assertPolicyStage(
  value: unknown,
  expectedStageSeq: number,
  code: string
): EndpointPolicyStage {
  if (!isPlainRecord(value)) {
    fail(code, "Each policy stage must be an object.");
  }
  assertExactKeys(value, POLICY_STAGE_KEYS, code, "policy stage");
  const stageSeq = assertSafeInteger(value.stageSeq, "stage.stageSeq", code, {
    min: 1,
    max: ENDPOINT_POLICY_MAX_STAGES
  });
  if (stageSeq !== expectedStageSeq) {
    fail(code, `Policy stageSeq must be contiguous starting at 1 (expected ${expectedStageSeq}).`);
  }
  const stageId = assertRequiredString(value.stageId, "stage.stageId", code, {
    max: 64,
    pattern: ENDPOINT_STAGE_ID_PATTERN
  });
  if (typeof value.kind !== "string" || !VALID_STAGE_KINDS.has(value.kind as EndpointStageKind)) {
    fail(code, "stage.kind is invalid.");
  }
  const kind = value.kind as EndpointStageKind;

  const roleBinding = assertOptionalString(value.roleBinding, "stage.roleBinding", code, {
    max: 128,
    pattern: ENDPOINT_ROLE_BINDING_PATTERN
  });
  if ((kind === "worker" || kind === "verifier") && !roleBinding) {
    fail(code, `stage.roleBinding is required for ${kind} stages.`);
  }

  if (
    typeof value.sandboxMode !== "string" ||
    !VALID_SANDBOX_MODES.has(value.sandboxMode as EndpointStageSandboxMode)
  ) {
    fail(code, "stage.sandboxMode is invalid.");
  }
  const sandboxMode = value.sandboxMode as EndpointStageSandboxMode;

  if (
    typeof value.networkAccess !== "string" ||
    !VALID_NETWORK_ACCESS.has(value.networkAccess as EndpointStageNetworkAccess)
  ) {
    fail(code, "stage.networkAccess is invalid.");
  }
  const networkAccess = value.networkAccess as EndpointStageNetworkAccess;

  if (typeof value.allowGitPush !== "boolean") {
    fail(code, "stage.allowGitPush must be a boolean.");
  }
  const allowGitPush = value.allowGitPush;

  const hookRulePackId = assertOptionalString(value.hookRulePackId, "stage.hookRulePackId", code, {
    max: 128,
    pattern: ENDPOINT_HOOK_RULE_PACK_PATTERN
  });

  if (value.requiresAuditReceipt !== undefined && typeof value.requiresAuditReceipt !== "boolean") {
    fail(code, "stage.requiresAuditReceipt must be a boolean when provided.");
  }
  const requiresAuditReceipt = value.requiresAuditReceipt;

  // Enforce strict anti-escalation invariants across stage kind, sandbox, and push rights.
  if (kind === "worker" || kind === "verifier" || kind === "privacy-gate") {
    if (allowGitPush) {
      fail(code, `Stage kind ${kind} must never permit allowGitPush.`);
    }
    if (sandboxMode === "publish-bridge" || networkAccess === "candidate-push-only") {
      fail(code, `Stage kind ${kind} cannot use publish-bridge or candidate-push-only posture.`);
    }
  }
  if (kind === "verifier" && sandboxMode !== "readonly") {
    fail(code, "Verifier stage must run under readonly sandboxMode.");
  }
  if (
    (sandboxMode === "isolated-no-push" ||
      sandboxMode === "readonly" ||
      sandboxMode === "gate-isolated") &&
    allowGitPush
  ) {
    fail(code, `sandboxMode ${sandboxMode} forbids allowGitPush.`);
  }
  if (allowGitPush) {
    if (
      kind !== "approval-publish" ||
      sandboxMode !== "publish-bridge" ||
      requiresAuditReceipt !== true
    ) {
      fail(
        code,
        "allowGitPush requires kind=approval-publish, sandboxMode=publish-bridge, and requiresAuditReceipt=true."
      );
    }
  }

  return Object.freeze({
    stageSeq,
    stageId,
    kind,
    ...(roleBinding !== undefined ? { roleBinding } : {}),
    sandboxMode,
    networkAccess,
    allowGitPush,
    ...(hookRulePackId !== undefined ? { hookRulePackId } : {}),
    ...(requiresAuditReceipt !== undefined ? { requiresAuditReceipt } : {})
  });
}

/** Validates the closed core schema and invariants of an `EndpointExecutionPolicyCoreV2`. */
export function assertEndpointExecutionPolicyCore(value: unknown): EndpointExecutionPolicyCoreV2 {
  const code = "endpoint_policy_invalid";
  if (!isPlainRecord(value)) {
    fail(code, "Endpoint execution policy must be an object.");
  }
  assertExactKeys(value, ENDPOINT_POLICY_CORE_KEYS, code, "endpoint execution policy");
  if (value.v !== ENVELOPE_VERSION_V2) {
    fail(code, "Endpoint execution policy v must equal 2.");
  }
  if (value.cryptoSuite !== PQ_CRYPTO_SUITE_MLDSA87_V1) {
    fail(code, `Endpoint execution policy cryptoSuite must equal ${PQ_CRYPTO_SUITE_MLDSA87_V1}.`);
  }
  const policyId = assertRequiredString(value.policyId, "policyId", code, {
    max: 128,
    pattern: ENDPOINT_POLICY_ID_PATTERN
  });
  const organizationId = assertRequiredString(value.organizationId, "organizationId", code, {
    max: 128,
    pattern: MANAGED_ENDPOINT_ID_PATTERN
  });
  const pipelineId = assertRequiredString(value.pipelineId, "pipelineId", code, {
    max: 128,
    pattern: ENDPOINT_POLICY_ID_PATTERN
  });
  const issuedAt = assertSafeInteger(value.issuedAt, "issuedAt", code, { min: 0 });
  const expiresAt = assertSafeInteger(value.expiresAt, "expiresAt", code, { min: 1 });
  if (expiresAt <= issuedAt) {
    fail(code, "expiresAt must be strictly greater than issuedAt.");
  }

  const repositoryScope =
    value.repositoryScope === undefined ? undefined : assertRepositoryScope(value.repositoryScope, code);
  const sandboxPosture = assertSandboxPosture(value.sandboxPosture, code);

  if (
    !Array.isArray(value.stages) ||
    value.stages.length < 1 ||
    value.stages.length > ENDPOINT_POLICY_MAX_STAGES
  ) {
    fail(code, `stages must contain between 1 and ${ENDPOINT_POLICY_MAX_STAGES} ordered entries.`);
  }
  const stages = value.stages.map((entry, index) => assertPolicyStage(entry, index + 1, code));
  const stageIds = new Set(stages.map((stage) => stage.stageId));
  if (stageIds.size !== stages.length) {
    fail(code, "stages must have unique stageId identifiers.");
  }

  const canonicalBytes = textEncoder.encode(jcsCanonicalize(value)).byteLength;
  if (canonicalBytes > ENDPOINT_POLICY_MAX_BYTES) {
    fail(code, "Endpoint execution policy core exceeds maximum byte budget.");
  }

  return Object.freeze({
    v: ENVELOPE_VERSION_V2,
    cryptoSuite: PQ_CRYPTO_SUITE_MLDSA87_V1,
    policyId,
    organizationId,
    pipelineId,
    issuedAt,
    expiresAt,
    ...(repositoryScope !== undefined ? { repositoryScope } : {}),
    sandboxPosture,
    stages: Object.freeze(stages)
  });
}

/** Computes `"sha256:<hex>"` over `UTF-8(RFC8785_JCS(policy_core))` using WebCrypto SHA-256. */
export async function computeEndpointPolicyDigest(policyOrCore: unknown): Promise<string> {
  const core = assertEndpointExecutionPolicyCore(extractEnvelopeCore(policyOrCore));
  const jcsBytes = textEncoder.encode(jcsCanonicalize(core));
  const digestBuffer = await globalThis.crypto.subtle.digest("SHA-256", jcsBytes);
  const digestBytes = new Uint8Array(digestBuffer);
  let hex = "";
  for (let i = 0; i < digestBytes.byteLength; i += 1) {
    hex += digestBytes[i]!.toString(16).padStart(2, "0");
  }
  return `sha256:${hex}`;
}

function validatePolicyPostVerify(
  core: Readonly<Record<string, unknown>>,
  canonicalCoreJson: string,
  verifiedSignatures: readonly VerifiedSignatureMatch[],
  verifyAtMs: number | undefined
): VerifiedPolicyResult<EndpointExecutionPolicyCoreV2> {
  let validated: EndpointExecutionPolicyCoreV2;
  try {
    validated = assertEndpointExecutionPolicyCore(core);
  } catch (error) {
    if (error instanceof EndpointPolicyContractError) {
      return { ok: false, code: error.code, reason: error.message };
    }
    return { ok: false, code: "endpoint_policy_invalid", reason: "Policy core validation failed." };
  }
  if (verifyAtMs !== undefined) {
    if (!Number.isSafeInteger(verifyAtMs)) {
      return { ok: false, code: "verify_time_invalid", reason: "verifyAtMs must be a safe integer." };
    }
    if (verifyAtMs < validated.issuedAt || verifyAtMs > validated.expiresAt) {
      return {
        ok: false,
        code: "endpoint_policy_expired_or_not_yet_valid",
        reason: "Signed policy is outside its [issuedAt, expiresAt] validity window."
      };
    }
  }
  return Object.freeze({
    ok: true,
    payload: validated,
    canonicalCoreJson,
    verifiedSignatures
  });
}

/** Synchronously verifies a signed `meshrix.policy.v2\0` multi-stage endpoint execution policy. */
export function verifySignedEndpointExecutionPolicySync(
  envelope: unknown,
  options: VerifyPolicyEnvelopeSyncOptions
): VerifiedPolicyResult<EndpointExecutionPolicyCoreV2> {
  const verified = verifyEnvelopeSync(envelope, {
    ...options,
    domain: ENDPOINT_POLICY_SIGNING_DOMAIN,
    allowedCoreKeys: ENDPOINT_POLICY_CORE_KEYS,
    maxSerializedBytes: options.maxSerializedBytes ?? ENDPOINT_POLICY_MAX_BYTES
  });
  if (!verified.ok) return verified;
  return validatePolicyPostVerify(
    verified.core,
    verified.canonicalCoreJson,
    verified.verifiedSignatures,
    options.verifyAtMs
  );
}

/** Asynchronously verifies a signed `meshrix.policy.v2\0` multi-stage endpoint execution policy. */
export async function verifySignedEndpointExecutionPolicy(
  envelope: unknown,
  options: VerifyPolicyEnvelopeOptions
): Promise<VerifiedPolicyResult<EndpointExecutionPolicyCoreV2>> {
  const verified = await verifyEnvelope(envelope, {
    ...options,
    domain: ENDPOINT_POLICY_SIGNING_DOMAIN,
    allowedCoreKeys: ENDPOINT_POLICY_CORE_KEYS,
    maxSerializedBytes: options.maxSerializedBytes ?? ENDPOINT_POLICY_MAX_BYTES
  });
  if (!verified.ok) return verified;
  return validatePolicyPostVerify(
    verified.core,
    verified.canonicalCoreJson,
    verified.verifiedSignatures,
    options.verifyAtMs
  );
}

export const ENDPOINT_DISPATCH_CORE_KEYS: readonly string[] = Object.freeze([
  "v",
  "cryptoSuite",
  "dispatchId",
  "taskId",
  "pipelineId",
  "policyId",
  "policyDigest",
  "organizationId",
  "endpointId",
  "workspaceId",
  "capabilityId",
  "repository",
  "baseSha",
  "targetCandidateRef",
  "parameters",
  "issuedAt",
  "expiresAt"
]);

/** Validates the closed core schema of a `meshrix.dispatch.v2\0` task dispatch envelope. */
export function assertEndpointDispatchCore(value: unknown): EndpointDispatchCoreV2 {
  const code = "endpoint_dispatch_invalid";
  if (!isPlainRecord(value)) {
    fail(code, "Endpoint dispatch must be an object.");
  }
  assertExactKeys(value, ENDPOINT_DISPATCH_CORE_KEYS, code, "endpoint dispatch");
  if (value.v !== ENVELOPE_VERSION_V2) {
    fail(code, "Endpoint dispatch v must equal 2.");
  }
  if (value.cryptoSuite !== PQ_CRYPTO_SUITE_MLDSA87_V1) {
    fail(code, `Endpoint dispatch cryptoSuite must equal ${PQ_CRYPTO_SUITE_MLDSA87_V1}.`);
  }
  const dispatchId = assertRequiredString(value.dispatchId, "dispatchId", code, {
    max: 128,
    pattern: ENDPOINT_POLICY_ID_PATTERN
  });
  const taskId = assertRequiredString(value.taskId, "taskId", code, {
    max: 160,
    pattern: /^[A-Za-z0-9][A-Za-z0-9._:-]{3,159}$/u
  });
  const pipelineId = assertRequiredString(value.pipelineId, "pipelineId", code, {
    max: 128,
    pattern: ENDPOINT_POLICY_ID_PATTERN
  });
  const policyId = assertRequiredString(value.policyId, "policyId", code, {
    max: 128,
    pattern: ENDPOINT_POLICY_ID_PATTERN
  });
  const policyDigest = assertRequiredString(value.policyDigest, "policyDigest", code, {
    max: 80,
    pattern: SHA256_DIGEST_REF_PATTERN
  });
  const organizationId = assertRequiredString(value.organizationId, "organizationId", code, {
    max: 128,
    pattern: MANAGED_ENDPOINT_ID_PATTERN
  });
  const endpointId = assertOptionalString(value.endpointId, "endpointId", code, {
    max: 128,
    pattern: MANAGED_ENDPOINT_ID_PATTERN
  });
  const workspaceId = assertOptionalString(value.workspaceId, "workspaceId", code, {
    max: 128,
    pattern: MANAGED_WORKSPACE_ID_PATTERN
  });
  const capabilityId = assertOptionalString(value.capabilityId, "capabilityId", code, {
    max: 128,
    pattern: MANAGED_CAPABILITY_ID_PATTERN
  });
  const repository = assertOptionalString(value.repository, "repository", code, {
    max: 201,
    pattern: REPOSITORY_SLUG_PATTERN
  });
  const baseSha = assertOptionalString(value.baseSha, "baseSha", code, {
    max: 64,
    pattern: GIT_OBJECT_SHA_PATTERN
  });
  const targetCandidateRef =
    value.targetCandidateRef === undefined
      ? undefined
      : assertCandidateRef(value.targetCandidateRef, "targetCandidateRef", code);

  let parameters: ManagedJson | undefined;
  if (value.parameters !== undefined) {
    let serializedParams: string;
    try {
      serializedParams = jcsCanonicalize(value.parameters);
    } catch {
      fail(code, "parameters must be strict JCS-serializable JSON with safe integers only.");
    }
    if (textEncoder.encode(serializedParams).byteLength > ENDPOINT_DISPATCH_PARAMETERS_MAX_BYTES) {
      fail(code, "parameters exceeds 32 KiB byte budget.");
    }
    parameters = value.parameters as ManagedJson;
  }

  const issuedAt = assertSafeInteger(value.issuedAt, "issuedAt", code, { min: 0 });
  const expiresAt = assertSafeInteger(value.expiresAt, "expiresAt", code, { min: 1 });
  if (expiresAt <= issuedAt) {
    fail(code, "expiresAt must be strictly greater than issuedAt.");
  }

  return Object.freeze({
    v: ENVELOPE_VERSION_V2,
    cryptoSuite: PQ_CRYPTO_SUITE_MLDSA87_V1,
    dispatchId,
    taskId,
    pipelineId,
    policyId,
    policyDigest,
    organizationId,
    ...(endpointId !== undefined ? { endpointId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(capabilityId !== undefined ? { capabilityId } : {}),
    ...(repository !== undefined ? { repository } : {}),
    ...(baseSha !== undefined ? { baseSha } : {}),
    ...(targetCandidateRef !== undefined ? { targetCandidateRef } : {}),
    ...(parameters !== undefined ? { parameters } : {}),
    issuedAt,
    expiresAt
  });
}

function validateDispatchPostVerify(
  core: Readonly<Record<string, unknown>>,
  canonicalCoreJson: string,
  verifiedSignatures: readonly VerifiedSignatureMatch[],
  verifyAtMs: number | undefined,
  expectedPolicyDigest: string | undefined
): VerifiedPolicyResult<EndpointDispatchCoreV2> {
  let validated: EndpointDispatchCoreV2;
  try {
    validated = assertEndpointDispatchCore(core);
  } catch (error) {
    if (error instanceof EndpointPolicyContractError) {
      return { ok: false, code: error.code, reason: error.message };
    }
    return { ok: false, code: "endpoint_dispatch_invalid", reason: "Dispatch core validation failed." };
  }
  if (expectedPolicyDigest !== undefined && validated.policyDigest !== expectedPolicyDigest) {
    return {
      ok: false,
      code: "endpoint_dispatch_policy_digest_mismatch",
      reason: "Dispatch policyDigest does not match the pinned execution policy digest."
    };
  }
  if (verifyAtMs !== undefined) {
    if (!Number.isSafeInteger(verifyAtMs)) {
      return { ok: false, code: "verify_time_invalid", reason: "verifyAtMs must be a safe integer." };
    }
    if (verifyAtMs < validated.issuedAt || verifyAtMs > validated.expiresAt) {
      return {
        ok: false,
        code: "endpoint_dispatch_expired_or_not_yet_valid",
        reason: "Signed dispatch is outside its [issuedAt, expiresAt] validity window."
      };
    }
  }
  return Object.freeze({
    ok: true,
    payload: validated,
    canonicalCoreJson,
    verifiedSignatures
  });
}

/** Synchronously verifies a signed `meshrix.dispatch.v2\0` task dispatch envelope. */
export function verifySignedEndpointDispatchSync(
  envelope: unknown,
  options: VerifyDispatchEnvelopeSyncOptions
): VerifiedPolicyResult<EndpointDispatchCoreV2> {
  const verified = verifyEnvelopeSync(envelope, {
    ...options,
    domain: ENDPOINT_DISPATCH_SIGNING_DOMAIN,
    allowedCoreKeys: ENDPOINT_DISPATCH_CORE_KEYS,
    maxSerializedBytes: options.maxSerializedBytes ?? ENDPOINT_DISPATCH_MAX_BYTES
  });
  if (!verified.ok) return verified;
  return validateDispatchPostVerify(
    verified.core,
    verified.canonicalCoreJson,
    verified.verifiedSignatures,
    options.verifyAtMs,
    options.expectedPolicyDigest
  );
}

/** Asynchronously verifies a signed `meshrix.dispatch.v2\0` task dispatch envelope. */
export async function verifySignedEndpointDispatch(
  envelope: unknown,
  options: VerifyDispatchEnvelopeOptions
): Promise<VerifiedPolicyResult<EndpointDispatchCoreV2>> {
  const verified = await verifyEnvelope(envelope, {
    ...options,
    domain: ENDPOINT_DISPATCH_SIGNING_DOMAIN,
    allowedCoreKeys: ENDPOINT_DISPATCH_CORE_KEYS,
    maxSerializedBytes: options.maxSerializedBytes ?? ENDPOINT_DISPATCH_MAX_BYTES
  });
  if (!verified.ok) return verified;
  return validateDispatchPostVerify(
    verified.core,
    verified.canonicalCoreJson,
    verified.verifiedSignatures,
    options.verifyAtMs,
    options.expectedPolicyDigest
  );
}

// --- Ordered stage checkpoints and offline pipeline reconciliation ---

const STAGE_CHECKPOINT_KEYS = Object.freeze([
  "pipelineId",
  "taskId",
  "leaseId",
  "stageSeq",
  "stageId",
  "state",
  "baseSha",
  "headSha",
  "treeSha",
  "auditReceiptDigest",
  "approvalReceiptDigest",
  "recordedAt"
]);

const VALID_CHECKPOINT_STATES = new Set<EndpointStageExecutionState>([
  "running",
  "succeeded",
  "failed",
  "blocked",
  "cancelled"
]);

export function assertEndpointStageCheckpoint(value: unknown): EndpointStageCheckpoint {
  const code = "endpoint_stage_checkpoint_invalid";
  if (!isPlainRecord(value)) {
    fail(code, "Stage checkpoint must be an object.");
  }
  assertExactKeys(value, STAGE_CHECKPOINT_KEYS, code, "stage checkpoint");
  const pipelineId = assertRequiredString(value.pipelineId, "pipelineId", code, {
    max: 128,
    pattern: ENDPOINT_POLICY_ID_PATTERN
  });
  const taskId = assertRequiredString(value.taskId, "taskId", code, {
    max: 160,
    pattern: /^[A-Za-z0-9][A-Za-z0-9._:-]{3,159}$/u
  });
  const leaseId = assertRequiredString(value.leaseId, "leaseId", code, {
    max: 160,
    pattern: MANAGED_LEASE_ID_PATTERN
  });
  const stageSeq = assertSafeInteger(value.stageSeq, "stageSeq", code, {
    min: 1,
    max: ENDPOINT_POLICY_MAX_STAGES
  });
  const stageId = assertRequiredString(value.stageId, "stageId", code, {
    max: 64,
    pattern: ENDPOINT_STAGE_ID_PATTERN
  });
  if (
    typeof value.state !== "string" ||
    !VALID_CHECKPOINT_STATES.has(value.state as EndpointStageExecutionState)
  ) {
    fail(code, "Stage checkpoint state is invalid.");
  }
  const baseSha = assertOptionalString(value.baseSha, "baseSha", code, {
    max: 64,
    pattern: GIT_OBJECT_SHA_PATTERN
  });
  const headSha = assertOptionalString(value.headSha, "headSha", code, {
    max: 64,
    pattern: GIT_OBJECT_SHA_PATTERN
  });
  const treeSha = assertOptionalString(value.treeSha, "treeSha", code, {
    max: 64,
    pattern: GIT_OBJECT_SHA_PATTERN
  });
  const auditReceiptDigest = assertOptionalString(
    value.auditReceiptDigest,
    "auditReceiptDigest",
    code,
    { max: 80, pattern: SHA256_DIGEST_REF_PATTERN }
  );
  const approvalReceiptDigest = assertOptionalString(
    value.approvalReceiptDigest,
    "approvalReceiptDigest",
    code,
    { max: 80, pattern: SHA256_DIGEST_REF_PATTERN }
  );
  const recordedAt = assertSafeInteger(value.recordedAt, "recordedAt", code, { min: 0 });

  return Object.freeze({
    pipelineId,
    taskId,
    leaseId,
    stageSeq,
    stageId,
    state: value.state as EndpointStageExecutionState,
    ...(baseSha !== undefined ? { baseSha } : {}),
    ...(headSha !== undefined ? { headSha } : {}),
    ...(treeSha !== undefined ? { treeSha } : {}),
    ...(auditReceiptDigest !== undefined ? { auditReceiptDigest } : {}),
    ...(approvalReceiptDigest !== undefined ? { approvalReceiptDigest } : {}),
    recordedAt
  });
}

const RECONCILE_KEYS = Object.freeze([
  "pipelineId",
  "taskId",
  "leaseId",
  "leaseSeq",
  "latestStageSeq",
  "headSha",
  "treeSha",
  "checkpoints"
]);

export function assertEndpointPipelineReconcileRequest(
  value: unknown
): EndpointPipelineReconcileRequest {
  const code = "endpoint_reconcile_invalid";
  if (!isPlainRecord(value)) {
    fail(code, "Reconcile request must be an object.");
  }
  assertExactKeys(value, RECONCILE_KEYS, code, "pipeline reconcile request");
  const pipelineId = assertRequiredString(value.pipelineId, "pipelineId", code, {
    max: 128,
    pattern: ENDPOINT_POLICY_ID_PATTERN
  });
  const taskId = assertRequiredString(value.taskId, "taskId", code, {
    max: 160,
    pattern: /^[A-Za-z0-9][A-Za-z0-9._:-]{3,159}$/u
  });
  const leaseId = assertRequiredString(value.leaseId, "leaseId", code, {
    max: 160,
    pattern: MANAGED_LEASE_ID_PATTERN
  });
  const leaseSeq = assertSafeInteger(value.leaseSeq, "leaseSeq", code, { min: 1 });
  const latestStageSeq = assertSafeInteger(value.latestStageSeq, "latestStageSeq", code, {
    min: 0,
    max: ENDPOINT_POLICY_MAX_STAGES
  });
  const headSha = assertOptionalString(value.headSha, "headSha", code, {
    max: 64,
    pattern: GIT_OBJECT_SHA_PATTERN
  });
  const treeSha = assertOptionalString(value.treeSha, "treeSha", code, {
    max: 64,
    pattern: GIT_OBJECT_SHA_PATTERN
  });
  if (!Array.isArray(value.checkpoints) || value.checkpoints.length > ENDPOINT_POLICY_MAX_STAGES) {
    fail(code, "checkpoints must be a bounded array.");
  }
  const checkpoints = value.checkpoints.map((entry) => assertEndpointStageCheckpoint(entry));
  let previousSeq = 0;
  let lastCheckpointHeadSha: string | undefined;
  for (const cp of checkpoints) {
    if (cp.pipelineId !== pipelineId || cp.taskId !== taskId || cp.leaseId !== leaseId) {
      fail(code, "All checkpoints must belong to the same (pipelineId, taskId, leaseId) tuple.");
    }
    if (cp.stageSeq <= previousSeq) {
      fail(code, "Checkpoint stageSeq entries must be strictly increasing.");
    }
    if (cp.stageSeq > latestStageSeq) {
      fail(code, "Checkpoint stageSeq cannot exceed latestStageSeq.");
    }
    previousSeq = cp.stageSeq;
    if (cp.headSha !== undefined) {
      lastCheckpointHeadSha = cp.headSha;
    }
  }
  if (
    lastCheckpointHeadSha !== undefined &&
    headSha !== undefined &&
    lastCheckpointHeadSha !== headSha
  ) {
    fail(code, "Reconcile headSha disagrees with latest commit-bearing stage checkpoint.");
  }

  return Object.freeze({
    pipelineId,
    taskId,
    leaseId,
    leaseSeq,
    latestStageSeq,
    ...(headSha !== undefined ? { headSha } : {}),
    ...(treeSha !== undefined ? { treeSha } : {}),
    checkpoints: Object.freeze(checkpoints)
  });
}

// --- Lightweight workflow step ready wake & mailbox verdict / bounded unified text patch ---

const STEP_READY_KEYS = Object.freeze([
  "kind",
  "workflowId",
  "stepId",
  "repository",
  "candidateRef",
  "baseSha",
  "headSha",
  "treeSha",
  "issuedAt"
]);

export function assertWorkflowStepReadyEvent(value: unknown): WorkflowStepReadyEvent {
  const code = "workflow_step_ready_invalid";
  if (!isPlainRecord(value)) {
    fail(code, "workflow.step.ready event must be an object.");
  }
  assertExactKeys(value, STEP_READY_KEYS, code, "workflow.step.ready");
  if (value.kind !== "workflow.step.ready") {
    fail(code, "Event kind must equal workflow.step.ready.");
  }
  const workflowId = assertRequiredString(value.workflowId, "workflowId", code, {
    max: 128,
    pattern: ENDPOINT_POLICY_ID_PATTERN
  });
  const stepId = assertRequiredString(value.stepId, "stepId", code, {
    max: 128,
    pattern: ENDPOINT_POLICY_ID_PATTERN
  });
  const repository = assertRequiredString(value.repository, "repository", code, {
    max: 201,
    pattern: REPOSITORY_SLUG_PATTERN
  });
  const candidateRef = assertCandidateRef(value.candidateRef, "candidateRef", code);
  const baseSha = assertRequiredString(value.baseSha, "baseSha", code, {
    max: 64,
    pattern: GIT_OBJECT_SHA_PATTERN
  });
  const headSha = assertRequiredString(value.headSha, "headSha", code, {
    max: 64,
    pattern: GIT_OBJECT_SHA_PATTERN
  });
  const treeSha = assertRequiredString(value.treeSha, "treeSha", code, {
    max: 64,
    pattern: GIT_OBJECT_SHA_PATTERN
  });
  const issuedAt = assertSafeInteger(value.issuedAt, "issuedAt", code, { min: 0 });

  const event: WorkflowStepReadyEvent = Object.freeze({
    kind: "workflow.step.ready",
    workflowId,
    stepId,
    repository,
    candidateRef,
    baseSha,
    headSha,
    treeSha,
    issuedAt
  });
  if (textEncoder.encode(jcsCanonicalize(event)).byteLength > WORKFLOW_STEP_READY_MAX_BYTES) {
    fail(code, "workflow.step.ready event exceeds 4 KiB lightweight wake budget.");
  }
  return event;
}

const MAILBOX_PATCH_KEYS = Object.freeze(["encoding", "patch", "baseSha"]);

function assertSafeDiffPath(rawTarget: string, code: string): string {
  const cleaned = rawTarget.split("\t")[0]!.trim();
  if (cleaned === "/dev/null") return cleaned;
  const unquoted =
    cleaned.startsWith('"') && cleaned.endsWith('"')
      ? (() => {
          try {
            const parsed: unknown = JSON.parse(cleaned);
            return typeof parsed === "string" ? parsed : "";
          } catch {
            return "";
          }
        })()
      : cleaned;
  if (!unquoted || (!unquoted.startsWith("a/") && !unquoted.startsWith("b/"))) {
    fail(code, "Unified git patch file header must use standard a/ or b/ relative prefixes.");
  }
  const relative = unquoted.slice(2);
  if (
    !relative ||
    relative.startsWith("/") ||
    relative.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(relative)
  ) {
    fail(code, "Unified git patch contains an invalid relative file path.");
  }
  const segments = relative.split("/");
  if (
    segments.some(
      (segment) => !segment || segment === "." || segment === ".." || segment === ".git"
    )
  ) {
    fail(code, "Unified git patch must not traverse parent directories or target .git metadata.");
  }
  return relative;
}

function inspectUnifiedGitTextPatch(patchText: string, code: string): readonly string[] {
  if (patchText.length === 0) {
    fail(code, "Unified git patch must not be empty.");
  }
  // Reject NUL bytes and non-whitespace binary control characters.
  for (let i = 0; i < patchText.length; i += 1) {
    const ch = patchText.charCodeAt(i);
    if (ch === 0 || (ch < 0x20 && ch !== 0x09 && ch !== 0x0a && ch !== 0x0d) || ch === 0x7f) {
      fail(code, "Binary control bytes are forbidden in mailbox text patches.");
    }
  }

  const lines = patchText.split(/\r?\n/u);
  if (
    lines[0]?.startsWith("# v2 git bundle") ||
    lines[0]?.startsWith("# v3 git bundle")
  ) {
    fail(code, "Git bundle archives are forbidden; submit bounded unified text patches only.");
  }

  const touched = new Set<string>();
  let sawDiffHeader = false;
  let sawFileChangeOrHunk = false;

  for (const line of lines) {
    if (
      line === "GIT binary patch" ||
      /^literal \d+$/u.test(line) ||
      /^delta \d+$/u.test(line) ||
      /^Binary files .+ differ$/u.test(line)
    ) {
      fail(code, "Binary git patches and binary blobs are forbidden in mailbox patch outputs.");
    }

    if (line.startsWith("diff --git ")) {
      sawDiffHeader = true;
      const rest = line.slice("diff --git ".length).trim();
      const parts = rest.match(/^(?:"(?:[^"\\]|\\.)+"|\S+)\s+(?:"(?:[^"\\]|\\.)+"|\S+)$/u);
      if (!parts) {
        fail(code, "Malformed diff --git header line.");
      }
      const tokens = rest.match(/"(?:[^"\\]|\\.)+"|\S+/gu) ?? [];
      if (tokens.length !== 2) {
        fail(code, "diff --git header must specify exactly two paths.");
      }
      touched.add(assertSafeDiffPath(tokens[0]!, code));
      touched.add(assertSafeDiffPath(tokens[1]!, code));
      continue;
    }

    if (line.startsWith("--- ")) {
      const target = line.slice(4);
      const resolved = assertSafeDiffPath(target, code);
      if (resolved !== "/dev/null") touched.add(resolved);
      continue;
    }

    if (line.startsWith("+++ ")) {
      sawDiffHeader = true;
      const target = line.slice(4);
      const resolved = assertSafeDiffPath(target, code);
      if (resolved !== "/dev/null") touched.add(resolved);
      continue;
    }

    if (
      /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/u.test(line) ||
      line.startsWith("new file mode ") ||
      line.startsWith("deleted file mode ") ||
      line.startsWith("rename from ") ||
      line.startsWith("rename to ")
    ) {
      sawFileChangeOrHunk = true;
      if (line.startsWith("rename from ")) {
        touched.add(assertSafeDiffPath(`a/${line.slice("rename from ".length).trim()}`, code));
      } else if (line.startsWith("rename to ")) {
        touched.add(assertSafeDiffPath(`b/${line.slice("rename to ".length).trim()}`, code));
      }
    }
  }

  if (!sawDiffHeader || !sawFileChangeOrHunk || touched.size === 0) {
    fail(code, "Payload is not a valid unified git text patch.");
  }

  return Object.freeze([...touched]);
}

/**
 * Validates a mailbox unified git text patch (`utf8` or `gzip+base64`), enforcing
 * the `<= 128 KiB` wire AND decompressed byte cap, rejecting gzip bombs, NUL/binary
 * blobs, `GIT binary patch`, `git bundle` streams, and path traversal headers.
 */
export function assertMailboxTextPatch(value: unknown): ValidatedMailboxTextPatch {
  const code = "mailbox_patch_invalid";
  if (!isPlainRecord(value)) {
    fail(code, "Mailbox patch payload must be an object.");
  }
  assertExactKeys(value, MAILBOX_PATCH_KEYS, code, "mailbox patch payload");
  const baseSha = assertRequiredString(value.baseSha, "baseSha", code, {
    max: 64,
    pattern: GIT_OBJECT_SHA_PATTERN
  });
  if (value.encoding !== "utf8" && value.encoding !== "gzip+base64") {
    fail(code, "Mailbox patch encoding must be utf8 or gzip+base64.");
  }
  if (typeof value.patch !== "string" || value.patch.length === 0) {
    fail(code, "Mailbox patch content must be a non-empty string.");
  }

  const wireUtf8 = textEncoder.encode(value.patch);
  if (wireUtf8.byteLength > WORKFLOW_MAILBOX_PATCH_MAX_BYTES) {
    fail("mailbox_patch_too_large", "Mailbox patch wire payload exceeds 128 KiB maximum.");
  }

  let uncompressedPatchText: string;
  let uncompressedBytes: number;

  if (value.encoding === "utf8") {
    try {
      // Re-decode through fatal TextDecoder to reject unpaired surrogates.
      uncompressedPatchText = fatalUtf8Decoder.decode(wireUtf8);
    } catch {
      fail(code, "UTF-8 patch contains invalid Unicode sequences.");
    }
    if (uncompressedPatchText !== value.patch) {
      fail(code, "UTF-8 patch contains ill-formed UTF-16 surrogates.");
    }
    uncompressedBytes = wireUtf8.byteLength;
  } else {
    const compressedBytes = decodeStrictStandardBase64(value.patch);
    if (
      !compressedBytes ||
      compressedBytes.byteLength < 10 ||
      compressedBytes[0] !== 0x1f ||
      compressedBytes[1] !== 0x8b
    ) {
      fail(code, "gzip+base64 patch must be canonical Base64 wrapping a GZIP stream.");
    }
    let decompressed: Uint8Array;
    try {
      decompressed = new Uint8Array(
        gunzipSync(compressedBytes, { maxOutputLength: WORKFLOW_MAILBOX_PATCH_MAX_BYTES })
      );
    } catch (error) {
      const errCode = (error as { code?: string })?.code;
      if (errCode === "ERR_BUFFER_TOO_LARGE") {
        fail("mailbox_patch_too_large", "Decompressed gzip+base64 patch exceeds 128 KiB maximum.");
      }
      fail(code, "Failed to decompress gzip+base64 mailbox patch.");
    }
    uncompressedBytes = decompressed.byteLength;
    if (uncompressedBytes === 0 || uncompressedBytes > WORKFLOW_MAILBOX_PATCH_MAX_BYTES) {
      fail("mailbox_patch_too_large", "Decompressed mailbox patch exceeds 128 KiB maximum.");
    }
    try {
      uncompressedPatchText = fatalUtf8Decoder.decode(decompressed);
    } catch {
      fail(code, "Decompressed gzip+base64 patch is not valid UTF-8 text.");
    }
  }

  const touchedPaths = inspectUnifiedGitTextPatch(uncompressedPatchText, code);

  return Object.freeze({
    encoding: value.encoding,
    patch: value.patch,
    baseSha,
    uncompressedPatchText,
    wireBytes: wireUtf8.byteLength,
    uncompressedBytes,
    touchedPaths
  });
}

const VERDICT_FINDING_KEYS = Object.freeze(["code", "severity", "message", "file", "line"]);

function assertVerdictFinding(value: unknown, code: string): WorkflowVerdictFinding {
  if (!isPlainRecord(value)) {
    fail(code, "Verdict finding must be an object.");
  }
  assertExactKeys(value, VERDICT_FINDING_KEYS, code, "verdict finding");
  const findingCode = assertRequiredString(value.code, "finding.code", code, {
    max: 96,
    pattern: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/u
  });
  if (value.severity !== "blocking" && value.severity !== "advisory") {
    fail(code, "finding.severity must be blocking or advisory.");
  }
  const message = assertRequiredString(value.message, "finding.message", code, { max: 1024 });
  const file = assertOptionalString(value.file, "finding.file", code, { max: 512 });
  if (file !== undefined && (file.startsWith("/") || file.includes(".."))) {
    fail(code, "finding.file must be a safe repository-relative path.");
  }
  const line =
    value.line === undefined
      ? undefined
      : assertSafeInteger(value.line, "finding.line", code, { min: 1, max: 10_000_000 });
  return Object.freeze({
    code: findingCode,
    severity: value.severity,
    message,
    ...(file !== undefined ? { file } : {}),
    ...(line !== undefined ? { line } : {})
  });
}

const STEP_VERDICT_KEYS = Object.freeze([
  "kind",
  "workflowId",
  "stepId",
  "baseSha",
  "headSha",
  "verdict",
  "summary",
  "findings",
  "submittedAt"
]);

const STEP_PATCH_KEYS = Object.freeze([
  "kind",
  "workflowId",
  "stepId",
  "baseSha",
  "encoding",
  "patch",
  "summary",
  "submittedAt"
]);

/**
 * Validates a `workflow.step.submit` payload: either a bounded structured
 * verification verdict (`<= 64 KiB`) or a bounded unified text patch (`<= 128 KiB`).
 */
export function assertWorkflowStepSubmission(value: unknown): WorkflowStepSubmission {
  const code = "workflow_step_submission_invalid";
  if (!isPlainRecord(value)) {
    fail(code, "Workflow step submission must be an object.");
  }
  if (value.kind === "verdict") {
    assertExactKeys(value, STEP_VERDICT_KEYS, code, "workflow verdict submission");
    const workflowId = assertRequiredString(value.workflowId, "workflowId", code, {
      max: 128,
      pattern: ENDPOINT_POLICY_ID_PATTERN
    });
    const stepId = assertRequiredString(value.stepId, "stepId", code, {
      max: 128,
      pattern: ENDPOINT_POLICY_ID_PATTERN
    });
    const baseSha = assertRequiredString(value.baseSha, "baseSha", code, {
      max: 64,
      pattern: GIT_OBJECT_SHA_PATTERN
    });
    const headSha = assertRequiredString(value.headSha, "headSha", code, {
      max: 64,
      pattern: GIT_OBJECT_SHA_PATTERN
    });
    if (value.verdict !== "pass" && value.verdict !== "rework" && value.verdict !== "blocked") {
      fail(code, "verdict must be pass, rework, or blocked.");
    }
    if (typeof value.summary !== "string" || value.summary.trim().length === 0) {
      fail(code, "summary must be a non-empty string.");
    }
    if (textEncoder.encode(value.summary).byteLength > WORKFLOW_STEP_SUMMARY_MAX_BYTES) {
      fail(code, "summary exceeds 8 KiB budget.");
    }
    let findings: readonly WorkflowVerdictFinding[] | undefined;
    if (value.findings !== undefined) {
      if (!Array.isArray(value.findings) || value.findings.length > WORKFLOW_STEP_MAX_FINDINGS) {
        fail(code, "findings must be a bounded array.");
      }
      findings = Object.freeze(value.findings.map((item) => assertVerdictFinding(item, code)));
    }
    const submittedAt = assertSafeInteger(value.submittedAt, "submittedAt", code, { min: 0 });
    const verdictPayload: WorkflowStepVerdictSubmission = Object.freeze({
      kind: "verdict",
      workflowId,
      stepId,
      baseSha,
      headSha,
      verdict: value.verdict,
      summary: value.summary,
      ...(findings !== undefined ? { findings } : {}),
      submittedAt
    });
    if (textEncoder.encode(jcsCanonicalize(verdictPayload)).byteLength > WORKFLOW_STEP_VERDICT_MAX_BYTES) {
      fail(code, "Workflow verdict submission exceeds 64 KiB budget.");
    }
    return verdictPayload;
  }

  if (value.kind === "patch") {
    assertExactKeys(value, STEP_PATCH_KEYS, code, "workflow patch submission");
    const workflowId = assertRequiredString(value.workflowId, "workflowId", code, {
      max: 128,
      pattern: ENDPOINT_POLICY_ID_PATTERN
    });
    const stepId = assertRequiredString(value.stepId, "stepId", code, {
      max: 128,
      pattern: ENDPOINT_POLICY_ID_PATTERN
    });
    const validatedPatch = assertMailboxTextPatch({
      encoding: value.encoding,
      patch: value.patch,
      baseSha: value.baseSha
    });
    let summary: string | undefined;
    if (value.summary !== undefined) {
      if (typeof value.summary !== "string" || value.summary.trim().length === 0) {
        fail(code, "summary must be a non-empty string when provided.");
      }
      if (textEncoder.encode(value.summary).byteLength > WORKFLOW_STEP_SUMMARY_MAX_BYTES) {
        fail(code, "summary exceeds 8 KiB budget.");
      }
      summary = value.summary;
    }
    const submittedAt = assertSafeInteger(value.submittedAt, "submittedAt", code, { min: 0 });
    return Object.freeze({
      kind: "patch",
      workflowId,
      stepId,
      baseSha: validatedPatch.baseSha,
      encoding: validatedPatch.encoding,
      patch: validatedPatch.patch,
      ...(summary !== undefined ? { summary } : {}),
      submittedAt
    });
  }

  fail(code, "Workflow step submission kind must be verdict or patch.");
}
