import { describe, expect, it } from "vitest";

import {
  WORKFLOW_DEFAULT_MCP_EVENT_NAME,
  WORKFLOW_DEFAULT_MAX_STEPS,
  WORKFLOW_PROTOCOL_VERSION,
  assertWorkflowDefinition,
  buildWorkflowStepInput,
  compileWorkflowDefinition,
  compileWorkflowRoleBindings,
  evaluateWorkflowCondition,
  resolveWorkflowPath,
  selectWorkflowTransition,
  type CompiledWorkflowGraph,
  type WorkflowCondition,
  type WorkflowDefinitionInput,
  type WorkflowRole
} from "@meshrix/contracts/workflows";
import { WorkflowDefinitionError } from "@meshrix/contracts/workflows/graph";

function compile(input: unknown): CompiledWorkflowGraph {
  const result = compileWorkflowDefinition(input);
  if (!result.ok) {
    throw new Error(`compileWorkflowDefinition failed: ${result.issues.map((issue) => issue.code).join(", ")}`);
  }
  return result.graph;
}

function issueCodes(input: unknown): string[] {
  const result = compileWorkflowDefinition(input);
  if (result.ok) throw new Error("Expected the workflow definition to be rejected.");
  return result.issues.map((issue) => issue.code);
}

const GRAPH_DEFINITION: WorkflowDefinitionInput = {
  workflowId: "code-change",
  name: "Code change",
  description: "Implement a change, review it, and settle.",
  version: "1.2.0",
  maxSteps: 12,
  roles: [
    { key: "implementer", name: "Implementer", description: "Writes the change." },
    { key: "reviewer", name: "Reviewer" }
  ],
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
      name: "Implement",
      role: "implementer",
      description: "Implement the requested change.",
      inputBindings: [{ target: "request", source: { from: "run_input", path: "request" } }],
      maxVisits: 3,
      timeoutMs: 600_000
    },
    {
      id: "review",
      name: "Review",
      role: "reviewer",
      description: "Review the implementation.",
      inputBindings: [
        { target: "request", source: { from: "run_input", path: "request" } },
        { target: "implementation", source: { from: "step_output", stepId: "implement" } }
      ],
      maxVisits: 3,
      outputSchema: {
        type: "object",
        properties: {
          decision: { type: "string", enum: ["pass", "rework"] },
          feedback: { type: "string" }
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
    { from: "review", to: "completed", onStatus: "succeeded", when: { op: "eq", path: "decision", value: "pass" } },
    { from: "review", to: "implement", onStatus: "succeeded", when: { op: "eq", path: "decision", value: "rework" } },
    { from: "review", to: "failed", onStatus: "failed" },
    { from: "review", to: "cancelled", onStatus: "cancelled" }
  ]
};

const STAGES_DEFINITION = {
  workflowId: "linear-stages",
  name: "Build, verify, approve",
  roles: [{ key: "reviewer", name: "Independent reviewer" }],
  stages: [
    {
      id: "build",
      name: "Build change",
      kind: "endpoint",
      target: "endpoint-1",
      capabilityId: "code.implement",
      workspaceId: "workspace-1"
    },
    {
      id: "verify",
      name: "Independent verification",
      role: "reviewer",
      kind: "mcp_event",
      target: "reviewer-agent",
      eventName: "workflow.step.ready"
    },
    {
      id: "ship",
      name: "Pocket approval",
      kind: "approval",
      target: "pocket-approval",
      requireApproval: true
    }
  ]
} as const;

describe("workflow graph definition", () => {
  it("compiles a directed step graph with roles, bindings, transitions and conditions", () => {
    const graph = compile(GRAPH_DEFINITION);
    expect(graph.protocol).toBe(WORKFLOW_PROTOCOL_VERSION);
    expect(graph.definitionId).toBe("code-change");
    expect(graph.name).toBe("Code change");
    expect(graph.version).toBe("1.2.0");
    expect(graph.entryStepId).toBe("implement");
    expect(graph.maxSteps).toBe(12);
    expect(graph.stepIds).toEqual(["implement", "review"]);
    expect(graph.steps.implement).toMatchObject({
      id: "implement",
      name: "Implement",
      role: "implementer",
      description: "Implement the requested change.",
      maxVisits: 3,
      timeoutMs: 600_000
    });
    expect(graph.steps.implement.inputBindings).toEqual([
      { target: "request", source: { from: "run_input", path: "request" } }
    ]);
    expect(graph.steps.review.maxVisits).toBe(3);
    expect(graph.steps.review.outputSchema).toMatchObject({
      type: "object",
      required: ["decision"],
      additionalProperties: false
    });
    expect(graph.roles.reviewer).toMatchObject({ key: "reviewer", name: "Reviewer" });
    expect(graph.roleBindings.implementer).toEqual({
      role: "implementer",
      participantId: "endpoint-1",
      kind: "endpoint",
      capabilityId: "code.implement",
      workspaceId: "workspace-1"
    });
    expect(graph.transitions.implement).toHaveLength(3);
    expect(graph.transitions.review).toHaveLength(4);
    expect(graph.transitions.review[0]).toMatchObject({
      from: "review",
      to: "completed",
      onStatus: "succeeded",
      when: { op: "eq", path: "decision", value: "pass" }
    });
  });

  it("defaults maxSteps, maxVisits and the entry step", () => {
    const graph = compile({
      workflowId: "minimal",
      roles: [{ key: "worker" }],
      steps: [{ id: "only", role: "worker" }],
      transitions: [{ from: "only", to: "completed" }]
    });
    expect(graph.maxSteps).toBe(WORKFLOW_DEFAULT_MAX_STEPS);
    expect(graph.entryStepId).toBe("only");
    expect(graph.steps.only.name).toBe("only");
    expect(graph.steps.only.maxVisits).toBe(1);
    expect(graph.steps.only.inputBindings).toEqual([]);
    expect(graph.steps.only.dispatch).toEqual({});
  });

  it("exposes the default MCP workflow event name", () => {
    expect(WORKFLOW_DEFAULT_MCP_EVENT_NAME).toBe("workflow.step.ready");
  });

  it("compiles linear stages into the same graph without dropping dispatch metadata", () => {
    const graph = compile(STAGES_DEFINITION);
    expect(graph.stepIds).toEqual(["build", "verify", "ship"]);
    expect(graph.entryStepId).toBe("build");
    expect(Object.keys(graph.roles)).toEqual(["reviewer", "build", "ship"]);
    expect(graph.roles.build).toMatchObject({ key: "build", name: "Build change" });
    expect(graph.roleBindings.build).toEqual({
      role: "build",
      participantId: "endpoint-1",
      kind: "endpoint",
      capabilityId: "code.implement",
      workspaceId: "workspace-1"
    });
    expect(graph.steps.verify.role).toBe("reviewer");
    expect(graph.roleBindings.reviewer).toEqual({
      role: "reviewer",
      participantId: "reviewer-agent",
      kind: "mcp_events",
      eventName: "workflow.step.ready"
    });
    expect(graph.roleBindings.ship).toEqual({
      role: "ship",
      participantId: "pocket-approval",
      kind: "approval",
      approvalMethod: "pocket-approval"
    });
    expect(graph.steps.build.dispatch).toEqual({ capabilityId: "code.implement", workspaceId: "workspace-1" });
    expect(graph.steps.verify.dispatch).toEqual({ eventName: "workflow.step.ready" });
    expect(graph.steps.ship.dispatch).toEqual({ approvalMethod: "pocket-approval" });
    expect(graph.transitions.build.map((transition) => [transition.onStatus, transition.to])).toEqual([
      ["succeeded", "verify"],
      ["failed", "failed"],
      ["cancelled", "cancelled"]
    ]);
    expect(graph.transitions.verify.map((transition) => [transition.onStatus, transition.to])).toEqual([
      ["succeeded", "ship"],
      ["failed", "failed"],
      ["cancelled", "cancelled"]
    ]);
    expect(graph.transitions.ship.map((transition) => [transition.onStatus, transition.to])).toEqual([
      ["succeeded", "completed"],
      ["failed", "failed"],
      ["cancelled", "cancelled"]
    ]);
  });

  it("inserts an approval gate step for stages that require approval", () => {
    const graph = compile({
      workflowId: "gated-stages",
      stages: [
        {
          id: "build",
          name: "Build change",
          kind: "endpoint",
          target: "endpoint-1",
          capabilityId: "code.implement",
          requireApproval: true,
          approvalMethod: "pocket-approval"
        }
      ]
    });
    expect(graph.stepIds).toEqual(["build.approval", "build"]);
    expect(graph.entryStepId).toBe("build.approval");
    expect(graph.steps["build.approval"]).toMatchObject({
      id: "build.approval",
      role: "build.approval.0",
      dispatch: { approvalMethod: "pocket-approval" },
      maxVisits: 1
    });
    expect(graph.roleBindings["build.approval.0"]).toEqual({
      role: "build.approval.0",
      participantId: "approval:build",
      kind: "approval",
      approvalMethod: "pocket-approval"
    });
    expect(graph.steps.build.dispatch).toEqual({ capabilityId: "code.implement" });
    expect(graph.transitions["build.approval"].map((transition) => transition.to)).toEqual(["build", "failed", "cancelled"]);
    expect(graph.transitions.build.map((transition) => transition.to)).toEqual(["completed", "failed", "cancelled"]);
  });

  it("returns structured issues for invalid definitions", () => {
    expect(issueCodes(null)).toContain("invalid_workflow_definition");
    expect(issueCodes({})).toContain("invalid_workflow_id");
    expect(issueCodes({ workflowId: "bad id" })).toContain("invalid_workflow_id");
    expect(issueCodes({ workflowId: "x", steps: [], stages: [] })).toContain("ambiguous_definition");
    expect(issueCodes({ workflowId: "x" })).toContain("missing_steps");
    expect(issueCodes({ workflowId: "x", extra: true, stages: [] })).toContain("unexpected_field");
    expect(issueCodes({ workflowId: "x", stages: STAGES_DEFINITION.stages, transitions: [] })).toContain(
      "ambiguous_definition"
    );
    expect(issueCodes({ workflowId: "x", stages: STAGES_DEFINITION.stages, entryStepId: "build" })).toContain(
      "ambiguous_definition"
    );
  });

  it("rejects structurally invalid step graphs", () => {
    expect(
      issueCodes({
        workflowId: "dupes",
        roles: [{ key: "worker" }],
        steps: [
          { id: "step", role: "worker" },
          { id: "step", role: "worker" }
        ],
        transitions: [{ from: "step", to: "completed" }]
      })
    ).toContain("duplicate_step_id");
    expect(
      issueCodes({
        workflowId: "reserved",
        roles: [{ key: "worker" }],
        steps: [{ id: "completed", role: "worker" }],
        transitions: [{ from: "completed", to: "failed" }]
      })
    ).toContain("reserved_step_id");
    expect(
      issueCodes({
        workflowId: "unknown-role",
        roles: [{ key: "worker" }],
        steps: [{ id: "step", role: "ghost" }],
        transitions: [{ from: "step", to: "completed" }]
      })
    ).toContain("unknown_step_role");
    expect(
      issueCodes({
        workflowId: "no-transitions",
        roles: [{ key: "worker" }],
        steps: [{ id: "step", role: "worker" }],
        transitions: []
      })
    ).toContain("invalid_transitions");
    expect(
      issueCodes({
        workflowId: "dead-end",
        roles: [{ key: "worker" }],
        steps: [{ id: "step", role: "worker" }],
        transitions: [{ from: "step", to: "ghost" }]
      })
    ).toContain("invalid_transition_to");
    expect(
      issueCodes({
        workflowId: "bad-status",
        roles: [{ key: "worker" }],
        steps: [{ id: "step", role: "worker" }],
        transitions: [{ from: "step", to: "completed", onStatus: "done" }]
      })
    ).toContain("invalid_transition_status");
    expect(
      issueCodes({
        workflowId: "bad-entry",
        entryStepId: "ghost",
        roles: [{ key: "worker" }],
        steps: [{ id: "step", role: "worker" }],
        transitions: [{ from: "step", to: "completed" }]
      })
    ).toContain("invalid_entry_step");
  });

  it("rejects unreachable steps and steps that cannot reach a terminal status", () => {
    expect(
      issueCodes({
        workflowId: "unreachable",
        entryStepId: "start",
        roles: [{ key: "worker" }],
        steps: [
          { id: "start", role: "worker" },
          { id: "stray", role: "worker" }
        ],
        transitions: [
          { from: "start", to: "completed" },
          { from: "stray", to: "completed" }
        ]
      })
    ).toContain("step_unreachable");
    expect(
      issueCodes({
        workflowId: "loop",
        roles: [{ key: "worker" }],
        steps: [
          { id: "left", role: "worker" },
          { id: "right", role: "worker" }
        ],
        transitions: [
          { from: "left", to: "right" },
          { from: "right", to: "left" }
        ]
      })
    ).toContain("step_cannot_reach_terminal");
    expect(
      issueCodes({
        workflowId: "stuck",
        roles: [{ key: "worker" }],
        steps: [{ id: "step", role: "worker" }],
        transitions: [{ from: "step", to: "other" }]
      })
    ).toContain("step_without_transition");
  });

  it("validates bindings, conditions and role bindings", () => {
    expect(
      issueCodes({
        workflowId: "bad-binding-step",
        roles: [{ key: "worker" }],
        steps: [
          {
            id: "step",
            role: "worker",
            inputBindings: [{ target: "value", source: { from: "step_output", stepId: "ghost" } }]
          }
        ],
        transitions: [{ from: "step", to: "completed" }]
      })
    ).toContain("unknown_binding_step");
    expect(
      issueCodes({
        workflowId: "bad-literal",
        roles: [{ key: "worker" }],
        steps: [
          {
            id: "step",
            role: "worker",
            inputBindings: [{ target: "value", source: { from: "literal", value: Number.NaN } }]
          }
        ],
        transitions: [{ from: "step", to: "completed" }]
      })
    ).toContain("invalid_binding_literal");
    expect(
      issueCodes({
        workflowId: "bad-condition",
        roles: [{ key: "worker" }],
        steps: [{ id: "step", role: "worker" }],
        transitions: [
          {
            from: "step",
            to: "completed",
            when: { op: "eq", path: "decision", value: "pass", extra: true }
          }
        ]
      })
    ).toContain("unexpected_field");
    expect(
      issueCodes({
        workflowId: "prototype-path",
        roles: [{ key: "worker" }],
        steps: [{ id: "step", role: "worker" }],
        transitions: [
          {
            from: "step",
            to: "completed",
            when: { op: "exists", path: "__proto__.polluted" }
          }
        ]
      })
    ).toContain("invalid_path");
    let nested: WorkflowCondition = { op: "eq", path: "decision", value: "pass" };
    for (let index = 0; index < 10; index += 1) nested = { op: "and", conditions: [nested] };
    expect(
      issueCodes({
        workflowId: "deep-condition",
        roles: [{ key: "worker" }],
        steps: [{ id: "step", role: "worker" }],
        transitions: [{ from: "step", to: "completed", when: nested }]
      })
    ).toContain("condition_too_complex");
    expect(
      issueCodes({
        workflowId: "binding-issues",
        roles: [{ key: "worker" }],
        steps: [{ id: "step", role: "worker" }],
        transitions: [{ from: "step", to: "completed" }],
        roleBindings: [
          { role: "ghost", participantId: "endpoint-1", kind: "endpoint" },
          { role: "worker", participantId: "endpoint-1", kind: "endpoint", eventName: "workflow.step.ready" }
        ]
      })
    ).toEqual(expect.arrayContaining(["unknown_role_binding", "binding_field_mismatch"]));
    expect(
      issueCodes({
        workflowId: "duplicate-bindings",
        roles: [
          { key: "worker" },
          { key: "reviewer" }
        ],
        steps: [{ id: "step", role: "worker" }],
        transitions: [{ from: "step", to: "completed" }],
        roleBindings: [
          { role: "worker", participantId: "endpoint-1", kind: "endpoint" },
          { role: "worker", participantId: "endpoint-2", kind: "endpoint" }
        ]
      })
    ).toContain("duplicate_role_binding");
  });

  it("rejects invalid stage definitions and stage binding mismatches", () => {
    expect(
      issueCodes({
        workflowId: "stage-missing-cap",
        stages: [{ id: "build", kind: "endpoint", target: "endpoint-1" }]
      })
    ).toContain("stage_capability_required");
    expect(
      issueCodes({
        workflowId: "stage-missing-event",
        stages: [{ id: "verify", kind: "mcp_event", target: "reviewer-agent" }]
      })
    ).toContain("stage_event_required");
    expect(
      issueCodes({
        workflowId: "stage-kind",
        stages: [{ id: "build", kind: "script" }]
      })
    ).toContain("invalid_stage_kind");
    expect(
      issueCodes({
        workflowId: "stage-field-mismatch",
        stages: [
          {
            id: "ship",
            kind: "approval",
            target: "pocket-approval",
            capabilityId: "code.implement"
          }
        ]
      })
    ).toContain("stage_field_mismatch");
    expect(
      issueCodes({
        workflowId: "stage-binding-kind",
        roles: [{ key: "builder" }],
        roleBindings: [{ role: "builder", participantId: "agent-1", kind: "mcp_events" }],
        stages: [
          {
            id: "build",
            role: "builder",
            kind: "endpoint",
            target: "endpoint-1",
            capabilityId: "code.implement"
          }
        ]
      })
    ).toContain("stage_binding_kind_mismatch");
    expect(
      issueCodes({
        workflowId: "stage-approval-flag",
        stages: [{ id: "ship", kind: "approval", target: "pocket-approval", requireApproval: false }]
      })
    ).toContain("stage_approval_required");
  });

  it("assertWorkflowDefinition throws a WorkflowDefinitionError with issues", () => {
    expect(() => assertWorkflowDefinition({ workflowId: "x" })).toThrow(WorkflowDefinitionError);
    try {
      assertWorkflowDefinition({ workflowId: "x" });
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(WorkflowDefinitionError);
      const definitionError = error as WorkflowDefinitionError;
      expect(definitionError.code).toBe("workflow_definition_invalid");
      expect(definitionError.issues.map((issue) => issue.code)).toContain("missing_steps");
    }
  });
});

describe("workflow conditions and input bindings", () => {
  it("resolves dot-separated paths across objects and arrays", () => {
    const value = { request: { title: "fix", items: [{ id: "a" }, { id: "b" }] } };
    expect(resolveWorkflowPath(value, "")).toBe(value);
    expect(resolveWorkflowPath(value, "request.title")).toBe("fix");
    expect(resolveWorkflowPath(value, "request.items.1.id")).toBe("b");
    expect(resolveWorkflowPath(value, "request.items.01")).toBeUndefined();
    expect(resolveWorkflowPath(value, "request.missing")).toBeUndefined();
    expect(resolveWorkflowPath(value, "__proto__")).toBeUndefined();
    expect(resolveWorkflowPath(value, "constructor.name")).toBeUndefined();
  });

  it("evaluates eq, in, exists, and, or conditions including context paths", () => {
    const output = { decision: "rework", feedback: "tighten spacing", nested: { level: { count: 2 } } };
    expect(evaluateWorkflowCondition({ op: "eq", path: "decision", value: "pass" }, output)).toBe(false);
    expect(evaluateWorkflowCondition({ op: "eq", path: "decision", value: "rework" }, output)).toBe(true);
    expect(evaluateWorkflowCondition({ op: "eq", path: "missing", value: "rework" }, output)).toBe(false);
    expect(evaluateWorkflowCondition({ op: "in", path: "nested.level.count", values: [1, 2] }, output)).toBe(true);
    expect(evaluateWorkflowCondition({ op: "in", path: "decision", values: ["pass"] }, output)).toBe(false);
    expect(evaluateWorkflowCondition({ op: "exists", path: "feedback" }, output)).toBe(true);
    expect(evaluateWorkflowCondition({ op: "exists", path: "missing" }, output)).toBe(false);
    expect(evaluateWorkflowCondition({ op: "exists", path: "missing", expect: false }, output)).toBe(true);
    expect(
      evaluateWorkflowCondition(
        {
          op: "and",
          conditions: [
            { op: "eq", path: "decision", value: "rework" },
            { op: "or", conditions: [{ op: "exists", path: "missing" }, { op: "eq", path: "$visits.implement", value: 2 }] }
          ]
        },
        output,
        { visits: { implement: 2 } }
      )
    ).toBe(true);
    expect(evaluateWorkflowCondition({ op: "eq", path: "$stepCount", value: 4 }, output, { stepCount: 4 })).toBe(true);
    expect(evaluateWorkflowCondition({ op: "eq", path: "$errorCode", value: "timeout" }, null, { errorCode: "timeout" })).toBe(true);
  });

  it("builds step input from run input, step output and literal bindings", () => {
    const context = {
      runInput: { request: "change the header", options: { strict: true } },
      outputs: { implement: { summary: "patched", files: ["a.ts"] } }
    };
    expect(
      buildWorkflowStepInput(
        [
          { target: "request", source: { from: "run_input", path: "request" } },
          { target: "implementation", source: { from: "step_output", stepId: "implement" } },
          { target: "summary", source: { from: "step_output", stepId: "implement", path: "summary" } },
          { target: "mode", source: { from: "literal", value: "strict" } },
          { target: "missing", source: { from: "step_output", stepId: "review" } },
          { target: "unmatched", source: { from: "run_input", path: "absent.value" } }
        ],
        context
      )
    ).toEqual({
      request: "change the header",
      implementation: { summary: "patched", files: ["a.ts"] },
      summary: "patched",
      mode: "strict"
    });
    expect(buildWorkflowStepInput([], context)).toEqual({
      runInput: context.runInput,
      outputs: context.outputs
    });
  });

  it("selects the first transition matching status and condition in declaration order", () => {
    const transitions = [
      { from: "review", to: "implement", onStatus: "succeeded" as const, when: { op: "eq" as const, path: "decision", value: "rework" } },
      { from: "review", to: "completed", onStatus: "succeeded" as const, when: { op: "eq" as const, path: "decision", value: "pass" } },
      { from: "review", to: "failed", onStatus: "failed" as const }
    ];
    expect(selectWorkflowTransition(transitions, "succeeded", { decision: "rework" })?.to).toBe("implement");
    expect(selectWorkflowTransition(transitions, "succeeded", { decision: "pass" })?.to).toBe("completed");
    expect(selectWorkflowTransition(transitions, "failed", { decision: "pass" })?.to).toBe("failed");
    expect(selectWorkflowTransition(transitions, "succeeded", { decision: "unknown" })).toBeUndefined();
    expect(selectWorkflowTransition(transitions, "cancelled", {})).toBeUndefined();
  });

  it("validates run-level role bindings against declared roles", () => {
    const roles: Record<string, WorkflowRole> = {
      implementer: { key: "implementer" },
      reviewer: { key: "reviewer" }
    };
    const valid = compileWorkflowRoleBindings(roles, [
      { role: "reviewer", participantId: "agent-2", kind: "mcp_events" }
    ]);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.bindings.reviewer).toEqual({ role: "reviewer", participantId: "agent-2", kind: "mcp_events" });
    }
    const unknown = compileWorkflowRoleBindings(roles, [
      { role: "ghost", participantId: "agent-2", kind: "mcp_events" }
    ]);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.issues.map((issue) => issue.code)).toContain("unknown_role_binding");
  });
});
