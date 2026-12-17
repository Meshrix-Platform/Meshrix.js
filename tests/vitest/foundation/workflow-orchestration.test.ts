import { describe, expect, it } from "vitest";

import {
  compileWorkflowDefinition,
  type CompiledWorkflowGraph,
  type WorkflowDefinitionInput
} from "@meshrix/contracts/workflows";
import {
  WORKFLOW_ENGINE_ERROR_CODES,
  activeWorkflowStep,
  createWorkflowEngine,
  parseWorkflowRunState,
  type WorkflowEngine,
  type WorkflowEngineResult
} from "@meshrix/foundation/workflow/orchestration";

function compile(input: unknown): CompiledWorkflowGraph {
  const result = compileWorkflowDefinition(input);
  if (!result.ok) {
    throw new Error(`compileWorkflowDefinition failed: ${result.issues.map((issue) => issue.code).join(", ")}`);
  }
  return result.graph;
}

function mustEngine(graph: CompiledWorkflowGraph): WorkflowEngine {
  return createWorkflowEngine({ graph });
}

function ok(result: WorkflowEngineResult): Extract<WorkflowEngineResult, { ok: true }> {
  if (!result.ok) throw new Error(`Expected workflow engine success, got ${result.code}: ${result.message}`);
  return result;
}

function err(result: WorkflowEngineResult): Extract<WorkflowEngineResult, { ok: false }> {
  if (result.ok) throw new Error("Expected workflow engine failure.");
  return result;
}

const REWORK_DEFINITION: WorkflowDefinitionInput = {
  workflowId: "build-review-ship",
  name: "Build, Review and Ship",
  description: "Implement, get independent review, then request approval.",
  version: "1.0.0",
  maxSteps: 16,
  roles: [
    { key: "implementer", name: "Implementer" },
    { key: "reviewer", name: "Reviewer" },
    { key: "approver", name: "Approver" }
  ],
  roleBindings: [
    {
      role: "implementer",
      participantId: "endpoint-1",
      kind: "endpoint",
      capabilityId: "code.implement",
      workspaceId: "workspace-1"
    },
    { role: "reviewer", participantId: "agent-1", kind: "mcp_events", eventName: "workflow.step.ready" },
    { role: "approver", participantId: "pocket-approval", kind: "approval", approvalMethod: "pocket-approval" }
  ],
  steps: [
    {
      id: "implement",
      name: "Implement change",
      role: "implementer",
      description: "Write the requested change.",
      inputBindings: [{ target: "task", source: { from: "run_input", path: "task" } }],
      maxVisits: 3,
      timeoutMs: 600_000
    },
    {
      id: "review",
      name: "Independent review",
      role: "reviewer",
      inputBindings: [
        { target: "task", source: { from: "run_input", path: "task" } },
        { target: "implementation", source: { from: "step_output", stepId: "implement" } }
      ],
      maxVisits: 4,
      outputSchema: {
        type: "object",
        properties: {
          decision: { type: "string", enum: ["pass", "rework"] },
          notes: { type: "string" }
        },
        required: ["decision"],
        additionalProperties: false
      }
    },
    { id: "ship", name: "Pocket approval", role: "approver", maxVisits: 1 }
  ],
  transitions: [
    { from: "implement", to: "review", onStatus: "succeeded" },
    { from: "implement", to: "failed", onStatus: "failed" },
    { from: "implement", to: "cancelled", onStatus: "cancelled" },
    { from: "review", to: "implement", onStatus: "succeeded", when: { op: "eq", path: "decision", value: "rework" } },
    { from: "review", to: "ship", onStatus: "succeeded", when: { op: "eq", path: "decision", value: "pass" } },
    { from: "review", to: "failed", onStatus: "failed" },
    { from: "review", to: "cancelled", onStatus: "cancelled" },
    { from: "ship", to: "completed", onStatus: "succeeded" },
    { from: "ship", to: "failed", onStatus: "failed" },
    { from: "ship", to: "cancelled", onStatus: "cancelled" }
  ]
};

