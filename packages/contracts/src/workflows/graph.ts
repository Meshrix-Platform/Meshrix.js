// Static validation and compilation of workflow definitions into a directed
// step graph. Linear `stages` inputs compile into the same graph without
// dropping dispatch metadata (capability, event, approval and target facts).

import { evaluateWorkflowCondition, type WorkflowConditionContext } from "./conditions.ts";
import {
  WORKFLOW_APPROVAL_METHOD_PATTERN,
  WORKFLOW_CAPABILITY_ID_PATTERN,
  WORKFLOW_DEFAULT_MAX_STEPS,
  WORKFLOW_DEFAULT_MAX_VISITS,
  WORKFLOW_DEFINITION_ID_PATTERN,
  WORKFLOW_EVENT_NAME_PATTERN,
  WORKFLOW_MAX_BINDINGS,
  WORKFLOW_MAX_CONDITION_DEPTH,
  WORKFLOW_MAX_CONDITION_NODES,
  WORKFLOW_MAX_INPUT_BINDINGS,
  WORKFLOW_MAX_ROLES,
  WORKFLOW_MAX_STEPS_IN_GRAPH,
  WORKFLOW_MAX_STEPS_LIMIT,
  WORKFLOW_MAX_TIMEOUT_MS,
  WORKFLOW_MAX_TRANSITIONS,
  WORKFLOW_MAX_VISITS_LIMIT,
  WORKFLOW_PARTICIPANT_ID_PATTERN,
  WORKFLOW_PARTICIPANT_KINDS,
  WORKFLOW_PATH_PATTERN,
  WORKFLOW_PROTOCOL_VERSION,
  WORKFLOW_ROLE_KEY_PATTERN,
  WORKFLOW_STEP_ID_PATTERN,
  WORKFLOW_TARGET_NAME_PATTERN,
  WORKFLOW_VERSION_PATTERN,
  WORKFLOW_WORKSPACE_ID_PATTERN,
  isReservedWorkflowStepId,
  isWorkflowJsonValue,
  isWorkflowRecord,
  isWorkflowTerminalStatus,
  type CompiledWorkflowGraph,
  type CompiledWorkflowStep,
  type WorkflowCondition,
  type WorkflowInputBinding,
  type WorkflowInputSource,
  type WorkflowJson,
  type WorkflowParticipantKind,
  type WorkflowRole,
  type WorkflowRoleBinding,
  type WorkflowStepDispatch,
  type WorkflowStepOutcomeStatus,
  type WorkflowTransition
} from "./schema.ts";

export interface WorkflowGraphIssue {
  readonly code: string;
  readonly message: string;
  readonly path?: string;
}

export class WorkflowDefinitionError extends Error {
  readonly code = "workflow_definition_invalid" as const;
  readonly issues: readonly WorkflowGraphIssue[];

  constructor(issues: readonly WorkflowGraphIssue[]) {
    super(issues.map((issue) => issue.message).join("; "));
    this.name = "WorkflowDefinitionError";
    this.issues = issues;
  }
}

export type CompileWorkflowGraphResult =
  | { readonly ok: true; readonly graph: CompiledWorkflowGraph }
  | { readonly ok: false; readonly issues: readonly WorkflowGraphIssue[] };

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const OUTCOME_STATUSES: readonly WorkflowStepOutcomeStatus[] = Object.freeze([
  "succeeded",
  "failed",
  "cancelled"
]);
const PARTICIPANT_KIND_SET: ReadonlySet<string> = new Set(WORKFLOW_PARTICIPANT_KINDS);
const FORBIDDEN_PATH_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function addIssue(issues: WorkflowGraphIssue[], code: string, message: string, path?: string): void {
  issues.push(path === undefined ? { code, message } : { code, message, path });
}

function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: WorkflowGraphIssue[]
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      addIssue(issues, "unexpected_field", `${path}.${key} is not a supported field.`, `${path}.${key}`);
    }
  }
}

function textField(
  value: unknown,
  path: string,
  issues: WorkflowGraphIssue[],
  max: number,
  { optional = false, allowEmpty = false }: { optional?: boolean; allowEmpty?: boolean } = {}
): string | undefined {
  if (value === undefined) {
    if (!optional) addIssue(issues, "invalid_field", `${path} is required.`, path);
    return undefined;
  }
  if (typeof value !== "string") {
    addIssue(issues, "invalid_field", `${path} must be a string.`, path);
    return undefined;
  }
  if (CONTROL_CHARACTER_PATTERN.test(value)) {
    addIssue(issues, "invalid_field", `${path} must not contain control characters.`, path);
    return undefined;
  }
  const trimmed = value.trim();
  if ((!allowEmpty && trimmed.length === 0) || trimmed.length > max) {
    addIssue(issues, "invalid_field", `${path} must be at most ${max} characters.`, path);
    return undefined;
  }
  return allowEmpty ? trimmed : trimmed || undefined;
}

function integerField(
  value: unknown,
  path: string,
  issues: WorkflowGraphIssue[],
  { min, max, optional = false }: { min: number; max: number; optional?: boolean }
): number | undefined {
  if (value === undefined) {
    if (!optional) addIssue(issues, "invalid_field", `${path} is required.`, path);
    return undefined;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    addIssue(issues, "invalid_field", `${path} must be an integer between ${min} and ${max}.`, path);
    return undefined;
  }
  return value;
}

function parseRoles(value: unknown, issues: WorkflowGraphIssue[]): Map<string, WorkflowRole> {
  const roles = new Map<string, WorkflowRole>();
  if (value === undefined) return roles;
  if (!Array.isArray(value) || value.length > WORKFLOW_MAX_ROLES) {
    addIssue(issues, "invalid_roles", `roles must be an array of at most ${WORKFLOW_MAX_ROLES} entries.`, "roles");
    return roles;
  }
  value.forEach((entry, index) => {
    const path = `roles[${index}]`;
    if (!isWorkflowRecord(entry)) {
      addIssue(issues, "invalid_role", `${path} must be an object.`, path);
      return;
    }
    exactKeys(entry, ["key", "name", "description"], path, issues);
    const key = textField(entry.key, `${path}.key`, issues, 64);
    if (key === undefined) return;
    if (!WORKFLOW_ROLE_KEY_PATTERN.test(key)) {
      addIssue(issues, "invalid_role_key", `${path}.key is not a valid role key.`, `${path}.key`);
      return;
    }
    if (roles.has(key)) {
      addIssue(issues, "duplicate_role", `Role "${key}" is declared more than once.`, `${path}.key`);
      return;
    }
    const name = textField(entry.name, `${path}.name`, issues, 120, { optional: true, allowEmpty: true });
    const description = textField(entry.description, `${path}.description`, issues, 4000, { optional: true, allowEmpty: true });
    roles.set(key, Object.freeze({
      key,
      ...(name ? { name } : {}),
      ...(description ? { description } : {})
    }));
  });
  return roles;
}

