// Pure deterministic workflow orchestration engine. Every transition is a
// total function of (graph, state, input, nowMs): hosts own durable run
// persistence and effect delivery for the returned directives.

import { canonicalJson } from "@meshrix/contracts/serialization/canonical-json";
import { buildWorkflowStepInput, evaluateWorkflowCondition } from "@meshrix/contracts/workflows/conditions";
import { compileWorkflowRoleBindings } from "@meshrix/contracts/workflows/graph";
import {
  WORKFLOW_DEFAULT_MCP_EVENT_NAME,
  WORKFLOW_PROTOCOL_VERSION,
  WORKFLOW_RUN_ID_PATTERN,
  WORKFLOW_RUN_STATE_SCHEMA_VERSION,
  isWorkflowJsonValue,
  isWorkflowRecord,
  isWorkflowTerminalStatus,
  type CompiledWorkflowGraph,
  type CompiledWorkflowStep,
  type WorkflowDirective,
  type WorkflowJson,
  type WorkflowRoleBinding,
  type WorkflowRunState,
  type WorkflowStepExecution,
  type WorkflowStepOutcomeStatus,
  type WorkflowTerminalStatus,
  type WorkflowTransition
} from "@meshrix/contracts/workflows/schema";
import { compileClosedJsonSchema } from "../../security/closed-json-schema.ts";

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const EXECUTION_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "claimed",
  "succeeded",
  "failed",
  "cancelled"
]);
const RUN_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "completed",
  "failed",
  "cancelled"
]);
const MAX_NOTE_LENGTH = 8000;
const MAX_ERROR_CODE_LENGTH = 128;
const MAX_REASON_LENGTH = 500;
const MAX_CLAIMANT_LENGTH = 160;
const MAX_EXECUTION_ID_LENGTH = 200;

export const WORKFLOW_ENGINE_ERROR_CODES = Object.freeze({
  INVALID_RUN_INPUT: "workflow_run_input_invalid",
  INVALID_RUN_ID: "workflow_run_id_invalid",
  INVALID_ROLE_BINDING: "workflow_role_binding_invalid",
  MISSING_ROLE_BINDING: "workflow_role_binding_missing",
  DISPATCH_INVALID: "workflow_dispatch_invalid",
  RUN_TERMINAL: "workflow_run_terminal",
  RUN_NOT_RUNNING: "workflow_run_not_running",
  STEP_INPUT_INVALID: "workflow_step_input_invalid",
  STEP_OUTCOME_INVALID: "workflow_step_outcome_invalid",
  STEP_NOT_FOUND: "workflow_step_execution_not_found",
  STEP_NOT_ACTIVE: "workflow_step_execution_not_active",
  STEP_CLAIM_CONFLICT: "workflow_step_claim_conflict",
  STEP_OUTCOME_CONFLICT: "workflow_step_outcome_conflict",
  STEP_OUTPUT_INVALID: "workflow_step_output_invalid",
  STEP_OUTPUT_SCHEMA_MISMATCH: "workflow_step_output_schema_mismatch",
  STEP_OUTPUT_SCHEMA_INVALID: "workflow_step_output_schema_invalid",
  EXECUTION_ID_CONFLICT: "workflow_step_execution_id_conflict"
} as const);

export type WorkflowEngineErrorCode = (typeof WORKFLOW_ENGINE_ERROR_CODES)[keyof typeof WORKFLOW_ENGINE_ERROR_CODES];

export type WorkflowEngineResult =
  | {
    readonly ok: true;
    readonly state: WorkflowRunState;
    readonly directives: readonly WorkflowDirective[];
    readonly idempotent: boolean;
  }
  | {
    readonly ok: false;
    readonly code: string;
    readonly message: string;
  };

export interface StartWorkflowRunInput {
  readonly runId: string;
  readonly input?: WorkflowJson;
  readonly roleBindings?: readonly WorkflowRoleBinding[];
  readonly nowMs?: number;
}

export interface ClaimWorkflowStepInput {
  readonly stepExecutionId: string;
  readonly claimant: string;
  readonly nowMs?: number;
}

export interface SubmitWorkflowStepResultInput {
  readonly stepExecutionId: string;
  readonly status: WorkflowStepOutcomeStatus;
  readonly output?: WorkflowJson;
  readonly note?: string;
  readonly errorCode?: string;
  readonly nowMs?: number;
}

export interface FailWorkflowStepInput {
  readonly stepExecutionId: string;
  readonly errorCode?: string;
  readonly note?: string;
  readonly output?: WorkflowJson;
  readonly nowMs?: number;
}