const REWORK_ENGINE = mustEngine(compile(REWORK_DEFINITION));

function startedReworkRun(runId = "run-1") {
  return ok(REWORK_ENGINE.startRun({ runId, input: { task: "fix header" }, nowMs: 1_000 }));
}

function walkToCompleted(): Extract<WorkflowEngineResult, { ok: true }> {
  const started = startedReworkRun("run-complete");
  const afterImplement = ok(REWORK_ENGINE.submitStepResult(started.state, {
    stepExecutionId: started.state.currentStepExecutionId ?? "",
    status: "succeeded",
    output: { summary: "patched" },
    nowMs: 1_100
  }));
  const afterReview = ok(REWORK_ENGINE.submitStepResult(afterImplement.state, {
    stepExecutionId: afterImplement.state.currentStepExecutionId ?? "",
    status: "succeeded",
    output: { decision: "pass" },
    nowMs: 1_200
  }));
  return ok(REWORK_ENGINE.submitStepResult(afterReview.state, {
    stepExecutionId: afterReview.state.currentStepExecutionId ?? "",
    status: "succeeded",
    nowMs: 1_300
  }));
}

describe("workflow orchestration engine", () => {
  it("starts a run at the entry step and emits the endpoint dispatch directive", () => {
    const started = startedReworkRun();
    expect(started.idempotent).toBe(false);
    expect(started.state.status).toBe("running");
    expect(started.state.runId).toBe("run-1");
    expect(started.state.definitionId).toBe("build-review-ship");
    expect(started.state.definitionVersion).toBe("1.0.0");
    expect(started.state.currentStepId).toBe("implement");
    expect(started.state.currentStepExecutionId).toBe("run-1:implement:1");
    expect(started.state.stepCount).toBe(1);
    expect(started.state.visits).toEqual({ implement: 1 });
    expect(started.state.outputs).toEqual({});
    expect(started.state.input).toEqual({ task: "fix header" });
    expect(started.state.createdAtMs).toBe(1_000);
    expect(started.state.executions).toHaveLength(1);
    expect(started.state.executions[0]).toMatchObject({
      stepExecutionId: "run-1:implement:1",
      stepId: "implement",
      stepName: "Implement change",
      role: "implementer",
      attempt: 1,
      status: "pending",
      participantId: "endpoint-1",
      participantKind: "endpoint",
      input: { task: "fix header" },
      createdAtMs: 1_000
    });
    expect(started.directives).toEqual([
      {
        type: "dispatch_endpoint",
        runId: "run-1",
        stepExecutionId: "run-1:implement:1",
        stepId: "implement",
        stepName: "Implement change",
        role: "implementer",
        participantId: "endpoint-1",
        endpointId: "endpoint-1",
        capabilityId: "code.implement",
        workspaceId: "workspace-1",
        input: { task: "fix header" },
        timeoutMs: 600_000
      }
    ]);
  });

  it("claims the active step idempotently and rejects conflicting claimants", () => {
    const started = startedReworkRun("run-claim");
    const executionId = started.state.currentStepExecutionId ?? "";
    const claimed = ok(REWORK_ENGINE.claimStep(started.state, {
      stepExecutionId: executionId,
      claimant: "endpoint:endpoint-1",
      nowMs: 1_100
    }));
    expect(claimed.idempotent).toBe(false);
    expect(claimed.directives).toEqual([]);
    expect(claimed.state.executions[0]).toMatchObject({
      stepExecutionId: executionId,
      status: "claimed",
      claimant: "endpoint:endpoint-1",
      claimedAtMs: 1_100
    });
    const reclaimed = ok(REWORK_ENGINE.claimStep(claimed.state, {
      stepExecutionId: executionId,
      claimant: "endpoint:endpoint-1"
    }));
    expect(reclaimed.idempotent).toBe(true);
    expect(reclaimed.state).toBe(claimed.state);
    expect(reclaimed.directives).toEqual([]);
    const conflict = err(REWORK_ENGINE.claimStep(claimed.state, {
      stepExecutionId: executionId,
      claimant: "endpoint:other"
    }));
    expect(conflict.code).toBe(WORKFLOW_ENGINE_ERROR_CODES.STEP_CLAIM_CONFLICT);
  });

  it("routes through rework, review, approval and completes the run", () => {
    const started = startedReworkRun("run-loop");
    const afterImplement = ok(REWORK_ENGINE.submitStepResult(started.state, {
      stepExecutionId: started.state.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { summary: "patched header" },
      nowMs: 1_100
    }));
    expect(afterImplement.state.currentStepId).toBe("review");
    expect(afterImplement.state.currentStepExecutionId).toBe("run-loop:review:1");
    expect(afterImplement.state.stepCount).toBe(2);
    expect(afterImplement.state.outputs).toEqual({ implement: { summary: "patched header" } });
    expect(afterImplement.directives).toEqual([
      {
        type: "emit_mcp_event",
        runId: "run-loop",
        stepExecutionId: "run-loop:review:1",
        stepId: "review",
        stepName: "Independent review",
        role: "reviewer",
        participantId: "agent-1",
        eventName: "workflow.step.ready",
        input: { task: "fix header", implementation: { summary: "patched header" } }
      }
    ]);

    const rework = ok(REWORK_ENGINE.submitStepResult(afterImplement.state, {
      stepExecutionId: afterImplement.state.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { decision: "rework", notes: "add a regression test" },
      nowMs: 1_200
    }));
    expect(rework.state.currentStepId).toBe("implement");
    expect(rework.state.currentStepExecutionId).toBe("run-loop:implement:2");
    expect(rework.state.visits).toEqual({ implement: 2, review: 1 });
    expect(rework.state.stepCount).toBe(3);
    expect(rework.directives[0]).toMatchObject({
      type: "dispatch_endpoint",
      stepExecutionId: "run-loop:implement:2",
      endpointId: "endpoint-1",
      capabilityId: "code.implement",
      input: { task: "fix header" }
    });
    const secondImplementation = rework.state.executions[2];
    expect(secondImplementation).toMatchObject({ stepId: "implement", attempt: 2, status: "pending" });

    const afterSecondImplement = ok(REWORK_ENGINE.submitStepResult(rework.state, {
      stepExecutionId: rework.state.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { summary: "patched header and test" },
      nowMs: 1_300
    }));
    expect(afterSecondImplement.state.currentStepExecutionId).toBe("run-loop:review:2");
    expect(afterSecondImplement.state.visits).toEqual({ implement: 2, review: 2 });
    expect(afterSecondImplement.directives[0]).toMatchObject({
      type: "emit_mcp_event",
      stepExecutionId: "run-loop:review:2",
      input: { task: "fix header", implementation: { summary: "patched header and test" } }
    });

    const pass = ok(REWORK_ENGINE.submitStepResult(afterSecondImplement.state, {
      stepExecutionId: afterSecondImplement.state.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { decision: "pass" },
      nowMs: 1_400
    }));
    expect(pass.state.currentStepId).toBe("ship");
    expect(pass.state.currentStepExecutionId).toBe("run-loop:ship:1");
    expect(pass.directives).toEqual([
      {
        type: "request_approval",
        runId: "run-loop",
        stepExecutionId: "run-loop:ship:1",
        stepId: "ship",
        stepName: "Pocket approval",
        role: "approver",
        participantId: "pocket-approval",
        approvalMethod: "pocket-approval",
        input: {
          runInput: { task: "fix header" },
          outputs: {
            implement: { summary: "patched header and test" },
            review: { decision: "pass" }
          }
        }
      }
    ]);

    const completed = ok(REWORK_ENGINE.submitStepResult(pass.state, {
      stepExecutionId: pass.state.currentStepExecutionId ?? "",
      status: "succeeded",
      nowMs: 1_500
    }));
    expect(completed.state.status).toBe("completed");
    expect(completed.state.currentStepId).toBeNull();
    expect(completed.state.currentStepExecutionId).toBeNull();
    expect(completed.state.completedAtMs).toBe(1_500);
    expect(completed.state.outputs.ship).toBeNull();
    expect(completed.directives).toEqual([
      { type: "settle_run", runId: "run-loop", status: "completed", stepId: "ship" }
    ]);
    expect(activeWorkflowStep(REWORK_ENGINE.graph, completed.state)).toBeNull();
    expect(REWORK_ENGINE.directivesForState(completed.state)).toEqual([
      { type: "settle_run", runId: "run-loop", status: "completed" }
    ]);
  });

  it("replays an identical submission idempotently and rejects a conflicting outcome", () => {
    const started = startedReworkRun("run-idem");
    const executionId = started.state.currentStepExecutionId ?? "";
    const submission = {
      stepExecutionId: executionId,
      status: "succeeded" as const,
      output: { summary: "patched" },
      note: "done"
    };
    const first = ok(REWORK_ENGINE.submitStepResult(started.state, submission));
    const replay = ok(REWORK_ENGINE.submitStepResult(first.state, submission));
    expect(replay.idempotent).toBe(true);
    expect(replay.state).toBe(first.state);
    expect(replay.directives).toEqual([]);
    const conflict = err(REWORK_ENGINE.submitStepResult(first.state, {
      stepExecutionId: executionId,
      status: "succeeded",
      output: { summary: "different patch" },
      note: "done"
    }));
    expect(conflict.code).toBe(WORKFLOW_ENGINE_ERROR_CODES.STEP_OUTCOME_CONFLICT);
  });

  it("fails the run when the rework target exceeds maxVisits", () => {
    const graph = compile({
      ...REWORK_DEFINITION,
      workflowId: "bounded-visits",
      steps: REWORK_DEFINITION.steps?.map((step) =>
        step.id === "implement" ? { ...step, maxVisits: 1 } : step)
    });
    const engine = mustEngine(graph);
    const started = ok(engine.startRun({ runId: "run-visits", input: { task: "fix header" } }));
    const afterImplement = ok(engine.submitStepResult(started.state, {
      stepExecutionId: started.state.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { summary: "patched" }
    }));
    const blocked = ok(engine.submitStepResult(afterImplement.state, {
      stepExecutionId: afterImplement.state.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { decision: "rework" }
    }));
    expect(blocked.state.status).toBe("failed");
    expect(blocked.state.statusReason).toBe("max_visits_exceeded");
    expect(blocked.state.currentStepId).toBeNull();
    expect(blocked.directives).toEqual([
      { type: "settle_run", runId: "run-visits", status: "failed", reason: "max_visits_exceeded", stepId: "review" }
    ]);
  });

  it("fails the run when the maxSteps budget would be exceeded", () => {
    const graph = compile({
      ...REWORK_DEFINITION,
      workflowId: "bounded-steps",
      maxSteps: 1
    });
    const engine = mustEngine(graph);
    const started = ok(engine.startRun({ runId: "run-steps", input: { task: "fix header" } }));
    const blocked = ok(engine.submitStepResult(started.state, {
      stepExecutionId: started.state.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { summary: "patched" }
    }));
    expect(blocked.state.status).toBe("failed");
    expect(blocked.state.statusReason).toBe("max_steps_exceeded");
    expect(blocked.directives).toEqual([
      { type: "settle_run", runId: "run-steps", status: "failed", reason: "max_steps_exceeded", stepId: "implement" }
    ]);
  });

  it("fails the run when no transition matches the outcome", () => {
    const graph = compile({
      workflowId: "unmatched-branch",
      roles: [{ key: "worker" }],
      roleBindings: [{ role: "worker", participantId: "endpoint-1", kind: "endpoint", capabilityId: "code.implement" }],
      steps: [{ id: "judge", role: "worker" }],
      transitions: [
        { from: "judge", to: "completed", onStatus: "succeeded", when: { op: "eq", path: "decision", value: "pass" } }
      ]
    });
    const engine = mustEngine(graph);
    const started = ok(engine.startRun({ runId: "run-unmatched" }));
    const unmatched = ok(engine.submitStepResult(started.state, {
      stepExecutionId: started.state.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { decision: "unknown" }
    }));
    expect(unmatched.state.status).toBe("failed");
    expect(unmatched.state.statusReason).toBe("transition_unmatched");
    expect(unmatched.directives).toEqual([
      { type: "settle_run", runId: "run-unmatched", status: "failed", reason: "transition_unmatched", stepId: "judge" }
    ]);
  });

  it("validates step output against the declared schema", () => {
    const started = startedReworkRun("run-schema");
    const afterImplement = ok(REWORK_ENGINE.submitStepResult(started.state, {
      stepExecutionId: started.state.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { summary: "patched" }
    }));
    const reviewExecutionId = afterImplement.state.currentStepExecutionId ?? "";
    const wrongEnum = err(REWORK_ENGINE.submitStepResult(afterImplement.state, {
      stepExecutionId: reviewExecutionId,
      status: "succeeded",
      output: { decision: "maybe" }
    }));
    expect(wrongEnum.code).toBe(WORKFLOW_ENGINE_ERROR_CODES.STEP_OUTPUT_SCHEMA_MISMATCH);
    const missingDecision = err(REWORK_ENGINE.submitStepResult(afterImplement.state, {
      stepExecutionId: reviewExecutionId,
      status: "succeeded",
      output: { notes: "missing the required decision" }
    }));
    expect(missingDecision.code).toBe(WORKFLOW_ENGINE_ERROR_CODES.STEP_OUTPUT_SCHEMA_MISMATCH);
    const noOutput = err(REWORK_ENGINE.submitStepResult(afterImplement.state, {
      stepExecutionId: reviewExecutionId,
      status: "succeeded"
    }));
    expect(noOutput.code).toBe(WORKFLOW_ENGINE_ERROR_CODES.STEP_OUTPUT_SCHEMA_MISMATCH);
    const extraField = err(REWORK_ENGINE.submitStepResult(afterImplement.state, {
      stepExecutionId: reviewExecutionId,
      status: "succeeded",
      output: { decision: "pass", extra: true }
    }));
    expect(extraField.code).toBe(WORKFLOW_ENGINE_ERROR_CODES.STEP_OUTPUT_SCHEMA_MISMATCH);
    const rejected = err(REWORK_ENGINE.submitStepResult(afterImplement.state, {
      stepExecutionId: reviewExecutionId,
      status: "succeeded",
      output: { decision: 7 }
    }));
    expect(rejected.code).toBe(WORKFLOW_ENGINE_ERROR_CODES.STEP_OUTPUT_SCHEMA_MISMATCH);
    const accepted = ok(REWORK_ENGINE.submitStepResult(afterImplement.state, {
      stepExecutionId: reviewExecutionId,
      status: "succeeded",
      output: { decision: "rework", notes: "tighten naming" }
    }));
    expect(accepted.state.currentStepId).toBe("implement");
  });

  it("accepts run-level role binding overrides without changing the role contract", () => {
    const started = ok(REWORK_ENGINE.startRun({
      runId: "run-rename",
      input: { task: "fix header" },
      roleBindings: [{ role: "reviewer", participantId: "agent-renamed", kind: "mcp_events" }]
    }));
    expect(started.state.bindings.reviewer).toEqual({
      role: "reviewer",
      participantId: "agent-renamed",
      kind: "mcp_events"
    });
    const afterImplement = ok(REWORK_ENGINE.submitStepResult(started.state, {
      stepExecutionId: started.state.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { summary: "patched" }
    }));
    expect(afterImplement.state.executions[1]).toMatchObject({
      stepId: "review",
      role: "reviewer",
      participantId: "agent-renamed",
      participantKind: "mcp_events"
    });
    expect(afterImplement.directives[0]).toMatchObject({
      type: "emit_mcp_event",
      eventName: "workflow.step.ready",
      participantId: "agent-renamed",
      role: "reviewer"
    });
  });

  it("supports the default MCP event name when the binding omits one", () => {
    const graph = compile({
      ...REWORK_DEFINITION,
      workflowId: "default-event",
      roleBindings: [
        REWORK_DEFINITION.roleBindings?.[0],
        { role: "reviewer", participantId: "agent-2", kind: "mcp_events" },
        REWORK_DEFINITION.roleBindings?.[2]
      ]
    });
    const engine = mustEngine(graph);
    const started = ok(engine.startRun({ runId: "run-default-event" }));
    const afterImplement = ok(engine.submitStepResult(started.state, {
      stepExecutionId: started.state.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { summary: "patched" }
    }));
    expect(afterImplement.directives[0]).toMatchObject({
      type: "emit_mcp_event",
      eventName: "workflow.step.ready",
      participantId: "agent-2"
    });
  });

  it("routes failures to a failed transition with the error context", () => {
    const started = startedReworkRun("run-fail");
    const executionId = started.state.currentStepExecutionId ?? "";
    const failed = ok(REWORK_ENGINE.failStep(started.state, {
      stepExecutionId: executionId,
      errorCode: "device_offline",
      note: "endpoint is unavailable",
      nowMs: 1_200
    }));
    expect(failed.state.status).toBe("failed");
    expect(failed.state.executions[0]).toMatchObject({
      status: "failed",
      errorCode: "device_offline",
      note: "endpoint is unavailable",
      completedAtMs: 1_200
    });
    expect(failed.directives).toEqual([
      { type: "settle_run", runId: "run-fail", status: "failed", stepId: "implement" }
    ]);
  });

  it("condition context exposes visits, step count and error code to transitions", () => {
    const graph = compile({
      workflowId: "context-branch",
      roles: [{ key: "worker" }],
      roleBindings: [{ role: "worker", participantId: "endpoint-1", kind: "endpoint", capabilityId: "code.implement" }],
      steps: [
        { id: "attempt", role: "worker", maxVisits: 2 },
        { id: "escalate", role: "worker", maxVisits: 1 }
      ],
      transitions: [
        { from: "attempt", to: "escalate", onStatus: "succeeded", when: { op: "eq", path: "$visits.attempt", value: 1 } },
        { from: "attempt", to: "completed", onStatus: "succeeded", when: { op: "eq", path: "$visits.attempt", value: 2 } },
        { from: "escalate", to: "completed", onStatus: "succeeded", when: { op: "eq", path: "$stepCount", value: 2 } }
      ]
    });
    const engine = mustEngine(graph);
    const started = ok(engine.startRun({ runId: "run-context" }));
    const first = ok(engine.submitStepResult(started.state, {
      stepExecutionId: started.state.currentStepExecutionId ?? "",
      status: "succeeded"
    }));
    expect(first.state.currentStepId).toBe("escalate");
    const finished = ok(engine.submitStepResult(first.state, {
      stepExecutionId: first.state.currentStepExecutionId ?? "",
      status: "succeeded"
    }));
    expect(finished.state.status).toBe("completed");
  });

  it("cancels a running run once and keeps the cancellation idempotent", () => {
    const started = startedReworkRun("run-cancel");
    const claimed = ok(REWORK_ENGINE.claimStep(started.state, {
      stepExecutionId: started.state.currentStepExecutionId ?? "",
      claimant: "endpoint:endpoint-1"
    }));
    const cancelled = ok(REWORK_ENGINE.cancelRun(claimed.state, { reason: "operator cancelled", nowMs: 1_500 }));
    expect(cancelled.state.status).toBe("cancelled");
    expect(cancelled.state.statusReason).toBe("operator cancelled");
    expect(cancelled.state.currentStepId).toBeNull();
    expect(cancelled.state.completedAtMs).toBe(1_500);
    expect(cancelled.state.executions[0]).toMatchObject({ status: "cancelled", completedAtMs: 1_500 });
    expect(cancelled.directives).toEqual([
      { type: "settle_run", runId: "run-cancel", status: "cancelled", reason: "operator cancelled", stepId: "implement" }
    ]);
    const again = ok(REWORK_ENGINE.cancelRun(cancelled.state));
    expect(again.idempotent).toBe(true);
    expect(again.state).toBe(cancelled.state);
    expect(again.directives).toEqual([]);
    const terminal = err(REWORK_ENGINE.cancelRun(walkToCompleted().state));
    expect(terminal.code).toBe(WORKFLOW_ENGINE_ERROR_CODES.RUN_TERMINAL);
  });

  it("round-trips persisted run state and rejects invalid projections", () => {
    const started = startedReworkRun("run-parse");
    const afterImplement = ok(REWORK_ENGINE.submitStepResult(started.state, {
      stepExecutionId: started.state.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { summary: "patched" },
      note: "implemented"
    }));
    const serialized = JSON.parse(JSON.stringify(afterImplement.state)) as Record<string, unknown>;
    const parsed = parseWorkflowRunState(serialized);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.state).toEqual(afterImplement.state);
    expect(activeWorkflowStep(REWORK_ENGINE.graph, parsed.state)).toMatchObject({
      step: { id: "review" },
      binding: { participantId: "agent-1", kind: "mcp_events" }
    });
    expect(parseWorkflowRunState({ ...serialized, protocol: "meshrix.workflow/0" }).ok).toBe(false);
    expect(parseWorkflowRunState({ ...serialized, schemaVersion: "v0" }).ok).toBe(false);
    expect(parseWorkflowRunState({ ...serialized, status: "paused" }).ok).toBe(false);
    expect(parseWorkflowRunState({
      ...serialized,
      executions: [{ ...((serialized.executions as unknown[])[0] as object), status: "bogus" }]
    }).ok).toBe(false);
    expect(parseWorkflowRunState(null).ok).toBe(false);
  });

  it("rejects invalid start inputs, incomplete bindings and unknown executions", () => {
    expect(err(REWORK_ENGINE.startRun({ runId: "bad id!" })).code).toBe(WORKFLOW_ENGINE_ERROR_CODES.INVALID_RUN_ID);
    expect(err(REWORK_ENGINE.startRun({ runId: "run-bad-input", input: Number.NaN })).code).toBe(
      WORKFLOW_ENGINE_ERROR_CODES.INVALID_RUN_INPUT
    );
    expect(
      err(REWORK_ENGINE.startRun({
        runId: "run-bad-binding",
        roleBindings: [{ role: "ghost", participantId: "x", kind: "endpoint" }]
      })).code
    ).toBe(WORKFLOW_ENGINE_ERROR_CODES.INVALID_ROLE_BINDING);
    const unbound = mustEngine(compile({
      workflowId: "unbound-roles",
      roles: [{ key: "worker" }],
      steps: [{ id: "only", role: "worker" }],
      transitions: [{ from: "only", to: "completed" }]
    }));
    expect(err(unbound.startRun({ runId: "run-unbound" })).code).toBe(
      WORKFLOW_ENGINE_ERROR_CODES.MISSING_ROLE_BINDING
    );
    const started = startedReworkRun("run-missing");
    expect(err(REWORK_ENGINE.claimStep(started.state, {
      stepExecutionId: "run-missing:ghost:1",
      claimant: "claimant-1"
    })).code).toBe(WORKFLOW_ENGINE_ERROR_CODES.STEP_NOT_FOUND);
    expect(err(REWORK_ENGINE.claimStep(started.state, {
      stepExecutionId: started.state.currentStepExecutionId ?? "",
      claimant: ""
    })).code).toBe(WORKFLOW_ENGINE_ERROR_CODES.STEP_INPUT_INVALID);
    expect(err(REWORK_ENGINE.submitStepResult(started.state, {
      stepExecutionId: started.state.currentStepExecutionId ?? "",
      status: "failed",
      note: "line\nbreak"
    })).code).toBe(WORKFLOW_ENGINE_ERROR_CODES.STEP_INPUT_INVALID);
  });
});

