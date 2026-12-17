// Language-neutral workflow orchestration contracts. A workflow is a directed
// graph of role-bound steps with conditional transitions; linear `stages`
// inputs compile into the same graph without loss of dispatch metadata.

export const WORKFLOW_PROTOCOL_VERSION = "meshrix.workflow/1" as const;
export const WORKFLOW_DEFINITION_SCHEMA_VERSION = "v0.0.1:workflow:definition-1" as const;
export const WORKFLOW_RUN_STATE_SCHEMA_VERSION = "v0.0.1:workflow:run-state-1" as const;

export const WORKFLOW_TERMINAL_STATUSES = Object.freeze([
  "completed",
  "failed",
  "cancelled"
] as const);
export type WorkflowTerminalStatus = (typeof WORKFLOW_TERMINAL_STATUSES)[number];
export type WorkflowRunStatus = "running" | WorkflowTerminalStatus;
export type WorkflowStepExecutionStatus =
  | "pending"
  | "claimed"
  | "succeeded"
  | "failed"
  | "cancelled";
export type WorkflowStepOutcomeStatus = "succeeded" | "failed" | "cancelled";

export const WORKFLOW_PARTICIPANT_KINDS = Object.freeze([
  "endpoint",
  "mcp_events",
  "approval"
] as const);
export type WorkflowParticipantKind = (typeof WORKFLOW_PARTICIPANT_KINDS)[number];

export const WORKFLOW_DEFAULT_MAX_STEPS = 64;
export const WORKFLOW_DEFAULT_MCP_EVENT_NAME = "workflow.step.ready" as const;
export const WORKFLOW_MAX_STEPS_LIMIT = 1024;
export const WORKFLOW_DEFAULT_MAX_VISITS = 1;
export const WORKFLOW_MAX_VISITS_LIMIT = 64;
export const WORKFLOW_MAX_STEPS_IN_GRAPH = 128;
export const WORKFLOW_MAX_TRANSITIONS = 512;
export const WORKFLOW_MAX_ROLES = 64;
export const WORKFLOW_MAX_BINDINGS = 64;
export const WORKFLOW_MAX_INPUT_BINDINGS = 64;
export const WORKFLOW_MAX_CONDITION_DEPTH = 8;
export const WORKFLOW_MAX_CONDITION_NODES = 1024;
export const WORKFLOW_MAX_JSON_DEPTH = 24;
export const WORKFLOW_MAX_TIMEOUT_MS = 2_147_483_647;

export const WORKFLOW_DEFINITION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
export const WORKFLOW_STEP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/u;
export const WORKFLOW_ROLE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
export const WORKFLOW_PARTICIPANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;
export const WORKFLOW_RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
export const WORKFLOW_CAPABILITY_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/u;
export const WORKFLOW_WORKSPACE_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/u;
export const WORKFLOW_EVENT_NAME_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,4}$/u;
export const WORKFLOW_PATH_PATTERN = /^(?:[A-Za-z0-9_$-]+)(?:\.[A-Za-z0-9_$-]+)*$/u;
export const WORKFLOW_TARGET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u;
export const WORKFLOW_APPROVAL_METHOD_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/u;
export const WORKFLOW_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,63}$/u;

const TERMINAL_STATUS_SET: ReadonlySet<string> = new Set(WORKFLOW_TERMINAL_STATUSES);
const RESERVED_STEP_IDS: ReadonlySet<string> = new Set(WORKFLOW_TERMINAL_STATUSES);

export function isReservedWorkflowStepId(value: string): boolean {
  return RESERVED_STEP_IDS.has(value);
}

export function isWorkflowTerminalStatus(value: unknown): value is WorkflowTerminalStatus {
  return typeof value === "string" && TERMINAL_STATUS_SET.has(value);
}

export type WorkflowJson =
  | null
  | boolean
  | number
  | string
  | WorkflowJson[]
  | { [key: string]: WorkflowJson };

export function isWorkflowRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validates a plain JSON value within the declared depth bound. */
export function isWorkflowJsonValue(value: unknown, depth = 0): value is WorkflowJson {
  if (depth > WORKFLOW_MAX_JSON_DEPTH) return false;
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) {
    return value.every((entry) => isWorkflowJsonValue(entry, depth + 1));
  }
  if (isWorkflowRecord(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    return Object.values(value).every((entry) => isWorkflowJsonValue(entry, depth + 1));
  }
  return false;
}

export interface WorkflowRole {
  readonly key: string;
  readonly name?: string;
  readonly description?: string;
}

export type WorkflowInputSource =
  | { readonly from: "run_input"; readonly path?: string }
  | { readonly from: "step_output"; readonly stepId: string; readonly path?: string }
  | { readonly from: "literal"; readonly value: WorkflowJson };

export interface WorkflowInputBinding {
  readonly target: string;
  readonly source: WorkflowInputSource;
}

export interface WorkflowStepDispatch {
  readonly capabilityId?: string;
  readonly workspaceId?: string;
  readonly eventName?: string;
  readonly approvalMethod?: string;
  readonly prompt?: string;
}

export interface WorkflowStepDefinition {
  readonly id: string;
  readonly name?: string;
  readonly role: string;
  readonly description?: string;
  readonly inputBindings?: readonly WorkflowInputBinding[];
  readonly outputSchema?: WorkflowJson;
  readonly maxVisits?: number;
  readonly timeoutMs?: number;
  readonly dispatch?: WorkflowStepDispatch;
}