export interface CancelWorkflowRunInput {
  readonly reason?: string;
  readonly nowMs?: number;
}

export interface WorkflowEngineOptions {
  readonly graph: CompiledWorkflowGraph;
  readonly now?: () => number;
  readonly newStepExecutionId?: (input: {
    readonly runId: string;
    readonly stepId: string;
    readonly attempt: number;
  }) => string;
}

export interface ActiveWorkflowStep {
  readonly step: CompiledWorkflowStep;
  readonly execution: WorkflowStepExecution;
  readonly binding: WorkflowRoleBinding;
}

export interface WorkflowEngine {
  readonly graph: CompiledWorkflowGraph;
  startRun(input: StartWorkflowRunInput): WorkflowEngineResult;
  claimStep(state: WorkflowRunState, input: ClaimWorkflowStepInput): WorkflowEngineResult;
  submitStepResult(state: WorkflowRunState, input: SubmitWorkflowStepResultInput): WorkflowEngineResult;
  failStep(state: WorkflowRunState, input: FailWorkflowStepInput): WorkflowEngineResult;
  cancelRun(state: WorkflowRunState, input?: CancelWorkflowRunInput): WorkflowEngineResult;
  directivesForState(state: WorkflowRunState): readonly WorkflowDirective[];
}

function failure(code: string, message: string): WorkflowEngineResult {
  return { ok: false, code, message };
}

function isOutcomeStatus(value: unknown): value is WorkflowStepOutcomeStatus {
  return value === "succeeded" || value === "failed" || value === "cancelled";
}

function isExecutionStatus(value: unknown): value is WorkflowStepExecution["status"] {
  return typeof value === "string" && EXECUTION_STATUSES.has(value);
}

function isRunStatus(value: unknown): value is WorkflowRunState["status"] {
  return typeof value === "string" && RUN_STATUSES.has(value);
}

function isInteger(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}

function validateOptionalNote(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > MAX_NOTE_LENGTH || CONTROL_CHARACTER_PATTERN.test(value)) {
    return null;
  }
  return value;
}

function validateOptionalErrorCode(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ERROR_CODE_LENGTH
    || CONTROL_CHARACTER_PATTERN.test(value)) {
    return null;
  }
  return value;
}

function resolveNow(nowMs: number | undefined, options: WorkflowEngineOptions): number {
  if (nowMs !== undefined) return nowMs;
  return typeof options.now === "function" ? options.now() : Date.now();
}

type SchemaValidationOutcome = "valid" | "mismatch" | "invalid-schema";

const compiledOutputSchemas = new WeakMap<object, { ok: true; validate: (value: unknown) => { ok: boolean } } | { ok: false }>();

function validateStepOutputSchema(schema: WorkflowJson, output: unknown): SchemaValidationOutcome {
  if (!isWorkflowRecord(schema)) return "invalid-schema";
  let compiled: { ok: true; validate: (value: unknown) => { ok: boolean } } | { ok: false } | undefined =
    compiledOutputSchemas.get(schema);
  if (!compiled) {
    try {
      const result = compileClosedJsonSchema(schema, { label: "Workflow step output schema", typeSemantics: "external" });
      compiled = { ok: true, validate: (value: unknown) => result.validate(value) };
    } catch {
      compiled = { ok: false };
    }
    compiledOutputSchemas.set(schema, compiled);
  }
  if (!compiled.ok) return "invalid-schema";
  return compiled.validate(output).ok ? "valid" : "mismatch";
}

function dispatchDirectiveFor(
  graph: CompiledWorkflowGraph,
  state: Pick<WorkflowRunState, "runId" | "bindings">,
  step: CompiledWorkflowStep,
  execution: WorkflowStepExecution
): WorkflowDirective | null {
  const binding = state.bindings[step.role];
  if (!binding) return null;
  const common = {
    runId: state.runId,
    stepExecutionId: execution.stepExecutionId,
    stepId: step.id,
    stepName: step.name,
    role: step.role,
    participantId: binding.participantId,
    input: execution.input,
    ...(step.dispatch.prompt !== undefined ? { prompt: step.dispatch.prompt } : {}),
    ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {})
  };
  if (binding.kind === "endpoint") {
    const capabilityId = step.dispatch.capabilityId ?? binding.capabilityId;
    if (!capabilityId) return null;
    const workspaceId = step.dispatch.workspaceId ?? binding.workspaceId;
    const directive: WorkflowDirective = {
      type: "dispatch_endpoint",
      ...common,
      endpointId: binding.participantId,
      capabilityId,
      ...(workspaceId !== undefined ? { workspaceId } : {})
    };
    return Object.freeze(directive);
  }
  if (binding.kind === "mcp_events") {
    const eventName = step.dispatch.eventName ?? binding.eventName ?? WORKFLOW_DEFAULT_MCP_EVENT_NAME;
    const directive: WorkflowDirective = { type: "emit_mcp_event", ...common, eventName };
    return Object.freeze(directive);
  }
  const approvalMethod = step.dispatch.approvalMethod ?? binding.approvalMethod;
  const directive: WorkflowDirective = {
    type: "request_approval",
    ...common,
    ...(approvalMethod !== undefined ? { approvalMethod } : {})
  };
  return Object.freeze(directive);
}