describe("workflow orchestration with linear stages", () => {
  it("runs a compiled linear stage workflow across endpoint, MCP event and approval stages", () => {
    const graph = compile({
      workflowId: "staged-flow",
      stages: [
        { id: "build", name: "Build", kind: "endpoint", target: "endpoint-1", capabilityId: "code.implement" },
        { id: "verify", name: "Verify", kind: "mcp_event", target: "reviewer-agent", eventName: "workflow.step.ready" },
        { id: "ship", name: "Ship", kind: "approval", target: "pocket-approval", requireApproval: true }
      ]
    });
    const engine = mustEngine(graph);
    const started = ok(engine.startRun({ runId: "run-stage" }));
    expect(started.directives[0]).toMatchObject({
      type: "dispatch_endpoint",
      stepId: "build",
      endpointId: "endpoint-1",
      capabilityId: "code.implement"
    });
    const afterBuild = ok(engine.submitStepResult(started.state, {
      stepExecutionId: started.state.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { commit: "abc123" }
    }));
    expect(afterBuild.directives[0]).toMatchObject({
      type: "emit_mcp_event",
      stepId: "verify",
      participantId: "reviewer-agent",
      eventName: "workflow.step.ready"
    });
    const afterVerify = ok(engine.submitStepResult(afterBuild.state, {
      stepExecutionId: afterBuild.state.currentStepExecutionId ?? "",
      status: "succeeded"
    }));
    expect(afterVerify.directives[0]).toMatchObject({
      type: "request_approval",
      stepId: "ship",
      participantId: "pocket-approval",
      approvalMethod: "pocket-approval"
    });
    const completed = ok(engine.submitStepResult(afterVerify.state, {
      stepExecutionId: afterVerify.state.currentStepExecutionId ?? "",
      status: "succeeded"
    }));
    expect(completed.state.status).toBe("completed");
    expect(completed.directives).toEqual([
      { type: "settle_run", runId: "run-stage", status: "completed", stepId: "ship" }
    ]);
  });

  it("runs an inserted approval gate before a gated endpoint stage", () => {
    const graph = compile({
      workflowId: "gated-stage-flow",
      stages: [
        {
          id: "build",
          name: "Build",
          kind: "endpoint",
          target: "endpoint-1",
          capabilityId: "code.implement",
          requireApproval: true,
          approvalMethod: "pocket-approval"
        }
      ]
    });
    const engine = mustEngine(graph);
    const started = ok(engine.startRun({ runId: "run-gated" }));
    expect(started.state.currentStepId).toBe("build.approval");
    expect(started.directives[0]).toMatchObject({
      type: "request_approval",
      stepId: "build.approval",
      participantId: "approval:build",
      approvalMethod: "pocket-approval"
    });
    const approved = ok(engine.submitStepResult(started.state, {
      stepExecutionId: started.state.currentStepExecutionId ?? "",
      status: "succeeded"
    }));
    expect(approved.state.currentStepId).toBe("build");
    expect(approved.directives[0]).toMatchObject({
      type: "dispatch_endpoint",
      stepId: "build",
      endpointId: "endpoint-1",
      capabilityId: "code.implement"
    });
    const completed = ok(engine.submitStepResult(approved.state, {
      stepExecutionId: approved.state.currentStepExecutionId ?? "",
      status: "succeeded"
    }));
    expect(completed.state.status).toBe("completed");
  });
});
