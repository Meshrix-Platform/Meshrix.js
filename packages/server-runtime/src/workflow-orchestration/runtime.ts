// Self-hosted workflow orchestration runtime. It owns durable run persistence
// and effect delivery (managed task dispatch and event publication) around the
// pure deterministic engine while keeping every transition in the engine.

import { createHash, randomUUID } from "node:crypto";

import type { ManagedActor } from "@meshrix/contracts/managed-endpoints";
import {
  compileWorkflowDefinition,
  type CompiledWorkflowGraph,
  type WorkflowDirective,
  type WorkflowJson,
  type WorkflowRoleBinding,
  type WorkflowRunState
} from "@meshrix/contracts/workflows";
import { canonicalJson } from "@meshrix/contracts/serialization/canonical-json";
import { isWorkflowJsonValue } from "@meshrix/contracts/workflows/schema";
import {
  activeWorkflowStep,
  createWorkflowEngine,
  type CancelWorkflowRunInput,
  type ClaimWorkflowStepInput,
  type FailWorkflowStepInput,
  type SubmitWorkflowStepResultInput,
  type WorkflowEngine
} from "@meshrix/foundation/workflow/orchestration";
import type {
  WorkflowDispatchKind,
  WorkflowOrchestrationStore
} from "./store.ts";

export const WORKFLOW_RUNTIME_ERROR_CODES = Object.freeze({
  WORKFLOW_NOT_FOUND: "workflow_not_found",
  RUN_NOT_FOUND: "workflow_run_not_found",
  RUN_CONFLICT: "workflow_run_conflict",
  DIRECTIVE_FAILED: "workflow_directive_failed"
} as const);

export interface WorkflowManagedTaskSubmitRequest {
  readonly requestId: string;
  readonly endpointId: string;
  readonly capabilityId: string;
  readonly workspaceId?: string;
  readonly input: WorkflowJson;
}

export interface WorkflowManagedTaskView {
  readonly taskId: string;
  readonly state: string;
  readonly result?: WorkflowJson;
  readonly errorCode?: string;
}

export interface WorkflowManagedTaskPort {
  submit(request: WorkflowManagedTaskSubmitRequest): Promise<{ readonly taskId: string }>;
  inspect?(taskId: string): Promise<WorkflowManagedTaskView | null>;
}

export type WorkflowEventPublisher = (eventName: string, payload: WorkflowJson) => Promise<void> | void;

export interface WorkflowOrchestrationRuntimeOptions {
  readonly store: WorkflowOrchestrationStore;
  readonly managedTasks: WorkflowManagedTaskPort;
  readonly publishEvent?: WorkflowEventPublisher;
  readonly now?: () => number;
}

export interface StartWorkflowRunOptions {
  readonly runId?: string;
  readonly definitionId: string;
  readonly input?: WorkflowJson;
  readonly roleBindings?: readonly WorkflowRoleBinding[];
  readonly nowMs?: number;
}

export type DefineWorkflowResult =
  | { readonly ok: true; readonly workflow: CompiledWorkflowGraph }
  | {
    readonly ok: false;
    readonly code: "workflow_definition_invalid";
    readonly issues: readonly { readonly code: string; readonly message: string; readonly path?: string }[];
  };

export type WorkflowRuntimeResult =
  | {
    readonly ok: true;
    readonly run: WorkflowRunState;
    readonly directives: readonly WorkflowDirective[];
    readonly idempotent: boolean;
    readonly submitted?: boolean;
  }
  | {
    readonly ok: false;
    readonly code: string;
    readonly message: string;
  };