function settleDirective(
  runId: string,
  status: WorkflowTerminalStatus,
  reason?: string,
  stepId?: string
): WorkflowDirective {
  const directive: WorkflowDirective = {
    type: "settle_run",
    runId,
    status,
    ...(reason !== undefined ? { reason } : {}),
    ...(stepId !== undefined ? { stepId } : {})
  };
  return Object.freeze(directive);
}

function validateGraphBindings(
  graph: CompiledWorkflowGraph,
  bindings: Readonly<Record<string, WorkflowRoleBinding>>
): string | null {
  for (const stepId of graph.stepIds) {
    const step = graph.steps[stepId];
    if (!step) return `Step "${stepId}" is missing from the compiled graph.`;
    const binding = bindings[step.role];
    if (!binding) return `Role "${step.role}" has no participant binding.`;
    if (binding.role !== step.role) return `Role binding "${step.role}" is inconsistent.`;
    if (binding.kind === "endpoint" && !(step.dispatch.capabilityId ?? binding.capabilityId)) {
      return `Step "${stepId}" requires an endpoint capability binding.`;
    }
  }
  return null;
}

function createStepExecution(params: {
  runId: string;
  step: CompiledWorkflowStep;
  binding: WorkflowRoleBinding;
  attempt: number;
  stepExecutionId: string;
  input: WorkflowJson;
  createdAtMs: number;
}): WorkflowStepExecution {
  return Object.freeze({
    stepExecutionId: params.stepExecutionId,
    stepId: params.step.id,
    stepName: params.step.name,
    role: params.step.role,
    attempt: params.attempt,
    status: "pending",
    participantId: params.binding.participantId,
    participantKind: params.binding.kind,
    input: params.input,
    createdAtMs: params.createdAtMs
  });
}

function defaultStepExecutionId(runId: string, stepId: string, attempt: number): string {
  return `${runId}:${stepId}:${attempt}`;
}

