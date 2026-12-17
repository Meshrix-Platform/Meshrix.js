import { canonicalEqual } from "../serialization/canonical-json.ts";
import {
  isWorkflowRecord,
  type WorkflowCondition,
  type WorkflowInputBinding,
  type WorkflowJson
} from "./schema.ts";

const PATH_SEGMENT_PATTERN = /^[A-Za-z0-9_$-]+$/u;

/** Resolves a dot-separated path against a JSON value. An empty path is the root. */
export function resolveWorkflowPath(value: unknown, path: string): unknown {
  if (!path) return value;
  let current: unknown = value;
  for (const segment of path.split(".")) {
    if (!PATH_SEGMENT_PATTERN.test(segment) || segment === "__proto__" || segment === "constructor" || segment === "prototype") {
      return undefined;
    }
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9][0-9]*)$/u.test(segment)) return undefined;
      current = current[Number(segment)];
      continue;
    }
    if (!isWorkflowRecord(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

export interface WorkflowConditionContext {
  readonly visits?: Readonly<Record<string, number>>;
  readonly stepCount?: number;
  readonly stepId?: string;
  readonly attempt?: number;
  readonly errorCode?: string;
}

/**
 * Resolves a condition path. Paths beginning with `$` address the evaluation
 * context (`$visits.<stepId>`, `$stepCount`, `$stepId`, `$attempt`,
 * `$errorCode`); every other path addresses the step output.
 */
export function resolveWorkflowConditionPath(
  path: string,
  value: unknown,
  context: WorkflowConditionContext = {}
): unknown {
  if (!path.startsWith("$")) return resolveWorkflowPath(value, path);
  const segments = path.split(".");
  const head = segments[0];
  const tail = segments.slice(1).join(".");
  switch (head) {
    case "$visits":
      return tail ? resolveWorkflowPath(context.visits ?? {}, tail) : (context.visits ?? {});
    case "$stepCount":
      return tail ? undefined : context.stepCount;
    case "$stepId":
      return tail ? undefined : context.stepId;
    case "$attempt":
      return tail ? undefined : context.attempt;
    case "$errorCode":
      return tail ? undefined : context.errorCode;
    default:
      return undefined;
  }
}

/** Evaluates a structured output condition. Missing paths never satisfy eq/in/exists(true). */
export function evaluateWorkflowCondition(
  condition: WorkflowCondition,
  value: unknown,
  context: WorkflowConditionContext = {}
): boolean {
  switch (condition.op) {
    case "eq": {
      const resolved = resolveWorkflowConditionPath(condition.path, value, context);
      return resolved !== undefined && canonicalEqual(resolved, condition.value);
    }
    case "in": {
      const resolved = resolveWorkflowConditionPath(condition.path, value, context);
      return resolved !== undefined && condition.values.some((candidate) => canonicalEqual(resolved, candidate));
    }
    case "exists": {
      const resolved = resolveWorkflowConditionPath(condition.path, value, context);
      const expect = condition.expect !== false;
      return expect ? resolved !== undefined : resolved === undefined;
    }
    case "and":
      return condition.conditions.every((entry) => evaluateWorkflowCondition(entry, value, context));
    case "or":
      return condition.conditions.some((entry) => evaluateWorkflowCondition(entry, value, context));
    default:
      return false;
  }
}

export interface WorkflowInputBindingContext {
  readonly runInput: WorkflowJson;
  readonly outputs: Readonly<Record<string, WorkflowJson>>;
}

/** Builds a step input object from declared input bindings. Unresolved paths are omitted. */
export function buildWorkflowStepInput(
  bindings: readonly WorkflowInputBinding[],
  context: WorkflowInputBindingContext
): WorkflowJson {
  if (bindings.length === 0) {
    return {
      runInput: context.runInput,
      outputs: { ...context.outputs }
    };
  }
  const input: { [key: string]: WorkflowJson } = {};
  for (const binding of bindings) {
    let resolved: unknown;
    switch (binding.source.from) {
      case "run_input":
        resolved = resolveWorkflowPath(context.runInput, binding.source.path ?? "");
        break;
      case "step_output": {
        const output = Object.hasOwn(context.outputs, binding.source.stepId)
          ? context.outputs[binding.source.stepId]
          : undefined;
        resolved = output === undefined ? undefined : resolveWorkflowPath(output, binding.source.path ?? "");
        break;
      }
      case "literal":
        resolved = binding.source.value;
        break;
      default:
        resolved = undefined;
    }
    if (resolved === undefined) continue;
    input[binding.target] = resolved as WorkflowJson;
  }
  return input;
}