function parseRoleBindingEntry(
  entry: unknown,
  path: string,
  roles: ReadonlyMap<string, WorkflowRole>,
  issues: WorkflowGraphIssue[]
): WorkflowRoleBinding | null {
  if (!isWorkflowRecord(entry)) {
    addIssue(issues, "invalid_role_binding", `${path} must be an object.`, path);
    return null;
  }
  const before = issues.length;
  exactKeys(entry, ["role", "participantId", "kind", "capabilityId", "workspaceId", "eventName", "approvalMethod"], path, issues);
  const role = textField(entry.role, `${path}.role`, issues, 64);
  if (role === undefined) return null;
  if (!roles.has(role)) {
    addIssue(issues, "unknown_role_binding", `${path}.role references undeclared role "${role}".`, `${path}.role`);
    return null;
  }
  const participantId = textField(entry.participantId, `${path}.participantId`, issues, 160);
  if (participantId === undefined) return null;
  if (!WORKFLOW_PARTICIPANT_ID_PATTERN.test(participantId)) {
    addIssue(issues, "invalid_participant_id", `${path}.participantId is not a valid participant identifier.`, `${path}.participantId`);
    return null;
  }
  const kind = entry.kind;
  if (typeof kind !== "string" || !PARTICIPANT_KIND_SET.has(kind)) {
    addIssue(issues, "invalid_participant_kind", `${path}.kind must be endpoint, mcp_events or approval.`, `${path}.kind`);
    return null;
  }
  const participantKind = kind as WorkflowParticipantKind;
  const capabilityId = textField(entry.capabilityId, `${path}.capabilityId`, issues, 128, { optional: true });
  if (capabilityId !== undefined && !WORKFLOW_CAPABILITY_ID_PATTERN.test(capabilityId)) {
    addIssue(issues, "invalid_binding_field", `${path}.capabilityId is not a valid capability identifier.`, `${path}.capabilityId`);
  }
  const workspaceId = textField(entry.workspaceId, `${path}.workspaceId`, issues, 128, { optional: true });
  if (workspaceId !== undefined && !WORKFLOW_WORKSPACE_ID_PATTERN.test(workspaceId)) {
    addIssue(issues, "invalid_binding_field", `${path}.workspaceId is not a valid workspace identifier.`, `${path}.workspaceId`);
  }
  const eventName = textField(entry.eventName, `${path}.eventName`, issues, 128, { optional: true });
  if (eventName !== undefined && !WORKFLOW_EVENT_NAME_PATTERN.test(eventName)) {
    addIssue(issues, "invalid_binding_field", `${path}.eventName is not a valid event name.`, `${path}.eventName`);
  }
  const approvalMethod = textField(entry.approvalMethod, `${path}.approvalMethod`, issues, 64, { optional: true });
  if (approvalMethod !== undefined && !WORKFLOW_APPROVAL_METHOD_PATTERN.test(approvalMethod)) {
    addIssue(issues, "invalid_binding_field", `${path}.approvalMethod is not a valid approval method.`, `${path}.approvalMethod`);
  }
  if (participantKind !== "endpoint" && (capabilityId !== undefined || workspaceId !== undefined)) {
    addIssue(issues, "binding_field_mismatch", `${path} declares endpoint fields for a ${participantKind} participant.`, path);
  }
  if (participantKind !== "mcp_events" && eventName !== undefined) {
    addIssue(issues, "binding_field_mismatch", `${path}.eventName applies only to mcp_events participants.`, `${path}.eventName`);
  }
  if (participantKind !== "approval" && approvalMethod !== undefined) {
    addIssue(issues, "binding_field_mismatch", `${path}.approvalMethod applies only to approval participants.`, `${path}.approvalMethod`);
  }
  if (issues.length > before) return null;
  return Object.freeze({
    role,
    participantId,
    kind: participantKind,
    ...(capabilityId !== undefined ? { capabilityId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(eventName !== undefined ? { eventName } : {}),
    ...(approvalMethod !== undefined ? { approvalMethod } : {})
  });
}

function parseRoleBindings(
  value: unknown,
  roles: ReadonlyMap<string, WorkflowRole>,
  issues: WorkflowGraphIssue[],
  pathPrefix = "roleBindings"
): Map<string, WorkflowRoleBinding> {
  const bindings = new Map<string, WorkflowRoleBinding>();
  if (value === undefined) return bindings;
  if (!Array.isArray(value) || value.length > WORKFLOW_MAX_BINDINGS) {
    addIssue(issues, "invalid_role_bindings", `${pathPrefix} must be an array of at most ${WORKFLOW_MAX_BINDINGS} entries.`, pathPrefix);
    return bindings;
  }
  value.forEach((entry, index) => {
    const path = `${pathPrefix}[${index}]`;
    const binding = parseRoleBindingEntry(entry, path, roles, issues);
    if (!binding) return;
    if (bindings.has(binding.role)) {
      addIssue(issues, "duplicate_role_binding", `Role "${binding.role}" is bound more than once.`, path);
      return;
    }
    bindings.set(binding.role, binding);
  });
  return bindings;
}

function pathField(value: unknown, path: string, issues: WorkflowGraphIssue[], optional: boolean): string | undefined {
  if (value === undefined) {
    if (!optional) addIssue(issues, "invalid_path", `${path} is required.`, path);
    return undefined;
  }
  if (typeof value !== "string" || value.length > 200) {
    addIssue(issues, "invalid_path", `${path} must be a dot-separated field path.`, path);
    return undefined;
  }
  if (value === "") {
    if (optional) return "";
    addIssue(issues, "invalid_path", `${path} must not be empty.`, path);
    return undefined;
  }
  if (!WORKFLOW_PATH_PATTERN.test(value) || value.split(".").some((segment) => FORBIDDEN_PATH_SEGMENTS.has(segment))) {
    addIssue(issues, "invalid_path", `${path} must be a dot-separated field path.`, path);
    return undefined;
  }
  return value;
}

function parseCondition(
  value: unknown,
  path: string,
  depth: number,
  counter: { nodes: number },
  issues: WorkflowGraphIssue[]
): WorkflowCondition | null {
  if (!isWorkflowRecord(value)) {
    addIssue(issues, "invalid_condition", `${path} must be an object.`, path);
    return null;
  }
  counter.nodes += 1;
  if (depth > WORKFLOW_MAX_CONDITION_DEPTH || counter.nodes > WORKFLOW_MAX_CONDITION_NODES) {
    addIssue(issues, "condition_too_complex", `${path} exceeds the condition complexity budget.`, path);
    return null;
  }
  const before = issues.length;
  const op = value.op;
  switch (op) {
    case "eq": {
      exactKeys(value, ["op", "path", "value"], path, issues);
      const conditionPath = pathField(value.path, `${path}.path`, issues, false);
      if (!Object.hasOwn(value, "value") || !isWorkflowJsonValue(value.value)) {
        addIssue(issues, "invalid_condition", `${path}.value must be a JSON value.`, `${path}.value`);
      }
      if (issues.length > before || conditionPath === undefined) return null;
      return Object.freeze({ op: "eq", path: conditionPath, value: value.value as WorkflowJson });
    }
    case "in": {
      exactKeys(value, ["op", "path", "values"], path, issues);
      const conditionPath = pathField(value.path, `${path}.path`, issues, false);
      if (!Array.isArray(value.values) || value.values.length === 0 || value.values.length > 64
        || !value.values.every((entry) => isWorkflowJsonValue(entry))) {
        addIssue(issues, "invalid_condition", `${path}.values must be a non-empty array of JSON values.`, `${path}.values`);
      }
      if (issues.length > before || conditionPath === undefined) return null;
      return Object.freeze({
        op: "in",
        path: conditionPath,
        values: Object.freeze((value.values as WorkflowJson[]).slice())
      });
    }
    case "exists": {
      exactKeys(value, ["op", "path", "expect"], path, issues);
      const conditionPath = pathField(value.path, `${path}.path`, issues, false);
      if (value.expect !== undefined && typeof value.expect !== "boolean") {
        addIssue(issues, "invalid_condition", `${path}.expect must be a boolean.`, `${path}.expect`);
      }
      if (issues.length > before || conditionPath === undefined) return null;
      return Object.freeze({
        op: "exists",
        path: conditionPath,
        ...(typeof value.expect === "boolean" ? { expect: value.expect } : {})
      });
    }
    case "and":
    case "or": {
      exactKeys(value, ["op", "conditions"], path, issues);
      if (!Array.isArray(value.conditions) || value.conditions.length === 0 || value.conditions.length > 32) {
        addIssue(issues, "invalid_condition", `${path}.conditions must contain between 1 and 32 entries.`, `${path}.conditions`);
        return null;
      }
      const conditions: WorkflowCondition[] = [];
      for (const [index, entry] of value.conditions.entries()) {
        const compiled = parseCondition(entry, `${path}.conditions[${index}]`, depth + 1, counter, issues);
        if (compiled) conditions.push(compiled);
      }
      if (issues.length > before || conditions.length !== value.conditions.length) return null;
      return Object.freeze({ op, conditions: Object.freeze(conditions) });
    }
    default:
      addIssue(issues, "invalid_condition", `${path}.op must be eq, in, exists, and or or.`, `${path}.op`);
      return null;
  }
}

function parseInputSource(
  value: unknown,
  path: string,
  stepIds: ReadonlySet<string>,
  issues: WorkflowGraphIssue[]
): WorkflowInputSource | null {
  if (!isWorkflowRecord(value)) {
    addIssue(issues, "invalid_binding_source", `${path} must be an object.`, path);
    return null;
  }
  const from = value.from;
  if (from === "run_input") {
    exactKeys(value, ["from", "path"], path, issues);
    const sourcePath = pathField(value.path, `${path}.path`, issues, true);
    if (sourcePath === undefined && value.path !== undefined) return null;
    return Object.freeze({ from: "run_input", ...(sourcePath !== undefined ? { path: sourcePath } : {}) });
  }
  if (from === "step_output") {
    exactKeys(value, ["from", "stepId", "path"], path, issues);
    if (typeof value.stepId !== "string" || !WORKFLOW_STEP_ID_PATTERN.test(value.stepId)) {
      addIssue(issues, "invalid_binding_step", `${path}.stepId is not a valid step id.`, `${path}.stepId`);
      return null;
    }
    if (!stepIds.has(value.stepId)) {
      addIssue(issues, "unknown_binding_step", `${path}.stepId references unknown step "${value.stepId}".`, `${path}.stepId`);
      return null;
    }
    const sourcePath = pathField(value.path, `${path}.path`, issues, true);
    if (sourcePath === undefined && value.path !== undefined) return null;
    return Object.freeze({
      from: "step_output",
      stepId: value.stepId,
      ...(sourcePath !== undefined ? { path: sourcePath } : {})
    });
  }
  if (from === "literal") {
    exactKeys(value, ["from", "value"], path, issues);
    if (!Object.hasOwn(value, "value") || !isWorkflowJsonValue(value.value)) {
      addIssue(issues, "invalid_binding_literal", `${path}.value must be a JSON value.`, `${path}.value`);
      return null;
    }
    return Object.freeze({ from: "literal", value: value.value as WorkflowJson });
  }
  addIssue(issues, "invalid_binding_source", `${path}.from must be run_input, step_output or literal.`, `${path}.from`);
  return null;
}

function parseInputBindings(
  value: unknown,
  path: string,
  stepIds: ReadonlySet<string>,
  issues: WorkflowGraphIssue[]
): readonly WorkflowInputBinding[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > WORKFLOW_MAX_INPUT_BINDINGS) {
    addIssue(issues, "invalid_input_bindings", `${path} must be an array of at most ${WORKFLOW_MAX_INPUT_BINDINGS} entries.`, path);
    return Object.freeze([]);
  }
  const bindings: WorkflowInputBinding[] = [];
  const targets = new Set<string>();
  value.forEach((entry, index) => {
    const bindingPath = `${path}[${index}]`;
    if (!isWorkflowRecord(entry)) {
      addIssue(issues, "invalid_input_binding", `${bindingPath} must be an object.`, bindingPath);
      return;
    }
    exactKeys(entry, ["target", "source"], bindingPath, issues);
    const target = textField(entry.target, `${bindingPath}.target`, issues, 64);
    if (target === undefined) return;
    if (!WORKFLOW_TARGET_NAME_PATTERN.test(target)) {
      addIssue(issues, "invalid_binding_target", `${bindingPath}.target is not a valid target name.`, `${bindingPath}.target`);
      return;
    }
    if (targets.has(target)) {
      addIssue(issues, "duplicate_binding_target", `${bindingPath}.target "${target}" is duplicated.`, `${bindingPath}.target`);
      return;
    }
    targets.add(target);
    const source = parseInputSource(entry.source, `${bindingPath}.source`, stepIds, issues);
    if (source) bindings.push(Object.freeze({ target, source }));
  });
  return Object.freeze(bindings);
}

function parseDispatch(
  value: unknown,
  path: string,
  issues: WorkflowGraphIssue[]
): WorkflowStepDispatch | undefined {
  if (value === undefined) return undefined;
  if (!isWorkflowRecord(value)) {
    addIssue(issues, "invalid_dispatch", `${path} must be an object.`, path);
    return undefined;
  }
  const before = issues.length;
  exactKeys(value, ["capabilityId", "workspaceId", "eventName", "approvalMethod", "prompt"], path, issues);
  const capabilityId = textField(value.capabilityId, `${path}.capabilityId`, issues, 128, { optional: true });
  if (capabilityId !== undefined && !WORKFLOW_CAPABILITY_ID_PATTERN.test(capabilityId)) {
    addIssue(issues, "invalid_dispatch", `${path}.capabilityId is not a valid capability identifier.`, `${path}.capabilityId`);
  }
  const workspaceId = textField(value.workspaceId, `${path}.workspaceId`, issues, 128, { optional: true });
  if (workspaceId !== undefined && !WORKFLOW_WORKSPACE_ID_PATTERN.test(workspaceId)) {
    addIssue(issues, "invalid_dispatch", `${path}.workspaceId is not a valid workspace identifier.`, `${path}.workspaceId`);
  }
  const eventName = textField(value.eventName, `${path}.eventName`, issues, 128, { optional: true });
  if (eventName !== undefined && !WORKFLOW_EVENT_NAME_PATTERN.test(eventName)) {
    addIssue(issues, "invalid_dispatch", `${path}.eventName is not a valid event name.`, `${path}.eventName`);
  }
  const approvalMethod = textField(value.approvalMethod, `${path}.approvalMethod`, issues, 64, { optional: true });
  if (approvalMethod !== undefined && !WORKFLOW_APPROVAL_METHOD_PATTERN.test(approvalMethod)) {
    addIssue(issues, "invalid_dispatch", `${path}.approvalMethod is not a valid approval method.`, `${path}.approvalMethod`);
  }
  const prompt = textField(value.prompt, `${path}.prompt`, issues, 8000, { optional: true });
  if (issues.length > before) return undefined;
  return Object.freeze({
    ...(capabilityId !== undefined ? { capabilityId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(eventName !== undefined ? { eventName } : {}),
    ...(approvalMethod !== undefined ? { approvalMethod } : {}),
    ...(prompt !== undefined ? { prompt } : {})
  });
}

function parseOutputSchema(value: unknown, path: string, issues: WorkflowGraphIssue[]): WorkflowJson | undefined {
  if (value === undefined) return undefined;
  if (!isWorkflowRecord(value) || !isWorkflowJsonValue(value)) {
    addIssue(issues, "invalid_output_schema", `${path} must be a JSON schema object.`, path);
    return undefined;
  }
  return value as WorkflowJson;
}

interface CommonDefinitionFields {
  readonly definitionId: string;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly maxSteps: number;
  readonly roles: Map<string, WorkflowRole>;
}

function compileGraphMode(
  input: Record<string, unknown>,
  common: CommonDefinitionFields,
  issues: WorkflowGraphIssue[]
): CompiledWorkflowGraph | null {
  const rawSteps = input.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0 || rawSteps.length > WORKFLOW_MAX_STEPS_IN_GRAPH) {
    addIssue(issues, "invalid_steps", `steps must contain between 1 and ${WORKFLOW_MAX_STEPS_IN_GRAPH} entries.`, "steps");
    return null;
  }
  const orderedIds: string[] = [];
  const stepIds = new Set<string>();
  rawSteps.forEach((rawStep, index) => {
    const path = `steps[${index}]`;
    if (!isWorkflowRecord(rawStep)) {
      addIssue(issues, "invalid_step", `${path} must be an object.`, path);
      return;
    }
    const id = rawStep.id;
    if (typeof id !== "string" || !WORKFLOW_STEP_ID_PATTERN.test(id)) {
      addIssue(issues, "invalid_step_id", `${path}.id is not a valid step identifier.`, `${path}.id`);
      return;
    }
    if (isReservedWorkflowStepId(id)) {
      addIssue(issues, "reserved_step_id", `Step id "${id}" is reserved for a terminal status.`, `${path}.id`);
      return;
    }
    if (stepIds.has(id)) {
      addIssue(issues, "duplicate_step_id", `Step id "${id}" is declared more than once.`, `${path}.id`);
      return;
    }
    stepIds.add(id);
    orderedIds.push(id);
  });

  const steps = new Map<string, CompiledWorkflowStep>();
  rawSteps.forEach((rawStep, index) => {
    if (!isWorkflowRecord(rawStep)) return;
    const id = rawStep.id;
    if (typeof id !== "string" || !stepIds.has(id) || steps.has(id)) return;
    const path = `steps[${index}]`;
    exactKeys(rawStep, ["id", "name", "role", "description", "inputBindings", "outputSchema", "maxVisits", "timeoutMs", "dispatch"], path, issues);
    const role = textField(rawStep.role, `${path}.role`, issues, 64);
    if (role !== undefined) {
      if (!WORKFLOW_ROLE_KEY_PATTERN.test(role)) {
        addIssue(issues, "invalid_step_role", `${path}.role is not a valid role key.`, `${path}.role`);
      } else if (!common.roles.has(role)) {
        addIssue(issues, "unknown_step_role", `${path}.role references undeclared role "${role}".`, `${path}.role`);
      }
    }
    const name = textField(rawStep.name, `${path}.name`, issues, 120, { optional: true, allowEmpty: true }) || id;
    const description = textField(rawStep.description, `${path}.description`, issues, 4000, { optional: true, allowEmpty: true }) ?? "";
    const inputBindings = parseInputBindings(rawStep.inputBindings, `${path}.inputBindings`, stepIds, issues);
    const outputSchema = parseOutputSchema(rawStep.outputSchema, `${path}.outputSchema`, issues);
    const maxVisits = integerField(rawStep.maxVisits, `${path}.maxVisits`, issues, {
      min: 1, max: WORKFLOW_MAX_VISITS_LIMIT, optional: true
    }) ?? WORKFLOW_DEFAULT_MAX_VISITS;
    const timeoutMs = integerField(rawStep.timeoutMs, `${path}.timeoutMs`, issues, {
      min: 1, max: WORKFLOW_MAX_TIMEOUT_MS, optional: true
    });
    const dispatch = parseDispatch(rawStep.dispatch, `${path}.dispatch`, issues) ?? Object.freeze({});
    steps.set(id, Object.freeze({
      id,
      name,
      role: role ?? "",
      description,
      inputBindings,
      ...(outputSchema !== undefined ? { outputSchema } : {}),
      maxVisits,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      dispatch
    }));
  });

  const entryRaw = input.entryStepId;
  let entryStepId = orderedIds[0] ?? "";
  if (entryRaw !== undefined) {
    if (typeof entryRaw !== "string" || !stepIds.has(entryRaw)) {
      addIssue(issues, "invalid_entry_step", `entryStepId must reference a declared step.`, "entryStepId");
    } else {
      entryStepId = entryRaw;
    }
  }

  const rawTransitions = input.transitions;
  if (!Array.isArray(rawTransitions) || rawTransitions.length === 0 || rawTransitions.length > WORKFLOW_MAX_TRANSITIONS) {
    addIssue(issues, "invalid_transitions", `transitions must contain between 1 and ${WORKFLOW_MAX_TRANSITIONS} entries.`, "transitions");
    return null;
  }
  const transitionLists = new Map<string, WorkflowTransition[]>();
  for (const id of stepIds) transitionLists.set(id, []);
  const conditionCounter = { nodes: 0 };
  rawTransitions.forEach((rawTransition, index) => {
    const path = `transitions[${index}]`;
    if (!isWorkflowRecord(rawTransition)) {
      addIssue(issues, "invalid_transition", `${path} must be an object.`, path);
      return;
    }
    const before = issues.length;
    exactKeys(rawTransition, ["from", "to", "onStatus", "when", "label"], path, issues);
    if (typeof rawTransition.from !== "string" || !stepIds.has(rawTransition.from)) {
      addIssue(issues, "invalid_transition_from", `${path}.from must reference a declared step.`, `${path}.from`);
    }
    const to = rawTransition.to;
    const toStep = typeof to === "string" && stepIds.has(to);
    const toTerminal = isWorkflowTerminalStatus(to);
    if (!toStep && !toTerminal) {
      addIssue(issues, "invalid_transition_to", `${path}.to must reference a declared step or terminal status.`, `${path}.to`);
    }
    let onStatus: WorkflowStepOutcomeStatus | undefined;
    if (rawTransition.onStatus !== undefined) {
      if (typeof rawTransition.onStatus !== "string"
        || !OUTCOME_STATUSES.includes(rawTransition.onStatus as WorkflowStepOutcomeStatus)) {
        addIssue(issues, "invalid_transition_status", `${path}.onStatus must be succeeded, failed or cancelled.`, `${path}.onStatus`);
      } else {
        onStatus = rawTransition.onStatus as WorkflowStepOutcomeStatus;
      }
    }
    let when: WorkflowCondition | undefined;
    if (rawTransition.when !== undefined) {
      const compiled = parseCondition(rawTransition.when, `${path}.when`, 1, conditionCounter, issues);
      if (compiled) when = compiled;
    }
    const label = textField(rawTransition.label, `${path}.label`, issues, 160, { optional: true });
    if (issues.length > before) return;
    const transition: WorkflowTransition = Object.freeze({
      from: rawTransition.from as string,
      to: to as string,
      ...(onStatus !== undefined ? { onStatus } : {}),
      ...(when !== undefined ? { when } : {}),
      ...(label !== undefined ? { label } : {})
    });
    transitionLists.get(transition.from)?.push(transition);
  });

  const transitionsRecord: Record<string, readonly WorkflowTransition[]> = {};
  for (const [id, list] of transitionLists) {
    if (list.length === 0) {
      addIssue(issues, "step_without_transition", `Step "${id}" has no outgoing transition.`, "transitions");
    }
    transitionsRecord[id] = Object.freeze(list);
  }

  // Reachability from the entry step.
  const reachable = new Set<string>();
  if (entryStepId) {
    const stack = [entryStepId];
    while (stack.length > 0) {
      const current = stack.pop() as string;
      if (reachable.has(current)) continue;
      reachable.add(current);
      for (const transition of transitionsRecord[current] ?? []) {
        if (stepIds.has(transition.to)) stack.push(transition.to);
      }
    }
  }
  for (const id of orderedIds) {
    if (!reachable.has(id)) {
      addIssue(issues, "step_unreachable", `Step "${id}" is not reachable from the entry step.`, "steps");
    }
  }

  // Co-reachability to a terminal status (ignoring condition guards).
  const reverse = new Map<string, string[]>();
  for (const id of stepIds) reverse.set(id, []);
  const terminalReachers = new Set<string>();
  const queue: string[] = [];
  for (const [from, list] of Object.entries(transitionsRecord)) {
    for (const transition of list) {
      if (isWorkflowTerminalStatus(transition.to)) {
        if (!terminalReachers.has(from)) {
          terminalReachers.add(from);
          queue.push(from);
        }
      } else {
        reverse.get(transition.to)?.push(from);
      }
    }
  }
  while (queue.length > 0) {
    const current = queue.pop() as string;
    for (const previous of reverse.get(current) ?? []) {
      if (!terminalReachers.has(previous)) {
        terminalReachers.add(previous);
        queue.push(previous);
      }
    }
  }
  for (const id of orderedIds) {
    if (!terminalReachers.has(id)) {
      addIssue(issues, "step_cannot_reach_terminal", `Step "${id}" cannot reach a terminal status.`, "steps");
    }
  }

  return Object.freeze({
    protocol: WORKFLOW_PROTOCOL_VERSION,
    definitionId: common.definitionId,
    name: common.name,
    description: common.description,
    version: common.version,
    entryStepId,
    maxSteps: common.maxSteps,
    stepIds: Object.freeze(orderedIds.slice()),
    steps: Object.freeze(Object.fromEntries(steps)),
    transitions: Object.freeze(transitionsRecord),
    roles: Object.freeze(Object.fromEntries(common.roles)),
    roleBindings: Object.freeze(Object.fromEntries(parseRoleBindings(input.roleBindings, common.roles, issues)))
  });
}

interface ParsedStage {
  readonly id: string;
  readonly name: string;
  readonly roleKey: string;
  readonly description: string;
  readonly kind: "endpoint" | "mcp_event" | "approval";
  readonly target?: string;
  readonly participantId?: string;
  readonly capabilityId?: string;
  readonly workspaceId?: string;
  readonly eventName?: string;
  readonly requireApproval: boolean;
  readonly approvalMethod?: string;
  readonly maxVisits: number;
  readonly timeoutMs?: number;
}

function compileStagesMode(
  input: Record<string, unknown>,
  common: CommonDefinitionFields,
  issues: WorkflowGraphIssue[]
): CompiledWorkflowGraph | null {
  const rawStages = input.stages;
  if (!Array.isArray(rawStages) || rawStages.length === 0 || rawStages.length > WORKFLOW_MAX_STEPS_IN_GRAPH) {
    addIssue(issues, "invalid_stages", `stages must contain between 1 and ${WORKFLOW_MAX_STEPS_IN_GRAPH} entries.`, "stages");
    return null;
  }
  const stages: ParsedStage[] = [];
  const stageIds = new Set<string>();
  rawStages.forEach((rawStage, index) => {
    const path = `stages[${index}]`;
    if (!isWorkflowRecord(rawStage)) {
      addIssue(issues, "invalid_stage", `${path} must be an object.`, path);
      return;
    }
    exactKeys(rawStage, [
      "id", "name", "role", "description", "kind", "target", "participantId", "capabilityId",
      "workspaceId", "eventName", "requireApproval", "approvalMethod", "maxVisits", "timeoutMs"
    ], path, issues);
    const id = rawStage.id;
    if (typeof id !== "string" || !WORKFLOW_STEP_ID_PATTERN.test(id) || isReservedWorkflowStepId(id)) {
      addIssue(issues, "invalid_stage_id", `${path}.id is not a valid stage identifier.`, `${path}.id`);
      return;
    }
    if (stageIds.has(id)) {
      addIssue(issues, "duplicate_stage_id", `Stage id "${id}" is declared more than once.`, `${path}.id`);
      return;
    }
    stageIds.add(id);
    const kind = rawStage.kind;
    if (kind !== "endpoint" && kind !== "mcp_event" && kind !== "approval") {
      addIssue(issues, "invalid_stage_kind", `${path}.kind must be endpoint, mcp_event or approval.`, `${path}.kind`);
      return;
    }
    const name = textField(rawStage.name, `${path}.name`, issues, 120, { optional: true, allowEmpty: true }) || id;
    const description = textField(rawStage.description, `${path}.description`, issues, 4000, { optional: true, allowEmpty: true }) ?? "";
    const roleKey = textField(rawStage.role, `${path}.role`, issues, 64, { optional: true }) ?? id;
    if (!WORKFLOW_ROLE_KEY_PATTERN.test(roleKey)) {
      addIssue(issues, "invalid_stage_role", `${path}.role is not a valid role key.`, `${path}.role`);
    }
    const target = textField(rawStage.target, `${path}.target`, issues, 160, { optional: true });
    const participantId = textField(rawStage.participantId, `${path}.participantId`, issues, 160, { optional: true });
    if (participantId !== undefined && !WORKFLOW_PARTICIPANT_ID_PATTERN.test(participantId)) {
      addIssue(issues, "invalid_participant_id", `${path}.participantId is not a valid participant identifier.`, `${path}.participantId`);
    }
    const capabilityId = textField(rawStage.capabilityId, `${path}.capabilityId`, issues, 128, { optional: true });
    if (capabilityId !== undefined && !WORKFLOW_CAPABILITY_ID_PATTERN.test(capabilityId)) {
      addIssue(issues, "invalid_stage_field", `${path}.capabilityId is not a valid capability identifier.`, `${path}.capabilityId`);
    }
    const workspaceId = textField(rawStage.workspaceId, `${path}.workspaceId`, issues, 128, { optional: true });
    if (workspaceId !== undefined && !WORKFLOW_WORKSPACE_ID_PATTERN.test(workspaceId)) {
      addIssue(issues, "invalid_stage_field", `${path}.workspaceId is not a valid workspace identifier.`, `${path}.workspaceId`);
    }
    const eventName = textField(rawStage.eventName, `${path}.eventName`, issues, 128, { optional: true });
    if (eventName !== undefined && !WORKFLOW_EVENT_NAME_PATTERN.test(eventName)) {
      addIssue(issues, "invalid_stage_field", `${path}.eventName is not a valid event name.`, `${path}.eventName`);
    }
    const approvalMethod = textField(rawStage.approvalMethod, `${path}.approvalMethod`, issues, 64, { optional: true });
    if (approvalMethod !== undefined && !WORKFLOW_APPROVAL_METHOD_PATTERN.test(approvalMethod)) {
      addIssue(issues, "invalid_stage_field", `${path}.approvalMethod is not a valid approval method.`, `${path}.approvalMethod`);
    }
    if (rawStage.requireApproval !== undefined && typeof rawStage.requireApproval !== "boolean") {
      addIssue(issues, "invalid_stage", `${path}.requireApproval must be a boolean.`, `${path}.requireApproval`);
    }
    const requireApproval = typeof rawStage.requireApproval === "boolean" ? rawStage.requireApproval : kind === "approval";
    if (kind === "endpoint") {
      if (capabilityId === undefined) addIssue(issues, "stage_capability_required", `${path}.capabilityId is required for endpoint stages.`, `${path}.capabilityId`);
      if (eventName !== undefined || (approvalMethod !== undefined && requireApproval !== true)) {
        addIssue(issues, "stage_field_mismatch", `${path} declares fields that do not apply to endpoint stages.`, path);
      }
    } else if (kind === "mcp_event") {
      if (eventName === undefined) addIssue(issues, "stage_event_required", `${path}.eventName is required for mcp_event stages.`, `${path}.eventName`);
      if (capabilityId !== undefined || workspaceId !== undefined || (approvalMethod !== undefined && requireApproval !== true)) {
        addIssue(issues, "stage_field_mismatch", `${path} declares fields that do not apply to mcp_event stages.`, path);
      }
    } else {
      if (requireApproval !== true) addIssue(issues, "stage_approval_required", `${path}.requireApproval must be true for approval stages.`, `${path}.requireApproval`);
      if (capabilityId !== undefined || workspaceId !== undefined || eventName !== undefined) addIssue(issues, "stage_field_mismatch", `${path} declares fields that do not apply to approval stages.`, path);
    }
    const maxVisits = integerField(rawStage.maxVisits, `${path}.maxVisits`, issues, {
      min: 1, max: WORKFLOW_MAX_VISITS_LIMIT, optional: true
    }) ?? WORKFLOW_DEFAULT_MAX_VISITS;
    const timeoutMs = integerField(rawStage.timeoutMs, `${path}.timeoutMs`, issues, {
      min: 1, max: WORKFLOW_MAX_TIMEOUT_MS, optional: true
    });
    stages.push({
      id,
      name,
      roleKey,
      description,
      kind,
      ...(target !== undefined ? { target } : {}),
      ...(participantId !== undefined ? { participantId } : {}),
      ...(capabilityId !== undefined ? { capabilityId } : {}),
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(eventName !== undefined ? { eventName } : {}),
      requireApproval,
      ...(approvalMethod !== undefined ? { approvalMethod } : {}),
      maxVisits,
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    });
  });
  if (issues.length > 0) return null;

  // Synthesize role declarations for stages, keeping explicit role metadata.
  for (const stage of stages) {
    if (!common.roles.has(stage.roleKey)) {
      common.roles.set(stage.roleKey, Object.freeze({
        key: stage.roleKey,
        name: stage.name,
        ...(stage.description ? { description: stage.description } : {})
      }));
    }
  }
  const explicitBindings = parseRoleBindings(input.roleBindings, common.roles, issues);
  const bindingMap = new Map<string, WorkflowRoleBinding>(explicitBindings);
  const steps = new Map<string, CompiledWorkflowStep>();
  const orderedStepIds: string[] = [];
  const extraRoles: WorkflowRole[] = [];

  for (const [index, stage] of stages.entries()) {
    const kind: WorkflowParticipantKind = stage.kind === "mcp_event" ? "mcp_events" : stage.kind;
    const declaredBinding = bindingMap.get(stage.roleKey);
    if (declaredBinding && declaredBinding.kind !== kind) {
      addIssue(
        issues,
        "stage_binding_kind_mismatch",
        `Stage "${stage.id}" uses role "${stage.roleKey}" bound as ${declaredBinding.kind}, but the stage kind is ${stage.kind}.`,
        `stages[${index}]`
      );
      continue;
    }
    const approvalMethod = stage.approvalMethod
      ?? (stage.kind === "approval" && stage.target && WORKFLOW_APPROVAL_METHOD_PATTERN.test(stage.target)
        ? stage.target
        : "approval");
    if (!declaredBinding) {
      const participantId = stage.participantId ?? stage.target ?? stage.id;
      if (!WORKFLOW_PARTICIPANT_ID_PATTERN.test(participantId)) {
        addIssue(issues, "invalid_participant_id", `Stage "${stage.id}" does not resolve a valid participant identifier.`, `stages[${index}]`);
        continue;
      }
      if (kind === "endpoint") {
        bindingMap.set(stage.roleKey, Object.freeze({
          role: stage.roleKey,
          participantId,
          kind,
          ...(stage.capabilityId !== undefined ? { capabilityId: stage.capabilityId } : {}),
          ...(stage.workspaceId !== undefined ? { workspaceId: stage.workspaceId } : {})
        }));
      } else if (kind === "mcp_events") {
        bindingMap.set(stage.roleKey, Object.freeze({
          role: stage.roleKey,
          participantId,
          kind,
          ...(stage.eventName !== undefined ? { eventName: stage.eventName } : {})
        }));
      } else {
        bindingMap.set(stage.roleKey, Object.freeze({ role: stage.roleKey, participantId, kind, approvalMethod }));
      }
    }
    if (stage.requireApproval && stage.kind !== "approval") {
      const gateStepId = `${stage.id}.approval`;
      if (!WORKFLOW_STEP_ID_PATTERN.test(gateStepId) || steps.has(gateStepId)) {
        addIssue(issues, "invalid_stage_gate", `Stage "${stage.id}" approval gate collides with another step id.`, `stages[${index}]`);
        continue;
      }
      const gateRoleKey = `${stage.roleKey.slice(0, 47)}.approval.${index}`;
      extraRoles.push(Object.freeze({
        key: gateRoleKey,
        name: `${stage.name} approval`,
        description: `Approval gate before stage "${stage.id}".`
      }));
      const gateParticipantId = `approval:${stage.id}`;
      bindingMap.set(gateRoleKey, Object.freeze({
        role: gateRoleKey,
        participantId: WORKFLOW_PARTICIPANT_ID_PATTERN.test(gateParticipantId) ? gateParticipantId : `approval-stage-${index}`,
        kind: "approval",
        approvalMethod
      }));
      steps.set(gateStepId, Object.freeze({
        id: gateStepId,
        name: `${stage.name} approval`,
        role: gateRoleKey,
        description: `Approval gate before stage "${stage.id}".`,
        inputBindings: Object.freeze([]),
        maxVisits: 1,
        ...(stage.timeoutMs !== undefined ? { timeoutMs: stage.timeoutMs } : {}),
        dispatch: Object.freeze({ approvalMethod })
      }));
      orderedStepIds.push(gateStepId);
    }
    steps.set(stage.id, Object.freeze({
      id: stage.id,
      name: stage.name,
      role: stage.roleKey,
      description: stage.description,
      inputBindings: Object.freeze([]),
      maxVisits: stage.maxVisits,
      ...(stage.timeoutMs !== undefined ? { timeoutMs: stage.timeoutMs } : {}),
      dispatch: Object.freeze(
        kind === "endpoint"
          ? {
            ...(stage.capabilityId !== undefined ? { capabilityId: stage.capabilityId } : {}),
            ...(stage.workspaceId !== undefined ? { workspaceId: stage.workspaceId } : {})
          }
          : kind === "mcp_events"
            ? { ...(stage.eventName !== undefined ? { eventName: stage.eventName } : {}) }
            : { approvalMethod }
      )
    }));
    orderedStepIds.push(stage.id);
  }
  for (const role of extraRoles) {
    if (!common.roles.has(role.key)) common.roles.set(role.key, role);
  }
  if (issues.length > 0) return null;

  const transitionsRecord: Record<string, readonly WorkflowTransition[]> = {};
  orderedStepIds.forEach((id, index) => {
    const next = orderedStepIds[index + 1] ?? "completed";
    transitionsRecord[id] = Object.freeze([
      Object.freeze({ from: id, to: next, onStatus: "succeeded" as const }),
      Object.freeze({ from: id, to: "failed", onStatus: "failed" as const }),
      Object.freeze({ from: id, to: "cancelled", onStatus: "cancelled" as const })
    ]);
  });
  return Object.freeze({
    protocol: WORKFLOW_PROTOCOL_VERSION,
    definitionId: common.definitionId,
    name: common.name,
    description: common.description,
    version: common.version,
    entryStepId: orderedStepIds[0] as string,
    maxSteps: common.maxSteps,
    stepIds: Object.freeze(orderedStepIds.slice()),
    steps: Object.freeze(Object.fromEntries(steps)),
    transitions: Object.freeze(transitionsRecord),
    roles: Object.freeze(Object.fromEntries(common.roles)),
    roleBindings: Object.freeze(Object.fromEntries(bindingMap))
  });
}

export function compileWorkflowDefinition(input: unknown): CompileWorkflowGraphResult {
  const issues: WorkflowGraphIssue[] = [];
  if (!isWorkflowRecord(input)) {
    return { ok: false, issues: [{ code: "invalid_workflow_definition", message: "Workflow definition must be an object." }] };
  }
  exactKeys(input, [
    "workflowId", "name", "description", "version", "entryStepId", "maxSteps",
    "steps", "transitions", "stages", "roles", "roleBindings"
  ], "workflow", issues);
  const workflowId = input.workflowId;
  if (typeof workflowId !== "string" || !WORKFLOW_DEFINITION_ID_PATTERN.test(workflowId)) {
    addIssue(issues, "invalid_workflow_id", "workflowId must be a valid workflow identifier.", "workflowId");
  }
  const name = textField(input.name, "name", issues, 200, { optional: true, allowEmpty: true }) || (typeof workflowId === "string" ? workflowId : "workflow");
  const description = textField(input.description, "description", issues, 4000, { optional: true, allowEmpty: true }) ?? "";
  let version = "1";
  if (input.version !== undefined) {
    if (typeof input.version !== "string" || !WORKFLOW_VERSION_PATTERN.test(input.version)) {
      addIssue(issues, "invalid_version", "version must be a bounded version token.", "version");
    } else {
      version = input.version;
    }
  }
  const maxSteps = integerField(input.maxSteps, "maxSteps", issues, {
    min: 1, max: WORKFLOW_MAX_STEPS_LIMIT, optional: true
  }) ?? WORKFLOW_DEFAULT_MAX_STEPS;
  const roles = parseRoles(input.roles, issues);
  const hasSteps = input.steps !== undefined;
  const hasStages = input.stages !== undefined;
  if (hasSteps && hasStages) {
    addIssue(issues, "ambiguous_definition", "A workflow definition declares either steps or stages, not both.", "steps");
    return { ok: false, issues };
  }
  if (!hasSteps && !hasStages) {
    addIssue(issues, "missing_steps", "A workflow definition must declare steps or stages.", "steps");
    return { ok: false, issues };
  }
  if (hasStages && (input.transitions !== undefined || input.entryStepId !== undefined)) {
    addIssue(
      issues,
      "ambiguous_definition",
      "Stage workflows derive transitions and the entry step; declare steps and transitions for a custom graph.",
      input.transitions !== undefined ? "transitions" : "entryStepId"
    );
    return { ok: false, issues };
  }
  const common: CommonDefinitionFields = {
    definitionId: typeof workflowId === "string" ? workflowId : "",
    name,
    description,
    version,
    maxSteps,
    roles
  };
  const graph = hasStages
    ? compileStagesMode(input, common, issues)
    : compileGraphMode(input, common, issues);
  if (!graph || issues.length > 0) return { ok: false, issues };
  return { ok: true, graph };
}

export function assertWorkflowDefinition(input: unknown): CompiledWorkflowGraph {
  const result = compileWorkflowDefinition(input);
  if (!result.ok) throw new WorkflowDefinitionError(result.issues);
  return result.graph;
}

/** Selects the first declared transition matching the step outcome status and output condition. */
export function selectWorkflowTransition(
  transitions: readonly WorkflowTransition[],
  status: WorkflowStepOutcomeStatus,
  output: unknown,
  context: WorkflowConditionContext = {}
): WorkflowTransition | undefined {
  for (const transition of transitions) {
    if (transition.onStatus !== undefined && transition.onStatus !== status) continue;
    if (transition.when !== undefined && !evaluateWorkflowCondition(transition.when, output, context)) continue;
    return transition;
  }
  return undefined;
}

export type CompileWorkflowRoleBindingsResult =
  | { readonly ok: true; readonly bindings: Readonly<Record<string, WorkflowRoleBinding>> }
  | { readonly ok: false; readonly issues: readonly WorkflowGraphIssue[] };

/** Validates a role-binding list (for example a run-level override) against declared roles. */
export function compileWorkflowRoleBindings(
  roles: Readonly<Record<string, WorkflowRole>>,
  value: unknown
): CompileWorkflowRoleBindingsResult {
  const issues: WorkflowGraphIssue[] = [];
  const roleMap = new Map<string, WorkflowRole>(Object.entries(roles));
  const bindings = parseRoleBindings(value, roleMap, issues);
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, bindings: Object.freeze(Object.fromEntries(bindings)) };
}