export function createWorkflowEngine(options: WorkflowEngineOptions): WorkflowEngine {
  const graph = options.graph;
  if (!graph || !isWorkflowRecord(graph) || graph.protocol !== WORKFLOW_PROTOCOL_VERSION) {
    throw new TypeError("A compiled workflow graph is required.");
  }
  const nextExecutionId = (runId: string, stepId: string, attempt: number): string => {
    const candidate = typeof options.newStepExecutionId === "function"
      ? options.newStepExecutionId({ runId, stepId, attempt })
      : defaultStepExecutionId(runId, stepId, attempt);
    return typeof candidate === "string" ? candidate : "";
  };

  function startRun(input: StartWorkflowRunInput): WorkflowEngineResult {
    if (!isWorkflowRecord(input)) return failure(WORKFLOW_ENGINE_ERROR_CODES.INVALID_RUN_INPUT, "Run input must be an object.");
    if (typeof input.runId !== "string" || !WORKFLOW_RUN_ID_PATTERN.test(input.runId)) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.INVALID_RUN_ID, "runId is not a valid workflow run identifier.");
    }
    const runInput: WorkflowJson = input.input === undefined ? null : input.input;
    if (!isWorkflowJsonValue(runInput)) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.INVALID_RUN_INPUT, "Workflow run input must be a JSON value.");
    }
    let bindings: Record<string, WorkflowRoleBinding> = { ...graph.roleBindings };
    if (input.roleBindings !== undefined) {
      const compiled = compileWorkflowRoleBindings(graph.roles, input.roleBindings);
      if (!compiled.ok) {
        const first = compiled.issues[0];
        return failure(
          WORKFLOW_ENGINE_ERROR_CODES.INVALID_ROLE_BINDING,
          first ? first.message : "Workflow run role bindings are invalid."
        );
      }
      bindings = { ...bindings, ...compiled.bindings };
    }
    const bindingIssue = validateGraphBindings(graph, bindings);
    if (bindingIssue) return failure(WORKFLOW_ENGINE_ERROR_CODES.MISSING_ROLE_BINDING, bindingIssue);
    const entryStep = graph.steps[graph.entryStepId];
    if (!entryStep) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.DISPATCH_INVALID, "Workflow entry step is unavailable.");
    }
    const entryBinding = bindings[entryStep.role];
    if (!entryBinding) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.MISSING_ROLE_BINDING, `Role "${entryStep.role}" has no participant binding.`);
    }
    const nowMs = resolveNow(input.nowMs, options);
    const stepExecutionId = nextExecutionId(input.runId, entryStep.id, 1);
    if (!stepExecutionId || stepExecutionId.length > MAX_EXECUTION_ID_LENGTH) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.EXECUTION_ID_CONFLICT, "Step execution identifier is invalid.");
    }
    const outputs: Readonly<Record<string, WorkflowJson>> = Object.freeze({});
    const stepInput = buildWorkflowStepInput(entryStep.inputBindings, { runInput, outputs });
    const execution = createStepExecution({
      runId: input.runId,
      step: entryStep,
      binding: entryBinding,
      attempt: 1,
      stepExecutionId,
      input: stepInput,
      createdAtMs: nowMs
    });
    const state: WorkflowRunState = Object.freeze({
      protocol: WORKFLOW_PROTOCOL_VERSION,
      schemaVersion: WORKFLOW_RUN_STATE_SCHEMA_VERSION,
      runId: input.runId,
      definitionId: graph.definitionId,
      definitionVersion: graph.version,
      status: "running",
      currentStepId: entryStep.id,
      currentStepExecutionId: stepExecutionId,
      stepCount: 1,
      visits: Object.freeze({ [entryStep.id]: 1 }),
      outputs,
      bindings: Object.freeze({ ...bindings }),
      executions: Object.freeze([execution]),
      input: runInput,
      createdAtMs: nowMs,
      updatedAtMs: nowMs
    });
    const directive = dispatchDirectiveFor(graph, state, entryStep, execution);
    if (!directive) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.DISPATCH_INVALID, "Workflow entry step dispatch could not be resolved.");
    }
    return { ok: true, state, directives: Object.freeze([directive]), idempotent: false };
  }

  function claimStep(state: WorkflowRunState, input: ClaimWorkflowStepInput): WorkflowEngineResult {
    if (!isWorkflowRecord(input) || typeof input.stepExecutionId !== "string" || input.stepExecutionId.length === 0) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_INPUT_INVALID, "A step execution identifier is required.");
    }
    if (typeof input.claimant !== "string" || input.claimant.trim().length === 0
      || input.claimant.length > MAX_CLAIMANT_LENGTH || CONTROL_CHARACTER_PATTERN.test(input.claimant)) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_INPUT_INVALID, "claimant must be a bounded non-empty identifier.");
    }
    if (state.status !== "running") {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.RUN_NOT_RUNNING, "Only a running workflow run can claim a step.");
    }
    const execution = state.executions.find((entry) => entry.stepExecutionId === input.stepExecutionId);
    if (!execution) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_NOT_FOUND, "Step execution does not exist.");
    }
    if (state.currentStepExecutionId !== execution.stepExecutionId || state.currentStepId !== execution.stepId) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_NOT_ACTIVE, "Step execution is not the active step.");
    }
    if (execution.status === "claimed") {
      if (execution.claimant === input.claimant) {
        return { ok: true, state, directives: Object.freeze([]), idempotent: true };
      }
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_CLAIM_CONFLICT, "Step execution is claimed by another participant.");
    }
    if (execution.status !== "pending") {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_NOT_ACTIVE, "Step execution is no longer claimable.");
    }
    const nowMs = resolveNow(input.nowMs, options);
    const claimed: WorkflowStepExecution = Object.freeze({
      ...execution,
      status: "claimed",
      claimant: input.claimant,
      claimedAtMs: nowMs
    });
    const nextState: WorkflowRunState = Object.freeze({
      ...state,
      executions: Object.freeze(state.executions.map((entry) =>
        entry.stepExecutionId === claimed.stepExecutionId ? claimed : entry)),
      updatedAtMs: nowMs
    });
    return { ok: true, state: nextState, directives: Object.freeze([]), idempotent: false };
  }

  function submitStepResult(state: WorkflowRunState, input: SubmitWorkflowStepResultInput): WorkflowEngineResult {
    if (!isWorkflowRecord(input) || typeof input.stepExecutionId !== "string" || input.stepExecutionId.length === 0) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_INPUT_INVALID, "A step execution identifier is required.");
    }
    const status = input.status;
    if (!isOutcomeStatus(status)) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_OUTCOME_INVALID, "Step outcome status must be succeeded, failed or cancelled.");
    }
    const note = validateOptionalNote(input.note);
    if (note === null) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_INPUT_INVALID, "note must be a bounded single-line-safe string.");
    }
    const errorCode = validateOptionalErrorCode(input.errorCode);
    if (errorCode === null) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_INPUT_INVALID, "errorCode must be a bounded identifier.");
    }
    if (input.output !== undefined && !isWorkflowJsonValue(input.output)) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_OUTPUT_INVALID, "Step output must be a JSON value.");
    }
    const execution = state.executions.find((entry) => entry.stepExecutionId === input.stepExecutionId);
    if (!execution) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_NOT_FOUND, "Step execution does not exist.");
    }
    if (execution.status !== "pending" && execution.status !== "claimed") {
      const same = execution.status === status
        && canonicalJson(execution.output ?? null) === canonicalJson(input.output ?? null)
        && (execution.note ?? null) === (input.note ?? null)
        && (execution.errorCode ?? null) === (input.errorCode ?? null);
      if (same) return { ok: true, state, directives: Object.freeze([]), idempotent: true };
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_OUTCOME_CONFLICT, "Step execution already recorded a different outcome.");
    }
    if (state.status !== "running") {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.RUN_NOT_RUNNING, "Only a running workflow run can record a step result.");
    }
    if (state.currentStepExecutionId !== execution.stepExecutionId || state.currentStepId !== execution.stepId) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_NOT_ACTIVE, "Step execution is not the active step.");
    }
    const step = graph.steps[execution.stepId];
    if (!step) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_NOT_ACTIVE, "Step definition is unavailable in the compiled graph.");
    }
    if (step.outputSchema !== undefined && (status === "succeeded" || input.output !== undefined)) {
      const schemaResult = validateStepOutputSchema(step.outputSchema, input.output ?? null);
      if (schemaResult === "invalid-schema") {
        return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_OUTPUT_SCHEMA_INVALID, "Step output schema is not a supported closed JSON schema.");
      }
      if (schemaResult === "mismatch") {
        return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_OUTPUT_SCHEMA_MISMATCH, "Step output does not satisfy the declared output schema.");
      }
    }
    const nowMs = resolveNow(input.nowMs, options);
    const completed: WorkflowStepExecution = Object.freeze({
      ...execution,
      status,
      ...(input.output !== undefined ? { output: input.output } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
      completedAtMs: nowMs
    });
    const executions = Object.freeze(state.executions.map((entry) =>
      entry.stepExecutionId === completed.stepExecutionId ? completed : entry));
    const outputs: Readonly<Record<string, WorkflowJson>> = status === "succeeded" || input.output !== undefined
      ? Object.freeze({ ...state.outputs, [step.id]: input.output ?? null })
      : state.outputs;

    const conditionContext = {
      visits: state.visits,
      stepCount: state.stepCount,
      stepId: step.id,
      attempt: execution.attempt,
      ...(errorCode !== undefined ? { errorCode } : {})
    };
    const transitions = graph.transitions[step.id] ?? [];
    let selected: WorkflowTransition | undefined;
    let blockedByStepBudget = false;
    let blockedByVisits = false;
    for (const transition of transitions) {
      if (transition.onStatus !== undefined && transition.onStatus !== status) continue;
      if (transition.when !== undefined
        && !evaluateWorkflowCondition(transition.when, input.output ?? null, conditionContext)) continue;
      if (isWorkflowTerminalStatus(transition.to)) {
        selected = transition;
        break;
      }
      const targetStep = graph.steps[transition.to];
      if (!targetStep) continue;
      if ((state.visits[transition.to] ?? 0) + 1 > targetStep.maxVisits) {
        blockedByVisits = true;
        continue;
      }
      if (state.stepCount + 1 > graph.maxSteps) {
        blockedByStepBudget = true;
        continue;
      }
      selected = transition;
      break;
    }

    if (!selected) {
      const reason = blockedByStepBudget
        ? "max_steps_exceeded"
        : blockedByVisits ? "max_visits_exceeded" : "transition_unmatched";
      const nextState: WorkflowRunState = Object.freeze({
        ...state,
        status: "failed",
        statusReason: reason,
        currentStepId: null,
        currentStepExecutionId: null,
        outputs,
        executions,
        updatedAtMs: nowMs,
        completedAtMs: nowMs
      });
      return {
        ok: true,
        state: nextState,
        directives: Object.freeze([settleDirective(state.runId, "failed", reason, step.id)]),
        idempotent: false
      };
    }

    if (isWorkflowTerminalStatus(selected.to)) {
      const nextState: WorkflowRunState = Object.freeze({
        ...state,
        status: selected.to,
        currentStepId: null,
        currentStepExecutionId: null,
        outputs,
        executions,
        updatedAtMs: nowMs,
        completedAtMs: nowMs
      });
      return {
        ok: true,
        state: nextState,
        directives: Object.freeze([settleDirective(state.runId, selected.to, undefined, step.id)]),
        idempotent: false
      };
    }

    const nextStep = graph.steps[selected.to];
    if (!nextStep) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_NOT_ACTIVE, "Transition target step is unavailable in the compiled graph.");
    }
    const nextBinding = state.bindings[nextStep.role];
    if (!nextBinding) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.MISSING_ROLE_BINDING, `Role "${nextStep.role}" has no participant binding.`);
    }
    const nextVisit = (state.visits[nextStep.id] ?? 0) + 1;
    const executionId = nextExecutionId(state.runId, nextStep.id, nextVisit);
    if (!executionId || executionId.length > MAX_EXECUTION_ID_LENGTH) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.EXECUTION_ID_CONFLICT, "Step execution identifier is invalid.");
    }
    if (state.executions.some((entry) => entry.stepExecutionId === executionId)) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.EXECUTION_ID_CONFLICT, "Step execution identifier collides with an existing execution.");
    }
    const stepInput = buildWorkflowStepInput(nextStep.inputBindings, { runInput: state.input, outputs });
    const nextExecution = createStepExecution({
      runId: state.runId,
      step: nextStep,
      binding: nextBinding,
      attempt: nextVisit,
      stepExecutionId: executionId,
      input: stepInput,
      createdAtMs: nowMs
    });
    const visits = Object.freeze({ ...state.visits, [nextStep.id]: nextVisit });
    const baseState: WorkflowRunState = Object.freeze({
      ...state,
      currentStepId: nextStep.id,
      currentStepExecutionId: executionId,
      stepCount: state.stepCount + 1,
      visits,
      outputs,
      executions: Object.freeze([...executions, nextExecution]),
      updatedAtMs: nowMs
    });
    const directive = dispatchDirectiveFor(graph, baseState, nextStep, nextExecution);
    if (!directive) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.DISPATCH_INVALID, `Step "${nextStep.id}" dispatch could not be resolved.`);
    }
    return { ok: true, state: baseState, directives: Object.freeze([directive]), idempotent: false };
  }

  function failStep(state: WorkflowRunState, input: FailWorkflowStepInput): WorkflowEngineResult {
    if (!isWorkflowRecord(input) || typeof input.stepExecutionId !== "string") {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.STEP_INPUT_INVALID, "A step execution identifier is required.");
    }
    return submitStepResult(state, {
      stepExecutionId: input.stepExecutionId,
      status: "failed",
      ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.output !== undefined ? { output: input.output } : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {})
    });
  }

  function cancelRun(state: WorkflowRunState, input: CancelWorkflowRunInput = {}): WorkflowEngineResult {
    if (state.status === "cancelled") {
      return { ok: true, state, directives: Object.freeze([]), idempotent: true };
    }
    if (state.status !== "running") {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.RUN_TERMINAL, "Only a running workflow run can be cancelled.");
    }
    const request: unknown = input;
    if (!isWorkflowRecord(request)) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.INVALID_RUN_INPUT, "Cancel input must be an object.");
    }
    const reason = request.reason;
    if (reason !== undefined && (typeof reason !== "string" || reason.length > MAX_REASON_LENGTH
      || CONTROL_CHARACTER_PATTERN.test(reason))) {
      return failure(WORKFLOW_ENGINE_ERROR_CODES.INVALID_RUN_INPUT, "reason must be a bounded string.");
    }
    const nowMs = resolveNow(typeof request.nowMs === "number" ? request.nowMs : undefined, options);
    const cancelledStepId = state.currentStepId ?? undefined;
    let executions = state.executions;
    const current = state.currentStepExecutionId
      ? state.executions.find((entry) => entry.stepExecutionId === state.currentStepExecutionId)
      : undefined;
    if (current && (current.status === "pending" || current.status === "claimed")) {
      const cancelled: WorkflowStepExecution = Object.freeze({
        ...current,
        status: "cancelled",
        completedAtMs: nowMs
      });
      executions = Object.freeze(state.executions.map((entry) =>
        entry.stepExecutionId === cancelled.stepExecutionId ? cancelled : entry));
    }
    const nextState: WorkflowRunState = Object.freeze({
      ...state,
      status: "cancelled",
      ...(reason !== undefined ? { statusReason: reason } : {}),
      currentStepId: null,
      currentStepExecutionId: null,
      executions,
      updatedAtMs: nowMs,
      completedAtMs: nowMs
    });
    return {
      ok: true,
      state: nextState,
      directives: Object.freeze([settleDirective(state.runId, "cancelled", reason, cancelledStepId)]),
      idempotent: false
    };
  }

  function directivesForState(state: WorkflowRunState): readonly WorkflowDirective[] {
    if (state.status !== "running") {
      const terminal = isWorkflowTerminalStatus(state.status) ? state.status : "failed";
      return Object.freeze([settleDirective(state.runId, terminal, state.statusReason)]);
    }
    const execution = state.currentStepExecutionId
      ? state.executions.find((entry) => entry.stepExecutionId === state.currentStepExecutionId)
      : undefined;
    if (!execution || (execution.status !== "pending" && execution.status !== "claimed")) {
      return Object.freeze([]);
    }
    const step = graph.steps[execution.stepId];
    if (!step) return Object.freeze([]);
    const directive = dispatchDirectiveFor(graph, state, step, execution);
    return directive ? Object.freeze([directive]) : Object.freeze([]);
  }

  return Object.freeze({
    graph,
    startRun,
    claimStep,
    submitStepResult,
    failStep,
    cancelRun,
    directivesForState
  });
}