export type WorkflowCondition =
  | { readonly op: "eq"; readonly path: string; readonly value: WorkflowJson }
  | { readonly op: "in"; readonly path: string; readonly values: readonly WorkflowJson[] }
  | { readonly op: "exists"; readonly path: string; readonly expect?: boolean }
  | { readonly op: "and"; readonly conditions: readonly WorkflowCondition[] }
  | { readonly op: "or"; readonly conditions: readonly WorkflowCondition[] };

export interface WorkflowTransition {
  readonly from: string;
  readonly to: string;
  readonly onStatus?: WorkflowStepOutcomeStatus;
  readonly when?: WorkflowCondition;
  readonly label?: string;
}

export interface WorkflowRoleBinding {
  readonly role: string;
  readonly participantId: string;
  readonly kind: WorkflowParticipantKind;
  readonly capabilityId?: string;
  readonly workspaceId?: string;
  readonly eventName?: string;
  readonly approvalMethod?: string;
}

export interface WorkflowLinearStage {
  readonly id: string;
  readonly name?: string;
  readonly role?: string;
  readonly description?: string;
  readonly kind: WorkflowParticipantKind | "mcp_event";
  readonly target?: string;
  readonly participantId?: string;
  readonly capabilityId?: string;
  readonly workspaceId?: string;
  readonly eventName?: string;
  readonly requireApproval?: boolean;
  readonly approvalMethod?: string;
  readonly maxVisits?: number;
  readonly timeoutMs?: number;
}

export interface WorkflowDefinitionInput {
  readonly workflowId: string;
  readonly name?: string;
  readonly description?: string;
  readonly version?: string;
  readonly entryStepId?: string;
  readonly maxSteps?: number;
  readonly steps?: readonly WorkflowStepDefinition[];
  readonly transitions?: readonly WorkflowTransition[];
  readonly stages?: readonly WorkflowLinearStage[];
  readonly roles?: readonly WorkflowRole[];
  readonly roleBindings?: readonly WorkflowRoleBinding[];
}

export interface CompiledWorkflowStep {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly description: string;
  readonly inputBindings: readonly WorkflowInputBinding[];
  readonly outputSchema?: WorkflowJson;
  readonly maxVisits: number;
  readonly timeoutMs?: number;
  readonly dispatch: WorkflowStepDispatch;
}

export interface CompiledWorkflowGraph {
  readonly protocol: typeof WORKFLOW_PROTOCOL_VERSION;
  readonly definitionId: string;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly entryStepId: string;
  readonly maxSteps: number;
  readonly stepIds: readonly string[];
  readonly steps: Readonly<Record<string, CompiledWorkflowStep>>;
  readonly transitions: Readonly<Record<string, readonly WorkflowTransition[]>>;
  readonly roles: Readonly<Record<string, WorkflowRole>>;
  readonly roleBindings: Readonly<Record<string, WorkflowRoleBinding>>;
}

export interface WorkflowStepExecution {
  readonly stepExecutionId: string;
  readonly stepId: string;
  readonly stepName: string;
  readonly role: string;
  readonly attempt: number;
  readonly status: WorkflowStepExecutionStatus;
  readonly participantId: string;
  readonly participantKind: WorkflowParticipantKind;
  readonly input: WorkflowJson;
  readonly output?: WorkflowJson;
  readonly note?: string;
  readonly errorCode?: string;
  readonly claimant?: string;
  readonly createdAtMs: number;
  readonly claimedAtMs?: number;
  readonly completedAtMs?: number;
}

export interface WorkflowRunState {
  readonly protocol: typeof WORKFLOW_PROTOCOL_VERSION;
  readonly schemaVersion: typeof WORKFLOW_RUN_STATE_SCHEMA_VERSION;
  readonly runId: string;
  readonly definitionId: string;
  readonly definitionVersion: string;
  readonly status: WorkflowRunStatus;
  readonly statusReason?: string;
  readonly currentStepId: string | null;
  readonly currentStepExecutionId: string | null;
  readonly stepCount: number;
  readonly visits: Readonly<Record<string, number>>;
  readonly outputs: Readonly<Record<string, WorkflowJson>>;
  readonly bindings: Readonly<Record<string, WorkflowRoleBinding>>;
  readonly executions: readonly WorkflowStepExecution[];
  readonly input: WorkflowJson;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly completedAtMs?: number;
}

export type WorkflowDirective =
  | {
    readonly type: "dispatch_endpoint";
    readonly runId: string;
    readonly stepExecutionId: string;
    readonly stepId: string;
    readonly stepName: string;
    readonly role: string;
    readonly participantId: string;
    readonly endpointId: string;
    readonly capabilityId: string;
    readonly workspaceId?: string;
    readonly input: WorkflowJson;
    readonly prompt?: string;
    readonly timeoutMs?: number;
  }
  | {
    readonly type: "emit_mcp_event";
    readonly eventName: string;
    readonly runId: string;
    readonly stepExecutionId: string;
    readonly stepId: string;
    readonly stepName: string;
    readonly role: string;
    readonly participantId: string;
    readonly input: WorkflowJson;
    readonly prompt?: string;
    readonly timeoutMs?: number;
  }
  | {
    readonly type: "request_approval";
    readonly runId: string;
    readonly stepExecutionId: string;
    readonly stepId: string;
    readonly stepName: string;
    readonly role: string;
    readonly participantId: string;
    readonly approvalMethod?: string;
    readonly input: WorkflowJson;
    readonly prompt?: string;
    readonly timeoutMs?: number;
  }
  | {
    readonly type: "settle_run";
    readonly runId: string;
    readonly status: WorkflowTerminalStatus;
    readonly reason?: string;
    readonly stepId?: string;
  };
