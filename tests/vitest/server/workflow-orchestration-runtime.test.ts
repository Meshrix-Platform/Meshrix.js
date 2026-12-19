import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ManagedActor } from "@meshrix/contracts/managed-endpoints";
import type {
  WorkflowDefinitionInput,
  WorkflowJson
} from "@meshrix/contracts/workflows";
import {
  WORKFLOW_RUNTIME_ERROR_CODES,
  createManagedEndpointTaskPort,
  createWorkflowOrchestrationRuntime,
  openWorkflowOrchestrationStore,
  type WorkflowManagedTaskPort,
  type WorkflowManagedTaskSubmitRequest,
  type WorkflowManagedTaskView,
  type WorkflowOrchestrationRuntime,
  type WorkflowOrchestrationStore
} from "@meshrix/server-runtime/workflow-orchestration";

interface Fixture {
  readonly dir: string;
  readonly store: WorkflowOrchestrationStore;
  readonly runtime: WorkflowOrchestrationRuntime;
  readonly events: Array<{ readonly eventName: string; readonly payload: WorkflowJson }>;
  readonly submitted: WorkflowManagedTaskSubmitRequest[];
  readonly taskStates: Map<string, WorkflowManagedTaskView>;
}

const fixtures: Fixture[] = [];

async function createFixture(): Promise<Fixture> {
  const dir = await mkdtemp(path.join(tmpdir(), "meshrix-workflow-runtime-"));
  const store = openWorkflowOrchestrationStore({ databasePath: path.join(dir, "workflow-orchestration.db") });
  const events: Array<{ readonly eventName: string; readonly payload: WorkflowJson }> = [];
  const submitted: WorkflowManagedTaskSubmitRequest[] = [];
  const taskStates = new Map<string, WorkflowManagedTaskView>();
  const managedTasks: WorkflowManagedTaskPort = {
    async submit(request) {
      submitted.push(request);
      const taskId = `mtask_${submitted.length}`;
      taskStates.set(taskId, { taskId, state: "pending" });
      return { taskId };
    },
    async inspect(taskId) {
      return taskStates.get(taskId) ?? null;
    }
  };
  const runtime = createWorkflowOrchestrationRuntime({
    store,
    managedTasks,
    publishEvent: (eventName, payload) => {
      events.push({ eventName, payload });
    },
    now: () => 1_700_000_000_000
  });
  const fixture: Fixture = { dir, store, runtime, events, submitted, taskStates };
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  const errors: unknown[] = [];
  for (const fixture of fixtures.splice(0)) {
    try { fixture.store.close(); } catch (error) { errors.push(error); }
    try { await rm(fixture.dir, { recursive: true, force: true }); } catch (error) { errors.push(error); }
  }
  if (errors.length > 0) throw new AggregateError(errors, "Workflow runtime fixture cleanup failed.");
});

const REWORK_DEFINITION: WorkflowDefinitionInput = {
  workflowId: "runtime-rework",
  name: "Runtime rework flow",
  version: "1.0.0",
  maxSteps: 16,
  roles: [{ key: "implementer" }, { key: "reviewer", name: "Independent reviewer" }],
  roleBindings: [
    {
      role: "implementer",
      participantId: "endpoint-1",
      kind: "endpoint",
      capabilityId: "code.implement",
      workspaceId: "workspace-1"
    },
    { role: "reviewer", participantId: "agent-1", kind: "mcp_events", eventName: "workflow.step.ready" }
  ],
  steps: [
    {
      id: "implement",
      name: "Implement change",
      role: "implementer",
      inputBindings: [{ target: "task", source: { from: "run_input", path: "task" } }],
      maxVisits: 3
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
    }
  ],
  transitions: [
    { from: "implement", to: "review", onStatus: "succeeded" },
    { from: "implement", to: "failed", onStatus: "failed" },
    { from: "implement", to: "cancelled", onStatus: "cancelled" },
    { from: "review", to: "implement", onStatus: "succeeded", when: { op: "eq", path: "decision", value: "rework" } },
    { from: "review", to: "completed", onStatus: "succeeded", when: { op: "eq", path: "decision", value: "pass" } },
    { from: "review", to: "failed", onStatus: "failed" },
    { from: "review", to: "cancelled", onStatus: "cancelled" }
  ]
};