/** Resolves the step, execution and role binding that currently await work. */
export function activeWorkflowStep(
  graph: CompiledWorkflowGraph,
  state: WorkflowRunState
): ActiveWorkflowStep | null {
  if (state.status !== "running" || !state.currentStepExecutionId || !state.currentStepId) return null;
  const execution = state.executions.find((entry) => entry.stepExecutionId === state.currentStepExecutionId);
  if (!execution) return null;
  const step = graph.steps[execution.stepId];
  const binding = state.bindings[step?.role ?? ""];
  if (!step || !binding) return null;
  return { step, execution, binding };
}

export type ParseWorkflowRunStateResult =
  | { readonly ok: true; readonly state: WorkflowRunState }
  | { readonly ok: false; readonly message: string };

function parseBinding(raw: unknown): WorkflowRoleBinding | null {
  if (!isWorkflowRecord(raw)) return null;
  if (typeof raw.role !== "string" || typeof raw.participantId !== "string") return null;
  if (raw.kind !== "endpoint" && raw.kind !== "mcp_events" && raw.kind !== "approval") return null;
  for (const key of ["capabilityId", "workspaceId", "eventName", "approvalMethod"]) {
    if (raw[key] !== undefined && typeof raw[key] !== "string") return null;
  }
  return Object.freeze({
    role: raw.role,
    participantId: raw.participantId,
    kind: raw.kind,
    ...(typeof raw.capabilityId === "string" ? { capabilityId: raw.capabilityId } : {}),
    ...(typeof raw.workspaceId === "string" ? { workspaceId: raw.workspaceId } : {}),
    ...(typeof raw.eventName === "string" ? { eventName: raw.eventName } : {}),
    ...(typeof raw.approvalMethod === "string" ? { approvalMethod: raw.approvalMethod } : {})
  });
}

