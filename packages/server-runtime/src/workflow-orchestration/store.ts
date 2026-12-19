import path from "node:path";

import type { CompiledWorkflowGraph, WorkflowRunState } from "@meshrix/contracts/workflows";
import {
  WORKFLOW_PROTOCOL_VERSION,
  isWorkflowRecord
} from "@meshrix/contracts/workflows/schema";
import { parseWorkflowRunState } from "@meshrix/foundation/workflow/orchestration";
import { ensurePrivateSqliteLocation, withPrivateFileCreationMask } from "@meshrix/foundation/storage/private-sqlite";
import { openSqliteDatabase } from "@meshrix/foundation/storage/sqlite-database";

export const WORKFLOW_ORCHESTRATION_DB_FILENAME = "workflow-orchestration.db";

export interface WorkflowDefinitionRecord {
  readonly definitionId: string;
  readonly version: string;
  readonly graph: CompiledWorkflowGraph;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface WorkflowRunRecord {
  readonly runId: string;
  readonly definitionId: string;
  readonly definitionVersion: string;
  readonly status: WorkflowRunState["status"];
  readonly state: WorkflowRunState;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export type WorkflowDispatchKind = "endpoint" | "mcp_events" | "approval";

export interface WorkflowDispatchRecord {
  readonly requestId: string;
  readonly runId: string;
  readonly stepExecutionId: string;
  readonly stepId: string;
  readonly participantId: string;
  readonly kind: WorkflowDispatchKind;
  readonly taskId: string | null;
  readonly createdAtMs: number;
}

export interface WorkflowOrchestrationStore {
  putDefinition(graph: CompiledWorkflowGraph, nowMs: number): WorkflowDefinitionRecord;
  getDefinition(definitionId: string, version?: string): WorkflowDefinitionRecord | null;
  listDefinitions(): readonly WorkflowDefinitionRecord[];
  putRun(state: WorkflowRunState): WorkflowRunRecord;
  getRun(runId: string): WorkflowRunRecord | null;
  listRuns(definitionId?: string): readonly WorkflowRunRecord[];
  recordDispatch(record: WorkflowDispatchRecord): void;
  dispatchForStep(runId: string, stepExecutionId: string): WorkflowDispatchRecord | null;
  listDispatches(runId: string): readonly WorkflowDispatchRecord[];
  close(): void;
}

interface DefinitionRow {
  readonly definition_id: string;
  readonly version: string;
  readonly graph_json: string;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

interface RunRow {
  readonly run_id: string;
  readonly definition_id: string;
  readonly definition_version: string;
  readonly status: string;
  readonly state_json: string;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

interface DispatchRow {
  readonly request_id: string;
  readonly run_id: string;
  readonly step_execution_id: string;
  readonly step_id: string;
  readonly participant_id: string;
  readonly kind: string;
  readonly task_id: string | null;
  readonly created_at_ms: number;
}

function parseStoredGraph(raw: unknown): CompiledWorkflowGraph {
  if (!isWorkflowRecord(raw) || raw.protocol !== WORKFLOW_PROTOCOL_VERSION
    || typeof raw.definitionId !== "string" || typeof raw.entryStepId !== "string"
    || typeof raw.name !== "string" || typeof raw.description !== "string"
    || typeof raw.version !== "string" || typeof raw.maxSteps !== "number"
    || !Array.isArray(raw.stepIds) || !isWorkflowRecord(raw.steps)
    || !isWorkflowRecord(raw.transitions) || !isWorkflowRecord(raw.roles)
    || !isWorkflowRecord(raw.roleBindings)) {
    throw new Error("Stored workflow graph is invalid.");
  }
  return raw as unknown as CompiledWorkflowGraph;
}

function parseRunRow(row: RunRow): WorkflowRunRecord {
  let decoded: unknown;
  try {
    decoded = JSON.parse(row.state_json);
  } catch {
    throw new Error(`Stored workflow run "${row.run_id}" state is not valid JSON.`);
  }
  const parsed = parseWorkflowRunState(decoded);
  if (!parsed.ok) throw new Error(`Stored workflow run "${row.run_id}" state is invalid: ${parsed.message}`);
  return Object.freeze({
    runId: row.run_id,
    definitionId: row.definition_id,
    definitionVersion: row.definition_version,
    status: parsed.state.status,
    state: parsed.state,
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms)
  });
}

function parseDispatchRow(row: DispatchRow): WorkflowDispatchRecord {
  if (row.kind !== "endpoint" && row.kind !== "mcp_events" && row.kind !== "approval") {
    throw new Error("Stored workflow dispatch kind is invalid.");
  }
  return Object.freeze({
    requestId: row.request_id,
    runId: row.run_id,
    stepExecutionId: row.step_execution_id,
    stepId: row.step_id,
    participantId: row.participant_id,
    kind: row.kind,
    taskId: row.task_id,
    createdAtMs: Number(row.created_at_ms)
  });
}

function definitionRecord(row: DefinitionRow): WorkflowDefinitionRecord {
  let decoded: unknown;
  try {
    decoded = JSON.parse(row.graph_json);
  } catch {
    throw new Error(`Stored workflow definition "${row.definition_id}" is not valid JSON.`);
  }
  const graph = parseStoredGraph(decoded);
  return Object.freeze({
    definitionId: row.definition_id,
    version: row.version,
    graph,
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms)
  });
}

export function openWorkflowOrchestrationStore(
  { userDataPath = "", databasePath = "" }: { userDataPath?: string; databasePath?: string } = {}
): WorkflowOrchestrationStore {
  const requestedPath = databasePath || path.join(userDataPath, "state", WORKFLOW_ORCHESTRATION_DB_FILENAME);
  const resolvedPath = requestedPath === ":memory:" ? requestedPath : ensurePrivateSqliteLocation(requestedPath);
  const db = withPrivateFileCreationMask(() => openSqliteDatabase(resolvedPath));
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS workflow_definitions (
        definition_id TEXT PRIMARY KEY,
        version TEXT NOT NULL,
        graph_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workflow_definition_versions (
        definition_id TEXT NOT NULL,
        version TEXT NOT NULL,
        graph_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (definition_id, version)
      );
      CREATE TABLE IF NOT EXISTS workflow_runs (
        run_id TEXT PRIMARY KEY,
        definition_id TEXT NOT NULL,
        definition_version TEXT NOT NULL,
        status TEXT NOT NULL,
        state_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_definition
        ON workflow_runs(definition_id, created_at_ms);
      CREATE TABLE IF NOT EXISTS workflow_dispatches (
        request_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        step_execution_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        participant_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        task_id TEXT,
        created_at_ms INTEGER NOT NULL,
        UNIQUE(run_id, step_execution_id)
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_dispatches_run
        ON workflow_dispatches(run_id, created_at_ms);
    `);
  } catch (error) {
    try { db.close(); } catch { /* Preserve the initialization failure. */ }
    throw error;
  }
  let closed = false;
  const ensureOpen = () => {
    if (closed) throw new Error("Workflow orchestration store is closed.");
  };
  return Object.freeze<WorkflowOrchestrationStore>({
    putDefinition(graph, nowMs) {
      ensureOpen();
      const graphJson = JSON.stringify(graph);
      const existing = db.prepare("SELECT * FROM workflow_definitions WHERE definition_id=?")
        .get(graph.definitionId) as DefinitionRow | undefined;
      const createdAtMs = existing ? Number(existing.created_at_ms) : nowMs;
      const existingVersion = db.prepare("SELECT created_at_ms FROM workflow_definition_versions WHERE definition_id=? AND version=?")
        .get(graph.definitionId, graph.version) as { created_at_ms: number } | undefined;
      const versionCreatedAtMs = existingVersion ? Number(existingVersion.created_at_ms) : nowMs;
      db.prepare(`INSERT INTO workflow_definition_versions
        (definition_id, version, graph_json, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(definition_id, version) DO UPDATE SET
          graph_json=excluded.graph_json, updated_at_ms=excluded.updated_at_ms`).run(
        graph.definitionId, graph.version, graphJson, versionCreatedAtMs, nowMs);
      db.prepare(`INSERT INTO workflow_definitions (definition_id, version, graph_json, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(definition_id) DO UPDATE SET
          version=excluded.version, graph_json=excluded.graph_json, updated_at_ms=excluded.updated_at_ms`).run(
        graph.definitionId, graph.version, graphJson, createdAtMs, nowMs);
      return Object.freeze({
        definitionId: graph.definitionId,
        version: graph.version,
        graph,
        createdAtMs,
        updatedAtMs: nowMs
      });
    },
    getDefinition(definitionId, version) {
      ensureOpen();
      const row = version === undefined
        ? db.prepare("SELECT * FROM workflow_definitions WHERE definition_id=?")
          .get(definitionId) as DefinitionRow | undefined
        : db.prepare("SELECT * FROM workflow_definition_versions WHERE definition_id=? AND version=?")
          .get(definitionId, version) as DefinitionRow | undefined;
      return row ? definitionRecord(row) : null;
    },
    listDefinitions() {
      ensureOpen();
      const rows = db.prepare("SELECT * FROM workflow_definitions ORDER BY definition_id ASC").all() as DefinitionRow[];
      return Object.freeze(rows.map(definitionRecord));
    },
    putRun(state) {
      ensureOpen();
      const existing = db.prepare("SELECT created_at_ms FROM workflow_runs WHERE run_id=?")
        .get(state.runId) as { created_at_ms: number } | undefined;
      const createdAtMs = existing ? Number(existing.created_at_ms) : state.createdAtMs;
      db.prepare(`INSERT INTO workflow_runs
        (run_id, definition_id, definition_version, status, state_json, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET
          definition_id=excluded.definition_id, definition_version=excluded.definition_version,
          status=excluded.status, state_json=excluded.state_json, updated_at_ms=excluded.updated_at_ms`).run(
        state.runId, state.definitionId, state.definitionVersion, state.status, JSON.stringify(state), createdAtMs, state.updatedAtMs);
      return Object.freeze({
        runId: state.runId,
        definitionId: state.definitionId,
        definitionVersion: state.definitionVersion,
        status: state.status,
        state,
        createdAtMs,
        updatedAtMs: state.updatedAtMs
      });
    },
    getRun(runId) {
      ensureOpen();
      const row = db.prepare("SELECT * FROM workflow_runs WHERE run_id=?").get(runId) as RunRow | undefined;
      return row ? parseRunRow(row) : null;
    },
    listRuns(definitionId) {
      ensureOpen();
      const rows = definitionId
        ? db.prepare("SELECT * FROM workflow_runs WHERE definition_id=? ORDER BY created_at_ms DESC, run_id ASC LIMIT 100").all(definitionId) as RunRow[]
        : db.prepare("SELECT * FROM workflow_runs ORDER BY created_at_ms DESC, run_id ASC LIMIT 100").all() as RunRow[];
      return Object.freeze(rows.map(parseRunRow));
    },
    recordDispatch(record) {
      ensureOpen();
      db.prepare(`INSERT INTO workflow_dispatches
        (request_id, run_id, step_execution_id, step_id, participant_id, kind, task_id, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(request_id) DO UPDATE SET task_id=COALESCE(excluded.task_id, workflow_dispatches.task_id)`).run(
        record.requestId, record.runId, record.stepExecutionId, record.stepId,
        record.participantId, record.kind, record.taskId, record.createdAtMs);
    },
    dispatchForStep(runId, stepExecutionId) {
      ensureOpen();
      const row = db.prepare("SELECT * FROM workflow_dispatches WHERE run_id=? AND step_execution_id=?")
        .get(runId, stepExecutionId) as DispatchRow | undefined;
      return row ? parseDispatchRow(row) : null;
    },
    listDispatches(runId) {
      ensureOpen();
      const rows = db.prepare("SELECT * FROM workflow_dispatches WHERE run_id=? ORDER BY created_at_ms ASC, request_id ASC")
        .all(runId) as DispatchRow[];
      return Object.freeze(rows.map(parseDispatchRow));
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    }
  });
}