const STAGE_DEFINITION = {
  workflowId: "runtime-stages",
  name: "Runtime staged flow",
  stages: [
    { id: "build", name: "Build", kind: "endpoint", target: "endpoint-1", capabilityId: "code.implement" },
    { id: "verify", name: "Verify", kind: "mcp_event", target: "reviewer-agent", eventName: "workflow.step.ready" },
    { id: "ship", name: "Ship", kind: "approval", target: "pocket-approval", requireApproval: true }
  ]
} as const;

describe("workflow orchestration runtime", () => {
  it("defines, stores and lists compiled workflows and rejects invalid definitions", async () => {
    const fixture = await createFixture();
    const defined = fixture.runtime.defineWorkflow(REWORK_DEFINITION, { nowMs: 1_000 });
    expect(defined.ok).toBe(true);
    if (!defined.ok) return;
    expect(defined.workflow.definitionId).toBe("runtime-rework");
    expect(fixture.runtime.getWorkflow("runtime-rework")?.definitionId).toBe("runtime-rework");
    expect(fixture.runtime.getWorkflow("missing")).toBeNull();
    expect(fixture.runtime.listWorkflows().map((workflow) => workflow.definitionId)).toEqual(["runtime-rework"]);
    const invalid = fixture.runtime.defineWorkflow({ workflowId: "bad" });
    expect(invalid.ok).toBe(false);
    if (invalid.ok) return;
    expect(invalid.code).toBe("workflow_definition_invalid");
    expect(invalid.issues.map((issue) => issue.code)).toContain("missing_steps");
  });

  it("starts a run, dispatches a managed task and replays start idempotently", async () => {
    const fixture = await createFixture();
    fixture.runtime.defineWorkflow(REWORK_DEFINITION);
    const started = await fixture.runtime.startRun({
      runId: "run-runtime-1",
      definitionId: "runtime-rework",
      input: { task: "fix header" },
      nowMs: 1_000
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.idempotent).toBe(false);
    expect(started.run.status).toBe("running");
    expect(started.run.currentStepId).toBe("implement");
    const executionId = started.run.currentStepExecutionId ?? "";
    expect(executionId).toMatch(/^wfs_[0-9a-f]{32}$/);
    expect(fixture.submitted).toHaveLength(1);
    const request = fixture.submitted[0];
    expect(request.requestId).toMatch(/^wfd:[0-9a-f]{48}$/);
    expect(request.endpointId).toBe("endpoint-1");
    expect(request.capabilityId).toBe("code.implement");
    expect(request.workspaceId).toBe("workspace-1");
    expect(request.input).toMatchObject({
      workflow: {
        runId: "run-runtime-1",
        stepExecutionId: executionId,
        stepId: "implement",
        stepName: "Implement change",
        role: "implementer"
      },
      input: { task: "fix header" }
    });
    expect(fixture.store.listDispatches("run-runtime-1")).toMatchObject([
      {
        kind: "endpoint",
        stepId: "implement",
        participantId: "endpoint-1",
        taskId: "mtask_1"
      }
    ]);

    const replay = await fixture.runtime.startRun({
      runId: "run-runtime-1",
      definitionId: "runtime-rework",
      input: { task: "fix header" }
    });
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.idempotent).toBe(true);
      expect(replay.run).toEqual(started.run);
      expect(replay.directives).toEqual([]);
    }
    expect(fixture.submitted).toHaveLength(1);

    const conflict = await fixture.runtime.startRun({
      runId: "run-runtime-1",
      definitionId: "runtime-stages"
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe(WORKFLOW_RUNTIME_ERROR_CODES.WORKFLOW_NOT_FOUND);
  });

  it("reconciles managed task completion into step results and drives the rework loop", async () => {
    const fixture = await createFixture();
    fixture.runtime.defineWorkflow(REWORK_DEFINITION);
    const started = await fixture.runtime.startRun({
      runId: "run-loop",
      definitionId: "runtime-rework",
      input: { task: "fix header" },
      nowMs: 1_000
    });
    if (!started.ok) throw new Error(started.message);

    const pending = await fixture.runtime.reconcileRun("run-loop");
    expect(pending.ok).toBe(true);
    if (pending.ok) {
      expect(pending.submitted).toBe(false);
      expect(pending.run.currentStepId).toBe("implement");
    }

    fixture.taskStates.set("mtask_1", {
      taskId: "mtask_1",
      state: "succeeded",
      result: { summary: "patched header" }
    });
    const afterImplement = await fixture.runtime.reconcileRun("run-loop", { nowMs: 1_100 });
    expect(afterImplement.ok).toBe(true);
    if (!afterImplement.ok) return;
    expect(afterImplement.submitted).toBe(true);
    expect(afterImplement.run.currentStepId).toBe("review");
    expect(fixture.events).toHaveLength(1);
    expect(fixture.events[0]).toMatchObject({
      eventName: "workflow.step.ready",
      payload: {
        runId: "run-loop",
        stepId: "review",
        role: "reviewer",
        participantId: "agent-1",
        stepExecutionId: afterImplement.run.currentStepExecutionId,
        input: { task: "fix header", implementation: { summary: "patched header" } }
      }
    });

    const rework = await fixture.runtime.submitStepResult("run-loop", {
      stepExecutionId: afterImplement.run.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { decision: "rework", notes: "add a regression test" },
      nowMs: 1_200
    });
    expect(rework.ok).toBe(true);
    if (!rework.ok) return;
    expect(rework.run.currentStepId).toBe("implement");
    expect(rework.run.visits).toEqual({ implement: 2, review: 1 });
    expect(fixture.submitted).toHaveLength(2);
    const secondDispatch = fixture.store.listDispatches("run-loop").filter((entry) => entry.kind === "endpoint");
    expect(secondDispatch).toHaveLength(2);
    expect(secondDispatch[1].taskId).toBe("mtask_2");

    fixture.taskStates.set("mtask_2", {
      taskId: "mtask_2",
      state: "succeeded",
      result: { summary: "patched header and test" }
    });
    const secondImplement = await fixture.runtime.reconcileRun("run-loop", { nowMs: 1_300 });
    expect(secondImplement.ok).toBe(true);
    if (!secondImplement.ok) return;
    expect(secondImplement.run.currentStepId).toBe("review");
    expect(fixture.events).toHaveLength(2);
    expect(fixture.events[1].payload).toMatchObject({
      input: { task: "fix header", implementation: { summary: "patched header and test" } }
    });

    const pass = await fixture.runtime.submitStepResult("run-loop", {
      stepExecutionId: secondImplement.run.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { decision: "pass" },
      nowMs: 1_400
    });
    expect(pass.ok).toBe(true);
    if (!pass.ok) return;
    expect(pass.run.status).toBe("completed");
    expect(pass.directives).toEqual([
      { type: "settle_run", runId: "run-loop", status: "completed", stepId: "review" }
    ]);
    expect(fixture.store.getRun("run-loop")?.status).toBe("completed");
    expect(fixture.runtime.getRun("run-loop")?.status).toBe("completed");
    expect(fixture.runtime.listRuns("runtime-rework").map((run) => run.runId)).toEqual(["run-loop"]);
  });

  it("maps managed task failures onto failure transitions", async () => {
    const fixture = await createFixture();
    fixture.runtime.defineWorkflow(REWORK_DEFINITION);
    const started = await fixture.runtime.startRun({
      runId: "run-fail",
      definitionId: "runtime-rework",
      nowMs: 1_000
    });
    if (!started.ok) throw new Error(started.message);
    fixture.taskStates.set("mtask_1", {
      taskId: "mtask_1",
      state: "failed",
      errorCode: "device_offline"
    });
    const failed = await fixture.runtime.reconcileRun("run-fail", { nowMs: 1_100 });
    expect(failed.ok).toBe(true);
    if (!failed.ok) return;
    expect(failed.submitted).toBe(true);
    expect(failed.run.status).toBe("failed");
    expect(failed.run.executions[0]).toMatchObject({
      status: "failed",
      errorCode: "device_offline"
    });
    expect(failed.directives).toEqual([
      { type: "settle_run", runId: "run-fail", status: "failed", stepId: "implement" }
    ]);
  });

  it("publishes event and approval directives for staged workflows", async () => {
    const fixture = await createFixture();
    fixture.runtime.defineWorkflow(STAGE_DEFINITION);
    const started = await fixture.runtime.startRun({ runId: "run-stages", definitionId: "runtime-stages", nowMs: 1_000 });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.run.currentStepId).toBe("build");
    expect(fixture.submitted).toHaveLength(1);
    const afterBuild = await fixture.runtime.submitStepResult("run-stages", {
      stepExecutionId: started.run.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { commit: "abc123" },
      nowMs: 1_100
    });
    expect(afterBuild.ok).toBe(true);
    if (!afterBuild.ok) return;
    expect(afterBuild.run.currentStepId).toBe("verify");
    expect(fixture.events).toHaveLength(1);
    expect(fixture.events[0]).toMatchObject({
      eventName: "workflow.step.ready",
      payload: { stepId: "verify", participantId: "reviewer-agent", runId: "run-stages" }
    });
    const afterVerify = await fixture.runtime.submitStepResult("run-stages", {
      stepExecutionId: afterBuild.run.currentStepExecutionId ?? "",
      status: "succeeded",
      nowMs: 1_200
    });
    expect(afterVerify.ok).toBe(true);
    if (!afterVerify.ok) return;
    expect(afterVerify.run.currentStepId).toBe("ship");
    expect(fixture.events).toHaveLength(2);
    expect(fixture.events[1]).toMatchObject({
      eventName: "workflow.approval.requested",
      payload: { stepId: "ship", participantId: "pocket-approval", runId: "run-stages" }
    });
    expect(fixture.store.listDispatches("run-stages").map((entry) => entry.kind)).toEqual([
      "endpoint",
      "mcp_events",
      "approval"
    ]);
    const completed = await fixture.runtime.submitStepResult("run-stages", {
      stepExecutionId: afterVerify.run.currentStepExecutionId ?? "",
      status: "succeeded",
      nowMs: 1_300
    });
    expect(completed.ok).toBe(true);
    if (completed.ok) expect(completed.run.status).toBe("completed");
  });

  it("claims steps and cancels runs while persisting state", async () => {
    const fixture = await createFixture();
    fixture.runtime.defineWorkflow(REWORK_DEFINITION);
    const started = await fixture.runtime.startRun({
      runId: "run-control",
      definitionId: "runtime-rework",
      nowMs: 1_000
    });
    if (!started.ok) throw new Error(started.message);
    const executionId = started.run.currentStepExecutionId ?? "";
    const claimed = await fixture.runtime.claimStep("run-control", {
      stepExecutionId: executionId,
      claimant: "endpoint:endpoint-1",
      nowMs: 1_100
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    expect(claimed.run.executions[0]).toMatchObject({ status: "claimed", claimant: "endpoint:endpoint-1" });
    const cancelled = await fixture.runtime.cancelRun("run-control", { reason: "operator cancelled", nowMs: 1_200 });
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.run.status).toBe("cancelled");
    expect(cancelled.run.executions[0]).toMatchObject({ status: "cancelled", completedAtMs: 1_200 });
    expect(fixture.store.getRun("run-control")?.status).toBe("cancelled");

    const missing = await fixture.runtime.cancelRun("run-missing");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe(WORKFLOW_RUNTIME_ERROR_CODES.RUN_NOT_FOUND);
  });

  it("redispatchRun is idempotent once the step dispatch is recorded", async () => {
    const fixture = await createFixture();
    fixture.runtime.defineWorkflow(REWORK_DEFINITION);
    const started = await fixture.runtime.startRun({
      runId: "run-redispatch",
      definitionId: "runtime-rework",
      nowMs: 1_000
    });
    if (!started.ok) throw new Error(started.message);
    expect(fixture.submitted).toHaveLength(1);
    const redispatch = await fixture.runtime.redispatchRun("run-redispatch", { nowMs: 1_100 });
    expect(redispatch.ok).toBe(true);
    expect(fixture.submitted).toHaveLength(1);
  });

  it("rejects a conflicting startRun replay for an existing run id", async () => {
    const fixture = await createFixture();
    fixture.runtime.defineWorkflow(REWORK_DEFINITION);
    const started = await fixture.runtime.startRun({
      runId: "run-conflict",
      definitionId: "runtime-rework",
      input: { task: "fix header" },
      nowMs: 1_000
    });
    if (!started.ok) throw new Error(started.message);
    const conflict = await fixture.runtime.startRun({
      runId: "run-conflict",
      definitionId: "runtime-rework",
      input: { task: "different task" }
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe(WORKFLOW_RUNTIME_ERROR_CODES.RUN_CONFLICT);
    const replay = await fixture.runtime.startRun({
      runId: "run-conflict",
      definitionId: "runtime-rework",
      input: { task: "fix header" }
    });
    expect(replay.ok).toBe(true);
    if (replay.ok) expect(replay.idempotent).toBe(true);
    expect(fixture.submitted).toHaveLength(1);
  });

  it("pins runs to the definition version they started with", async () => {
    const fixture = await createFixture();
    fixture.runtime.defineWorkflow(REWORK_DEFINITION, { nowMs: 1_000 });
    const pinned = await fixture.runtime.startRun({
      runId: "run-pinned",
      definitionId: "runtime-rework",
      input: { task: "fix header" },
      nowMs: 1_100
    });
    if (!pinned.ok) throw new Error(pinned.message);
    fixture.runtime.defineWorkflow({
      workflowId: "runtime-rework",
      name: "Runtime rework flow v2",
      version: "2.0.0",
      roles: [{ key: "implementer" }],
      roleBindings: [
        { role: "implementer", participantId: "endpoint-2", kind: "endpoint", capabilityId: "code.implement" }
      ],
      steps: [{ id: "implement", role: "implementer", maxVisits: 1 }],
      transitions: [{ from: "implement", to: "completed", onStatus: "succeeded" }]
    }, { nowMs: 1_200 });
    const fresh = await fixture.runtime.startRun({
      runId: "run-fresh",
      definitionId: "runtime-rework",
      input: { task: "fix header" },
      nowMs: 1_300
    });
    if (!fresh.ok) throw new Error(fresh.message);
    expect(fresh.run.definitionVersion).toBe("2.0.0");
    expect(fixture.submitted[1]).toMatchObject({ endpointId: "endpoint-2" });

    const pinnedContinue = await fixture.runtime.submitStepResult("run-pinned", {
      stepExecutionId: pinned.run.currentStepExecutionId ?? "",
      status: "succeeded",
      output: { summary: "patched" },
      nowMs: 1_400
    });
    expect(pinnedContinue.ok).toBe(true);
    if (!pinnedContinue.ok) return;
    expect(pinnedContinue.run.currentStepId).toBe("review");
    expect(pinnedContinue.run.definitionVersion).toBe("1.0.0");

    const freshContinue = await fixture.runtime.submitStepResult("run-fresh", {
      stepExecutionId: fresh.run.currentStepExecutionId ?? "",
      status: "succeeded",
      nowMs: 1_500
    });
    expect(freshContinue.ok).toBe(true);
    if (!freshContinue.ok) return;
    expect(freshContinue.run.status).toBe("completed");
  });
});

describe("managed endpoint workflow task port", () => {
  it("adapts managed endpoint submitTask and getTask to the workflow task port", async () => {
    const actor: ManagedActor = { tenantId: "tenant-1", organizationId: "org-1", subjectId: "user-1" };
    const calls: Array<Record<string, unknown>> = [];
    const port = createManagedEndpointTaskPort({
      actor,
      admissionContext: () => ({ request: { marker: true } }),
      service: {
        async submitTask(usedActor, input, admissionContext) {
          calls.push({ kind: "submit", usedActor, input, admissionContext });
          return { task: { taskId: "mtask_port" } };
        },
        async getTask(usedActor, taskId) {
          calls.push({ kind: "get", usedActor, taskId });
          return { task: { taskId, state: "succeeded", result: { ok: true }, errorCode: "" } };
        }
      }
    });
    const submitted = await port.submit({
      requestId: "wfd:0123456789abcdef",
      endpointId: "endpoint-1",
      capabilityId: "code.implement",
      workspaceId: "workspace-1",
      input: { task: "fix header" }
    });
    expect(submitted).toEqual({ taskId: "mtask_port" });
    expect(calls[0]).toMatchObject({
      kind: "submit",
      usedActor: actor,
      input: {
        requestId: "wfd:0123456789abcdef",
        endpointId: "endpoint-1",
        capabilityId: "code.implement",
        workspaceId: "workspace-1",
        input: { task: "fix header" }
      },
      admissionContext: { request: { marker: true } }
    });
    const viewed = await port.inspect?.("mtask_port");
    expect(viewed).toEqual({ taskId: "mtask_port", state: "succeeded", result: { ok: true } });
    expect(calls[1]).toMatchObject({ kind: "get", usedActor: actor, taskId: "mtask_port" });
  });
});