function parseExecution(raw: unknown): WorkflowStepExecution | null {
  if (!isWorkflowRecord(raw)) return null;
  const { note, errorCode, claimant, claimedAtMs, completedAtMs, output } = raw;
  if (typeof raw.stepExecutionId !== "string" || typeof raw.stepId !== "string"
    || typeof raw.stepName !== "string" || typeof raw.role !== "string"
    || typeof raw.participantId !== "string"
    || (raw.participantKind !== "endpoint" && raw.participantKind !== "mcp_events" && raw.participantKind !== "approval")
    || !isExecutionStatus(raw.status) || !isInteger(raw.attempt, 1) || !isInteger(raw.createdAtMs, 0)) {
    return null;
  }
  if (!isWorkflowJsonValue(raw.input)) return null;
  if (output !== undefined && !isWorkflowJsonValue(output)) return null;
  if (note !== undefined && typeof note !== "string") return null;
  if (errorCode !== undefined && typeof errorCode !== "string") return null;
  if (claimant !== undefined && typeof claimant !== "string") return null;
  if (claimedAtMs !== undefined && !isInteger(claimedAtMs, 0)) return null;
  if (completedAtMs !== undefined && !isInteger(completedAtMs, 0)) return null;
  return Object.freeze({
    stepExecutionId: raw.stepExecutionId,
    stepId: raw.stepId,
    stepName: raw.stepName,
    role: raw.role,
    attempt: raw.attempt,
    status: raw.status,
    participantId: raw.participantId,
    participantKind: raw.participantKind,
    input: raw.input,
    ...(output !== undefined ? { output } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(claimant !== undefined ? { claimant } : {}),
    createdAtMs: raw.createdAtMs,
    ...(claimedAtMs !== undefined ? { claimedAtMs } : {}),
    ...(completedAtMs !== undefined ? { completedAtMs } : {})
  });
}

/** Validates a persisted run projection before hydrating it into engine calls. */
export function parseWorkflowRunState(value: unknown): ParseWorkflowRunStateResult {
  if (!isWorkflowRecord(value)) return { ok: false, message: "Workflow run state must be an object." };
  if (value.protocol !== WORKFLOW_PROTOCOL_VERSION) return { ok: false, message: "Workflow run state protocol is unsupported." };
  if (value.schemaVersion !== WORKFLOW_RUN_STATE_SCHEMA_VERSION) {
    return { ok: false, message: "Workflow run state schema version is unsupported." };
  }
  if (typeof value.runId !== "string" || !WORKFLOW_RUN_ID_PATTERN.test(value.runId)
    || typeof value.definitionId !== "string" || typeof value.definitionVersion !== "string"
    || !isRunStatus(value.status) || !isInteger(value.stepCount, 0)
    || !isInteger(value.createdAtMs, 0) || !isInteger(value.updatedAtMs, 0)) {
    return { ok: false, message: "Workflow run state fields are invalid." };
  }
  if (value.currentStepId !== null && typeof value.currentStepId !== "string") {
    return { ok: false, message: "Workflow run state currentStepId is invalid." };
  }
  if (value.currentStepExecutionId !== null && typeof value.currentStepExecutionId !== "string") {
    return { ok: false, message: "Workflow run state currentStepExecutionId is invalid." };
  }
  if (value.statusReason !== undefined && typeof value.statusReason !== "string") {
    return { ok: false, message: "Workflow run state statusReason is invalid." };
  }
  if (value.completedAtMs !== undefined && !isInteger(value.completedAtMs, 0)) {
    return { ok: false, message: "Workflow run state completedAtMs is invalid." };
  }
  if (!isWorkflowRecord(value.visits)) return { ok: false, message: "Workflow run state visits are invalid." };
  const visits: Record<string, number> = {};
  for (const [key, count] of Object.entries(value.visits)) {
    if (!isInteger(count, 0)) return { ok: false, message: `Workflow run state visits.${key} is invalid.` };
    visits[key] = count;
  }
  if (!isWorkflowRecord(value.outputs)) return { ok: false, message: "Workflow run state outputs are invalid." };
  const outputs: Record<string, WorkflowJson> = {};
  for (const [key, output] of Object.entries(value.outputs)) {
    if (!isWorkflowJsonValue(output)) return { ok: false, message: `Workflow run state outputs.${key} is invalid.` };
    outputs[key] = output;
  }
  if (!isWorkflowRecord(value.bindings)) return { ok: false, message: "Workflow run state bindings are invalid." };
  const bindings: Record<string, WorkflowRoleBinding> = {};
  for (const [key, rawBinding] of Object.entries(value.bindings)) {
    const binding = parseBinding(rawBinding);
    if (!binding || binding.role !== key) return { ok: false, message: `Workflow run state binding "${key}" is invalid.` };
    bindings[key] = binding;
  }
  if (!Array.isArray(value.executions)) return { ok: false, message: "Workflow run state executions are invalid." };
  const executions: WorkflowStepExecution[] = [];
  for (const entry of value.executions) {
    const execution = parseExecution(entry);
    if (!execution) return { ok: false, message: "Workflow run state contains an invalid step execution." };
    executions.push(execution);
  }
  if (!isWorkflowJsonValue(value.input)) return { ok: false, message: "Workflow run state input is invalid." };
  const state: WorkflowRunState = Object.freeze({
    protocol: WORKFLOW_PROTOCOL_VERSION,
    schemaVersion: WORKFLOW_RUN_STATE_SCHEMA_VERSION,
    runId: value.runId,
    definitionId: value.definitionId,
    definitionVersion: value.definitionVersion,
    status: value.status,
    ...(typeof value.statusReason === "string" ? { statusReason: value.statusReason } : {}),
    currentStepId: value.currentStepId,
    currentStepExecutionId: value.currentStepExecutionId,
    stepCount: value.stepCount,
    visits: Object.freeze(visits),
    outputs: Object.freeze(outputs),
    bindings: Object.freeze(bindings),
    executions: Object.freeze(executions),
    input: value.input,
    createdAtMs: value.createdAtMs,
    updatedAtMs: value.updatedAtMs,
    ...(typeof value.completedAtMs === "number" ? { completedAtMs: value.completedAtMs } : {})
  });
  return { ok: true, state };
}