export interface WorkflowOrchestrationRuntime {
  defineWorkflow(definition: unknown, options?: { readonly nowMs?: number }): DefineWorkflowResult;
  getWorkflow(definitionId: string): CompiledWorkflowGraph | null;
  listWorkflows(): readonly CompiledWorkflowGraph[];
  startRun(options: StartWorkflowRunOptions): Promise<WorkflowRuntimeResult>;
  claimStep(runId: string, input: ClaimWorkflowStepInput): Promise<WorkflowRuntimeResult>;
  submitStepResult(runId: string, input: SubmitWorkflowStepResultInput): Promise<WorkflowRuntimeResult>;
  failStep(runId: string, input: FailWorkflowStepInput): Promise<WorkflowRuntimeResult>;
  cancelRun(runId: string, input?: CancelWorkflowRunInput): Promise<WorkflowRuntimeResult>;
  reconcileRun(runId: string, options?: { readonly nowMs?: number }): Promise<WorkflowRuntimeResult>;
  redispatchRun(runId: string, options?: { readonly nowMs?: number }): Promise<WorkflowRuntimeResult>;
  getRun(runId: string): WorkflowRunState | null;
  listRuns(definitionId?: string): readonly WorkflowRunState[];
  close(): void;
}

export interface ManagedEndpointTaskService {
  submitTask(
    actor: ManagedActor,
    input: unknown,
    admissionContext?: Record<string, unknown>
  ): Promise<{ readonly task: { readonly taskId: string } }>;
  getTask(
    actor: ManagedActor,
    taskId: string
  ): Promise<{
    readonly task: {
      readonly taskId: string;
      readonly state: string;
      readonly result?: unknown;
      readonly errorCode?: string;
    };
  }>;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 48);
}

function stepExecutionIdFor(runId: string, stepId: string, attempt: number): string {
  return `wfs_${digest(`${runId}\u0000${stepId}\u0000${attempt}`).slice(0, 32)}`;
}

function dispatchRequestId(kind: WorkflowDispatchKind, runId: string, stepExecutionId: string): string {
  const prefix = kind === "endpoint" ? "wfd" : kind === "mcp_events" ? "wfe" : "wfa";
  return `${prefix}:${digest(`${runId}\u0000${stepExecutionId}\u0000${kind}`)}`;
}

function defaultRunId(): string {
  return `wfr_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(code: string, message: string): Extract<WorkflowRuntimeResult, { ok: false }> {
  return { ok: false, code, message };
}

function directiveEventPayload(
  directive: Exclude<WorkflowDirective, { type: "settle_run" }>
): WorkflowJson {
  return {
    runId: directive.runId,
    stepExecutionId: directive.stepExecutionId,
    stepId: directive.stepId,
    stepName: directive.stepName,
    role: directive.role,
    participantId: directive.participantId,
    input: directive.input,
    ...(directive.prompt !== undefined ? { prompt: directive.prompt } : {}),
    ...(directive.timeoutMs !== undefined ? { timeoutMs: directive.timeoutMs } : {})
  };
}

export function createWorkflowOrchestrationRuntime(
  options: WorkflowOrchestrationRuntimeOptions
): WorkflowOrchestrationRuntime {
  const { store, managedTasks } = options;
  const now = options.now ?? (() => Date.now());
  const publishEvent = options.publishEvent;

  const engineFor = (graph: CompiledWorkflowGraph): WorkflowEngine => createWorkflowEngine({
    graph,
    now,
    newStepExecutionId: ({ runId, stepId, attempt }) => stepExecutionIdFor(runId, stepId, attempt)
  });

  async function dispatchDirectives(
    runId: string,
    directives: readonly WorkflowDirective[],
    nowMs: number
  ): Promise<void> {
    for (const directive of directives) {
      if (directive.type === "settle_run") continue;
      const existing = store.dispatchForStep(runId, directive.stepExecutionId);
      if (existing) continue;
      if (directive.type === "dispatch_endpoint") {
        const requestId = dispatchRequestId("endpoint", runId, directive.stepExecutionId);
        const submitted = await managedTasks.submit({
          requestId,
          endpointId: directive.endpointId,
          capabilityId: directive.capabilityId,
          ...(directive.workspaceId !== undefined ? { workspaceId: directive.workspaceId } : {}),
          input: {
            workflow: {
              runId: directive.runId,
              stepExecutionId: directive.stepExecutionId,
              stepId: directive.stepId,
              stepName: directive.stepName,
              role: directive.role
            },
            input: directive.input,
            ...(directive.prompt !== undefined ? { prompt: directive.prompt } : {})
          }
        });
        const taskId = submitted && typeof submitted.taskId === "string" ? submitted.taskId : "";
        if (!taskId) throw new Error("Managed task dispatch did not return a task identifier.");
        store.recordDispatch({
          requestId,
          runId,
          stepExecutionId: directive.stepExecutionId,
          stepId: directive.stepId,
          participantId: directive.participantId,
          kind: "endpoint",
          taskId,
          createdAtMs: nowMs
        });
        continue;
      }
      const kind: WorkflowDispatchKind = directive.type === "emit_mcp_event" ? "mcp_events" : "approval";
      const eventName = directive.type === "emit_mcp_event"
        ? directive.eventName
        : "workflow.approval.requested";
      if (typeof publishEvent === "function") {
        await publishEvent(eventName, directiveEventPayload(directive));
      }
      store.recordDispatch({
        requestId: dispatchRequestId(kind, runId, directive.stepExecutionId),
        runId,
        stepExecutionId: directive.stepExecutionId,
        stepId: directive.stepId,
        participantId: directive.participantId,
        kind,
        taskId: null,
        createdAtMs: nowMs
      });
    }
  }

  async function persistAndDispatch(
    runId: string,
    result: Extract<ReturnType<WorkflowEngine["submitStepResult"]>, { ok: true }>,
    nowMs: number
  ): Promise<WorkflowRuntimeResult> {
    if (!result.idempotent) {
      store.putRun(result.state);
      try {
        await dispatchDirectives(runId, result.directives, nowMs);
      } catch (error) {
        return failure(WORKFLOW_RUNTIME_ERROR_CODES.DIRECTIVE_FAILED, errorMessage(error));
      }
    }
    return { ok: true, run: result.state, directives: result.directives, idempotent: result.idempotent };
  }

  async function startRun(input: StartWorkflowRunOptions): Promise<WorkflowRuntimeResult> {
    if (!input || typeof input.definitionId !== "string" || !input.definitionId) {
      return failure(WORKFLOW_RUNTIME_ERROR_CODES.WORKFLOW_NOT_FOUND, "definitionId is required.");
    }
    const definition = store.getDefinition(input.definitionId);
    if (!definition) {
      return failure(
        WORKFLOW_RUNTIME_ERROR_CODES.WORKFLOW_NOT_FOUND,
        `Workflow definition "${input.definitionId}" was not found.`
      );
    }
    const runId = input.runId ?? defaultRunId();
    const existing = store.getRun(runId);
    if (existing) {
      const requestedInput = input.input === undefined ? null : input.input;
      if (existing.definitionId !== input.definitionId
        || canonicalJson(existing.state.input) !== canonicalJson(requestedInput)) {
        return failure(WORKFLOW_RUNTIME_ERROR_CODES.RUN_CONFLICT, "Workflow run id is already bound to a different request.");
      }
      return { ok: true, run: existing.state, directives: [], idempotent: true };
    }
    const nowMs = input.nowMs ?? now();
    const engine = engineFor(definition.graph);
    const started = engine.startRun({
      runId,
      input: input.input,
      ...(input.roleBindings !== undefined ? { roleBindings: input.roleBindings } : {}),
      nowMs
    });
    if (!started.ok) return failure(started.code, started.message);
    store.putRun(started.state);
    try {
      await dispatchDirectives(runId, started.directives, nowMs);
    } catch (error) {
      return failure(WORKFLOW_RUNTIME_ERROR_CODES.DIRECTIVE_FAILED, errorMessage(error));
    }
    return { ok: true, run: started.state, directives: started.directives, idempotent: false };
  }

  async function runStepOperation(
    runId: string,
    operation: (engine: WorkflowEngine, state: WorkflowRunState) => ReturnType<WorkflowEngine["submitStepResult"]>,
    nowMs: number
  ): Promise<WorkflowRuntimeResult> {
    const record = store.getRun(runId);
    if (!record) {
      return failure(WORKFLOW_RUNTIME_ERROR_CODES.RUN_NOT_FOUND, `Workflow run "${runId}" was not found.`);
    }
    const definition = store.getDefinition(record.definitionId, record.definitionVersion);
    if (!definition) {
      return failure(WORKFLOW_RUNTIME_ERROR_CODES.WORKFLOW_NOT_FOUND, `Workflow definition "${record.definitionId}" was not found.`);
    }
    const result = operation(engineFor(definition.graph), record.state);
    if (!result.ok) return failure(result.code, result.message);
    return persistAndDispatch(runId, result, nowMs);
  }

  async function reconcileRun(runId: string, reconcileOptions: { readonly nowMs?: number } = {}): Promise<WorkflowRuntimeResult> {
    const record = store.getRun(runId);
    if (!record) {
      return failure(WORKFLOW_RUNTIME_ERROR_CODES.RUN_NOT_FOUND, `Workflow run "${runId}" was not found.`);
    }
    const definition = store.getDefinition(record.definitionId, record.definitionVersion);
    if (!definition) {
      return failure(WORKFLOW_RUNTIME_ERROR_CODES.WORKFLOW_NOT_FOUND, `Workflow definition "${record.definitionId}" was not found.`);
    }
    const active = activeWorkflowStep(definition.graph, record.state);
    if (!active || active.binding.kind !== "endpoint" || typeof managedTasks.inspect !== "function") {
      return { ok: true, run: record.state, directives: [], idempotent: true, submitted: false };
    }
    const dispatch = store.dispatchForStep(runId, active.execution.stepExecutionId);
    if (!dispatch?.taskId) {
      return { ok: true, run: record.state, directives: [], idempotent: true, submitted: false };
    }
    const view = await managedTasks.inspect(dispatch.taskId);
    if (!view) {
      return { ok: true, run: record.state, directives: [], idempotent: true, submitted: false };
    }
    const nowMs = reconcileOptions.nowMs ?? now();
    const engine = engineFor(definition.graph);
    const stepExecutionId = active.execution.stepExecutionId;
    let result: ReturnType<WorkflowEngine["submitStepResult"]>;
    if (view.state === "succeeded") {
      result = engine.submitStepResult(record.state, {
        stepExecutionId,
        status: "succeeded",
        ...(view.result !== undefined ? { output: view.result } : {}),
        nowMs
      });
    } else if (view.state === "failed" || view.state === "unknown") {
      result = engine.submitStepResult(record.state, {
        stepExecutionId,
        status: "failed",
        errorCode: view.errorCode ?? (view.state === "unknown" ? "managed_outcome_unknown" : "managed_task_failed"),
        nowMs
      });
    } else if (view.state === "cancelled") {
      result = engine.submitStepResult(record.state, { stepExecutionId, status: "cancelled", nowMs });
    } else {
      return { ok: true, run: record.state, directives: [], idempotent: true, submitted: false };
    }
    if (!result.ok) return failure(result.code, result.message);
    const persisted = await persistAndDispatch(runId, result, nowMs);
    if (!persisted.ok) return persisted;
    return { ...persisted, submitted: !result.idempotent };
  }

  return Object.freeze<WorkflowOrchestrationRuntime>({
    defineWorkflow(definition, defineOptions = {}) {
      const compiled = compileWorkflowDefinition(definition);
      if (!compiled.ok) {
        return {
          ok: false,
          code: "workflow_definition_invalid" as const,
          issues: compiled.issues.map((issue) => ({
            code: issue.code,
            message: issue.message,
            ...(issue.path !== undefined ? { path: issue.path } : {})
          }))
        };
      }
      store.putDefinition(compiled.graph, defineOptions.nowMs ?? now());
      return { ok: true, workflow: compiled.graph };
    },
    getWorkflow(definitionId) {
      return store.getDefinition(definitionId)?.graph ?? null;
    },
    listWorkflows() {
      return store.listDefinitions().map((record) => record.graph);
    },
    startRun,
    async claimStep(runId, input) {
      const record = store.getRun(runId);
      if (!record) {
        return failure(WORKFLOW_RUNTIME_ERROR_CODES.RUN_NOT_FOUND, `Workflow run "${runId}" was not found.`);
      }
      const definition = store.getDefinition(record.definitionId, record.definitionVersion);
      if (!definition) {
        return failure(WORKFLOW_RUNTIME_ERROR_CODES.WORKFLOW_NOT_FOUND, `Workflow definition "${record.definitionId}" was not found.`);
      }
      const result = engineFor(definition.graph).claimStep(record.state, input);
      if (!result.ok) return failure(result.code, result.message);
      if (!result.idempotent) store.putRun(result.state);
      return { ok: true, run: result.state, directives: result.directives, idempotent: result.idempotent };
    },
    async submitStepResult(runId, input) {
      return runStepOperation(
        runId,
        (engine, state) => engine.submitStepResult(state, input),
        input.nowMs ?? now()
      );
    },
    async failStep(runId, input) {
      return runStepOperation(
        runId,
        (engine, state) => engine.failStep(state, input),
        input.nowMs ?? now()
      );
    },
    async cancelRun(runId, input = {}) {
      return runStepOperation(
        runId,
        (engine, state) => engine.cancelRun(state, input),
        input.nowMs ?? now()
      );
    },
    reconcileRun,
    async redispatchRun(runId, redispatchOptions = {}) {
      const record = store.getRun(runId);
      if (!record) {
        return failure(WORKFLOW_RUNTIME_ERROR_CODES.RUN_NOT_FOUND, `Workflow run "${runId}" was not found.`);
      }
      const definition = store.getDefinition(record.definitionId, record.definitionVersion);
      if (!definition) {
        return failure(WORKFLOW_RUNTIME_ERROR_CODES.WORKFLOW_NOT_FOUND, `Workflow definition "${record.definitionId}" was not found.`);
      }
      const directives = engineFor(definition.graph).directivesForState(record.state);
      const nowMs = redispatchOptions.nowMs ?? now();
      try {
        await dispatchDirectives(runId, directives, nowMs);
      } catch (error) {
        return failure(WORKFLOW_RUNTIME_ERROR_CODES.DIRECTIVE_FAILED, errorMessage(error));
      }
      return { ok: true, run: record.state, directives, idempotent: true };
    },
    getRun(runId) {
      return store.getRun(runId)?.state ?? null;
    },
    listRuns(definitionId) {
      return store.listRuns(definitionId).map((record) => record.state);
    },
    close() {
      store.close();
    }
  });
}

export function createManagedEndpointTaskPort(options: {
  readonly service: ManagedEndpointTaskService;
  readonly actor: ManagedActor;
  readonly admissionContext?: () => Record<string, unknown>;
}): WorkflowManagedTaskPort {
  const { service, actor } = options;
  return {
    async submit(request) {
      const result = await service.submitTask(actor, {
        requestId: request.requestId,
        endpointId: request.endpointId,
        capabilityId: request.capabilityId,
        ...(request.workspaceId !== undefined ? { workspaceId: request.workspaceId } : {}),
        input: request.input
      }, options.admissionContext ? options.admissionContext() : {});
      const taskId = result?.task?.taskId;
      if (typeof taskId !== "string" || !taskId) {
        throw new Error("Managed endpoint task submission returned no task identifier.");
      }
      return { taskId };
    },
    async inspect(taskId) {
      const result = await service.getTask(actor, taskId);
      const task = result?.task;
      if (!task || typeof task.taskId !== "string" || typeof task.state !== "string") return null;
      return {
        taskId: task.taskId,
        state: task.state,
        ...(isWorkflowJsonValue(task.result) ? { result: task.result } : {}),
        ...(typeof task.errorCode === "string" && task.errorCode ? { errorCode: task.errorCode } : {})
      };
    }
  };
}
