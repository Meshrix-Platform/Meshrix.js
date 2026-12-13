import path from "node:path";
import {
  AGENT_WORKSPACE_PROTOCOL_VERSION,
  archivedWorkspaceFailure,
  encodeDocument,
  WORKSPACE_FILE_MAX_BYTES,
  workspaceCreationDenied,
  workspaceArchiveDenied,
  asArray,
  asObject,
  gateSubmission,
  hydrateArtifact,
  hydrateDecision,
  hydrateIssue,
  hydrateLock,
  hydratePrivateState,
  hydrateRun,
  hydrateSubmission,
  hydrateWorkspace,
  projectWorkspace,
  proposalPayload,
  workspaceFailure,
  stableJson,
  normalizeEvidenceRefs,
  normalizeText,
  nowIso,
  optionalLimit,
  stableHash,
  stableId,
  stringifyJson,
  submissionSummary,
  uniqueStrings,
} from "./agent-workspace-support.ts";

type DataRecord = Record<string, unknown>;
type WorkspaceRow = NonNullable<Parameters<typeof hydrateWorkspace>[0]>;
type RunRow = NonNullable<Parameters<typeof hydrateRun>[0]>;
type SubmissionRow = NonNullable<Parameters<typeof hydrateSubmission>[0]>;
type PrivateStateRow = NonNullable<Parameters<typeof hydratePrivateState>[0]>;
type ArtifactRow = NonNullable<Parameters<typeof hydrateArtifact>[0]>;
type IssueRow = NonNullable<Parameters<typeof hydrateIssue>[0]>;
type DecisionRow = NonNullable<Parameters<typeof hydrateDecision>[0]>;
type LockRow = NonNullable<Parameters<typeof hydrateLock>[0]>;
type Workspace = NonNullable<ReturnType<typeof hydrateWorkspace>>;
type Run = NonNullable<ReturnType<typeof hydrateRun>>;
type Submission = NonNullable<ReturnType<typeof hydrateSubmission>>;
type PrivateState = NonNullable<ReturnType<typeof hydratePrivateState>>;
type Artifact = NonNullable<ReturnType<typeof hydrateArtifact>>;
type Issue = NonNullable<ReturnType<typeof hydrateIssue>>;
type Decision = NonNullable<ReturnType<typeof hydrateDecision>>;
type WorkspaceLock = NonNullable<ReturnType<typeof hydrateLock>>;
interface WorkspaceIdentity {
  workspaceId: string;
}

interface SqlStatement<Row = DataRecord> {
  get(...parameters: unknown[]): Row | undefined;
  all(...parameters: unknown[]): Row[];
  run(...parameters: unknown[]): unknown;
}

interface RecordsDatabase {
  readonly open: boolean;
  prepare<Row = DataRecord>(sql: string): SqlStatement<Row>;
  transaction<Args extends unknown[], Result>(fn: (...args: Args) => Result): { immediate: (...args: Args) => Result };
  close(): void;
}

interface WorkspaceAccess {
  sharingMode?: string;
  [key: string]: unknown;
}

interface RecordsDependencies {
  db: RecordsDatabase;
  rootPath: string;
  validateWorkspaceParent(childId: string, parentId: string, input: DataRecord): ReturnType<typeof workspaceFailure> | null;
  documentRevision(workspace: Workspace, target: string): string | null;
  insertWorkspaceStmt: SqlStatement;
  selectWorkspaceStmt: SqlStatement<WorkspaceRow>;
  listWorkspacesStmt: SqlStatement<WorkspaceRow>;
  listWorkspacesByStatusStmt: SqlStatement<WorkspaceRow>;
  insertRunStmt: SqlStatement;
  selectRunStmt: SqlStatement<RunRow>;
  updateWorkspaceTimeStmt: SqlStatement;
  selectSubmissionStmt: SqlStatement<SubmissionRow>;
  updateSubmissionStatusStmt: SqlStatement;
  selectIssueStmt: SqlStatement<IssueRow>;
  updateIssueStatusStmt: SqlStatement;
  selectLockStmt: SqlStatement<LockRow>;
  selectTargetLockStmt: SqlStatement<LockRow>;
  insertLockStmt: SqlStatement;
  deleteLockStmt: SqlStatement;
  deleteExpiredLocksStmt: SqlStatement;
  selectDuplicateStmt: SqlStatement<SubmissionRow>;
  insertSubmissionStmt: SqlStatement;
  insertPrivateStmt: SqlStatement;
  insertArtifactStmt: SqlStatement;
  insertIssueStmt: SqlStatement;
  insertDecisionStmt: SqlStatement;
  workspaceSummary(workspaceId: string): DataRecord;
  workspaceSummaries(workspaceIds: readonly string[]): Map<string, DataRecord>;
  workspaceAccess(input: DataRecord): WorkspaceAccess;
  canAccessWorkspace(workspace: Workspace, input: DataRecord): boolean;
  canAccessWorkspaceId(workspaceId: string, input: DataRecord): boolean;
  ensureRootSessionForWorkspace(workspace: WorkspaceIdentity): unknown;
  ensurePrivateWorkspaceDirectory(directoryPath: string): unknown;
}

function requireRecord(value: unknown, boundary: string): DataRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${boundary} must be an object.`);
  }
  return value as DataRecord;
}

function requireRow<Row extends object>(
  value: unknown,
  boundary: string,
  identityColumn: string,
): Row | undefined {
  if (value === undefined) return undefined;
  const row = requireRecord(value, boundary);
  if (typeof row[identityColumn] !== "string" || !row[identityColumn]) {
    throw new TypeError(`${boundary} has an invalid ${identityColumn}.`);
  }
  return row as Row;
}

export function createAgentWorkspaceRecordsApi({
  db,
  rootPath,
  validateWorkspaceParent,
  documentRevision,
  insertWorkspaceStmt,
  selectWorkspaceStmt,
  listWorkspacesStmt,
  listWorkspacesByStatusStmt,
  insertRunStmt,
  selectRunStmt,
  updateWorkspaceTimeStmt,
  selectSubmissionStmt,
  updateSubmissionStatusStmt,
  selectIssueStmt,
  updateIssueStatusStmt,
  selectLockStmt,
  selectTargetLockStmt,
  insertLockStmt,
  deleteLockStmt,
  deleteExpiredLocksStmt,
  selectDuplicateStmt,
  insertSubmissionStmt,
  insertPrivateStmt,
  insertArtifactStmt,
  insertIssueStmt,
  insertDecisionStmt,
  workspaceSummary,
  workspaceSummaries,
  workspaceAccess,
  canAccessWorkspace,
  canAccessWorkspaceId,
  ensureRootSessionForWorkspace,
  ensurePrivateWorkspaceDirectory,
}: RecordsDependencies) {
  let closed = false;
  const selectStatus = db.prepare<{ status: string }>("SELECT status FROM aw_workspaces WHERE workspace_id = ?");
  const selectDecisionOwner = db.prepare<{ workspace_id: string }>("SELECT workspace_id FROM aw_decisions WHERE decision_id = ?");
  function recordDenied(workspaceId: unknown, existing?: { workspace_id: string }) {
    const id = String(workspaceId || "");
    if (selectStatus.get(id)?.status === "archived") return archivedWorkspaceFailure();
    if (existing && existing.workspace_id !== id) {
      return workspaceFailure(409, "workspace_record_conflict", "Record belongs to another workspace.");
    }
    return null;
  }
  function listWorkspaces(input: DataRecord = {}) {
    const limit = Math.max(1, Math.min(Number(input.limit || 50), 500));
    const status = String(input.status || "").trim();
    const includeSummary = input.includeSummary !== false;
    const rows = status
      ? listWorkspacesByStatusStmt.all(status, limit)
      : listWorkspacesStmt.all(limit);
    const access = workspaceAccess(input);
    const workspaces = rows
      .map((row) => hydrateWorkspace(row))
      .filter(
        (workspace): workspace is Workspace =>
          workspace !== null && canAccessWorkspace(workspace, input),
      );
    const summaries = includeSummary
      ? workspaceSummaries(workspaces.map((workspace) => workspace.workspaceId))
      : new Map<string, DataRecord>();
    return {
      protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
      sharingMode: access.sharingMode,
      workspaces: workspaces.map((workspace) => ({
        ...projectWorkspace(workspace, (id) => canAccessWorkspaceId(id, input)),
        summary: includeSummary
          ? summaries.get(workspace.workspaceId)
          : undefined,
      })),
      count: workspaces.length,
    };
  }

  function createWorkspace(input: DataRecord = {}) {
    const denied = workspaceCreationDenied(input);
    if (denied) return { ...denied, workspace: null };
    if (String(input.status) === "archived") {
      const denied = workspaceArchiveDenied(asObject(input.metadata).layer, input, input);
      if (denied) return { ...denied, workspace: null };
    }
    const timestamp = nowIso();
    const workspaceId =
      String(input.workspaceId || "").trim() ||
      stableId(
        "workspace",
        input.title || "",
        input.objective || "",
        timestamp,
      );
    const workspaceFolderId = stableId("workspace-folder", workspaceId);
    const parentId = String(input.parentWorkspaceId || "").trim();
    if (parentId) {
      const failure = validateWorkspaceParent(workspaceId, parentId, { ...input, metadata: undefined });
      if (failure) return { ...failure, workspace: null };
    }
    const fsPath = path.join(rootPath, "folders", workspaceFolderId);
    if (typeof ensurePrivateWorkspaceDirectory !== "function") {
      throw new TypeError(
        "Agent workspace private directory authority is required.",
      );
    }
    ensurePrivateWorkspaceDirectory(fsPath);
    const ownerUserId = String(
      input.ownerUserId ||
        input.owner_user_id ||
        input.userId ||
        input.actorUserId ||
        input.subjectId ||
        input.username ||
        "",
    ).trim();
    const defaultAdminUserId = String(
      input.defaultAdminUserId || input.adminUserId || ownerUserId || "",
    ).trim();
    const inputMetadata = asObject(input.metadata) as DataRecord;
    const workspace = {
      workspaceId,
      title:
        normalizeText(input.title || "Gateway Agent Workspace") ||
        "Gateway Agent Workspace",
      objective: normalizeText(input.objective || input.query || ""),
      status: String(input.status || "active"),
      ownerUserId,
      metadata: {
        ...inputMetadata,
        defaultAdminUserId,
        adminUserIds: uniqueStrings([
          ...asArray(inputMetadata.adminUserIds),
          ...asArray(inputMetadata.administrators),
          defaultAdminUserId,
        ]),
      },
      createdAt: input.createdAt || timestamp,
      updatedAt: timestamp,
      fsPath,
    };
    const inserted = insertWorkspaceStmt.run(
      workspace.workspaceId,
      workspace.title,
      workspace.objective,
      workspace.status,
      workspace.ownerUserId,
      stringifyJson(workspace.metadata),
      workspace.createdAt,
      workspace.updatedAt,
      workspace.fsPath,
      parentId || null,
    );
    if (asObject(inserted).changes === 0) {
      return { ...workspaceFailure(409, "workspace_exists", "Workspace already exists."), workspace: null };
    }
    // Re-read from DB to capture new columns (profile, ownedSourceIds, etc.)
    const persisted =
      hydrateWorkspace(selectWorkspaceStmt.get(workspace.workspaceId)) ||
      workspace;
    ensureRootSessionForWorkspace(persisted);
    return {
      protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
      workspace: projectWorkspace(persisted),
    };
  }

  function createRun(input: DataRecord = {}) {
    const timestamp = nowIso();
    const runId =
      String(input.runId || "").trim() ||
      stableId("run", input.workspaceId || "", input.runType || "", timestamp);
    const denied = recordDenied(input.workspaceId, selectRunStmt.get(runId));
    if (denied) return { ...denied, run: null };
    const run = {
      runId,
      workspaceId: String(input.workspaceId || ""),
      runType: String(input.runType || "multi_agent"),
      status: String(input.status || "queued"),
      input: asObject(input.input),
      steps: asArray(input.steps),
      coverage: asObject(input.coverage),
      artifactIds: asArray(input.artifactIds),
      error: String(input.error || ""),
      degraded: input.degraded === true,
      createdAt: input.createdAt || timestamp,
      updatedAt: timestamp,
      startedAt: input.startedAt || "",
      completedAt: input.completedAt || "",
    };
    insertRunStmt.run(
      run.runId,
      run.workspaceId,
      run.runType,
      run.status,
      stringifyJson(run.input),
      stringifyJson(run.steps, []),
      stringifyJson(run.coverage),
      stringifyJson(run.artifactIds, []),
      run.error,
      run.degraded ? 1 : 0,
      run.createdAt,
      run.updatedAt,
      run.startedAt,
      run.completedAt,
    );
    updateWorkspaceTimeStmt.run(timestamp, run.workspaceId);
    return {
      protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
      run,
    };
  }

  function updateRun(runId?: unknown, patch: DataRecord = {}) {
    const current = hydrateRun(selectRunStmt.get(String(runId || "")));
    if (!current) {
      return null;
    }
    const denied = recordDenied(current.workspaceId);
    if (denied) return { ...denied, run: null };
    const timestamp = nowIso();
    const next = {
      ...current,
      ...patch,
      runId: current.runId,
      workspaceId: current.workspaceId,
      input: patch.input === undefined ? current.input : patch.input,
      steps: patch.steps === undefined ? current.steps : patch.steps,
      coverage:
        patch.coverage === undefined ? current.coverage : patch.coverage,
      artifactIds:
        patch.artifactIds === undefined
          ? current.artifactIds
          : patch.artifactIds,
      degraded:
        patch.degraded === undefined
          ? current.degraded
          : patch.degraded === true,
      updatedAt: timestamp,
    };
    insertRunStmt.run(
      next.runId,
      next.workspaceId,
      next.runType,
      next.status,
      stringifyJson(next.input),
      stringifyJson(next.steps, []),
      stringifyJson(next.coverage),
      stringifyJson(next.artifactIds, []),
      next.error || "",
      next.degraded ? 1 : 0,
      next.createdAt,
      next.updatedAt,
      next.startedAt || "",
      next.completedAt || "",
    );
    updateWorkspaceTimeStmt.run(timestamp, next.workspaceId);
    return {
      protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
      run: next,
    };
  }

  function getRun(runId?: unknown): Run | null {
    return hydrateRun(selectRunStmt.get(String(runId || "")));
  }

  function savePrivateState(input: DataRecord = {}): PrivateState | null | ReturnType<typeof workspaceFailure> {
    const denied = recordDenied(input.workspaceId);
    if (denied) return denied;
    const timestamp = nowIso();
    const id = stableId(
      "private",
      input.workspaceId || "",
      input.runId || "",
      input.agentId || "",
    );
    insertPrivateStmt.run(
      id,
      String(input.workspaceId || ""),
      String(input.runId || ""),
      String(input.agentId || ""),
      normalizeText(input.summary || "").slice(0, 4000),
      stringifyJson(asObject(input.state)),
      timestamp,
    );
    updateWorkspaceTimeStmt.run(timestamp, String(input.workspaceId || ""));
    return hydratePrivateState(
      requireRow<PrivateStateRow>(
        db.prepare("SELECT * FROM aw_private_state WHERE id = ?").get(id),
        "Private-state row",
        "id",
      ),
    );
  }

  function submit(input: DataRecord = {}) {
    const workspace = hydrateWorkspace(selectWorkspaceStmt.get(String(input.workspaceId || "")));
    if (!workspace || !canAccessWorkspace(workspace, input)) {
      return { ...workspaceFailure(403, "workspace_unavailable", "Workspace is unavailable."), submission: null };
    }
    if (workspace.status === "archived") return { ...archivedWorkspaceFailure(), submission: null };
    let payload = asObject(input.proposal ?? input.payload);
    let type = String(input.type || payload.type || "").trim();
    const proposal = type === "decisionProposal" || type === "canonicalChange" ||
      input.targetPath !== undefined || (!type && (input.title || input.proposal || payload.title || input.path || payload.path || payload.targetPath));
    if (proposal) {
      try {
        payload = proposalPayload(input, payload);
      } catch (error) {
        return { ...workspaceFailure(400, "invalid_proposal", (error as Error).message), submission: null };
      }
      if (typeof payload.content === "string") {
        try {
          encodeDocument(String(payload.targetPath ?? ""), payload.content, WORKSPACE_FILE_MAX_BYTES);
        } catch (error) {
          return { ...workspaceFailure(400, "invalid_content", (error as Error).message), submission: null };
        }
      }
      if (payload.targetPath && payload.expectedSha256 === undefined) {
        try {
          payload.expectedSha256 = documentRevision(workspace, String(payload.targetPath));
        } catch {
          return { ...workspaceFailure(400, "invalid_proposal", "Cannot read the target revision."), submission: null };
        }
      }
      if (payload.targetPath || asObject(workspace.metadata).layer === "project_rules") type = "canonicalChange";
      else type ||= "decisionProposal";
    }
    const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs, payload);
    const duplicateKey = stableHash(
      type,
      type === "canonicalChange" ? stableJson(payload) : submissionSummary(type, payload).toLowerCase(),
      evidenceRefs.join("|"),
    );
    const existingDuplicate = selectDuplicateStmt.get(
      String(input.workspaceId || ""),
      type,
      duplicateKey,
    );
    const gate = gateSubmission({
      existingDuplicate,
      submission: {
        type,
        payload,
        evidenceRefs,
        confidence: input.confidence ?? payload.confidence,
      },
      writePolicy: asObject(input.writePolicy),
    });
    const timestamp = nowIso();
    const submissionId =
      String(input.submissionId || "").trim() ||
      stableId(
        "submission",
        input.workspaceId || "",
        input.runId || "",
        input.agentId || "",
        type,
        duplicateKey,
        timestamp,
      );
    insertSubmissionStmt.run(
      submissionId,
      String(input.workspaceId || ""),
      String(input.runId || ""),
      String(input.agentId || ""),
      type,
      gate.status,
      gate.confidence,
      duplicateKey,
      stringifyJson(payload),
      stringifyJson(gate.evidenceRefs, []),
      stringifyJson(gate),
      timestamp,
      timestamp,
    );
    updateWorkspaceTimeStmt.run(timestamp, String(input.workspaceId || ""));
    return {
      protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
      submission: hydrateSubmission(
        requireRow<SubmissionRow>(
          db
            .prepare("SELECT * FROM aw_submissions WHERE submission_id = ?")
            .get(submissionId),
          "Submission row",
          "submission_id",
        ),
      ),
    };
  }

  function resolveSubmission(input: DataRecord = {}, reviewedProposal?: Submission) {
    const submissionId = String(input.submissionId || "").trim();
    const current: Submission | null = hydrateSubmission(
      selectSubmissionStmt.get(submissionId),
    );
    if (!current) {
      return null;
    }
    if (
      input.workspaceId &&
      current.workspaceId !== String(input.workspaceId)
    ) {
      return null;
    }
    if (!canAccessWorkspaceId(current.workspaceId, input)) {
      return null;
    }
    const denied = recordDenied(current.workspaceId);
    if (denied) return { ...denied, submission: null };
    if (reviewedProposal) {
      if (current.submissionId !== reviewedProposal.submissionId || current.status !== reviewedProposal.status ||
          current.updatedAt !== reviewedProposal.updatedAt || current.type !== reviewedProposal.type) return null;
    } else if (current.type === "canonicalChange" || current.type === "decisionProposal") {
      return null;
    }
    const allowed = new Set([
      "accepted",
      "rejected",
      "needs_review",
      "proposed",
    ]);
    const rawStatus = String(input.status || input.action || "").trim();
    const rawResolution = String(input.resolution || "").trim();
    const normalizedDecision = (rawStatus || rawResolution).toLowerCase();
    const status = allowed.has(rawStatus)
      ? rawStatus
      : ["accept", "accepted", "approve", "approved"].includes(
            normalizedDecision,
          )
        ? "accepted"
        : ["reject", "rejected", "deny", "denied"].includes(normalizedDecision)
          ? "rejected"
          : "needs_review";
    const timestamp = nowIso();
    const gate: DataRecord = {
      ...current.gate,
      status,
      reviewedRequired: status === "needs_review",
      resolvedBy: String(
        input.reviewerId || input.agentId || input.clientId || "",
      ),
      resolvedAt: timestamp,
      resolutionNote: normalizeText(input.note || input.reason || "").slice(
        0,
        1000,
      ),
      previousStatus: current.status,
    };
    updateSubmissionStatusStmt.run(
      status,
      stringifyJson(gate),
      timestamp,
      submissionId,
    );
    updateWorkspaceTimeStmt.run(timestamp, current.workspaceId);
    return {
      protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
      submission: hydrateSubmission(selectSubmissionStmt.get(submissionId)),
    };
  }

  function createArtifact(input: DataRecord = {}) {
    const timestamp = nowIso();
    const runId = String(input.runId || "");
    const artifactId =
      String(input.artifactId || "").trim() ||
      stableId(
        "artifact",
        input.workspaceId || "",
        runId,
        input.level || "",
        input.title || "",
        timestamp,
      );
    const current = db
      .prepare<ArtifactRow>("SELECT * FROM aw_artifacts WHERE artifact_id = ?")
      .get(artifactId);
    const denied = recordDenied(input.workspaceId, current);
    if (denied) return { ...denied, artifact: null };
    const revision = current
      ? Number(current.revision || 1) + 1
      : Number(input.revision || 1);
    insertArtifactStmt.run(
      artifactId,
      String(input.workspaceId || ""),
      runId,
      String(input.level || "Artifact"),
      normalizeText(input.title || "Untitled Artifact") || "Untitled Artifact",
      String(input.content || ""),
      stringifyJson(asArray(input.citations), []),
      stringifyJson(asObject(input.coverageReport || input.coverage), {}),
      revision,
      String(input.status || "draft"),
      String(input.createdBy || input.agentId || ""),
      input.createdAt || timestamp,
      timestamp,
    );
    const run: Run | null = getRun(runId);
    if (run && run.workspaceId === String(input.workspaceId || "")) {
      updateRun(runId, {
        artifactIds: uniqueStrings([...asArray(run.artifactIds), artifactId]),
      });
    }
    const artifact: Artifact | null = hydrateArtifact(
      requireRow<ArtifactRow>(
        db
          .prepare("SELECT * FROM aw_artifacts WHERE artifact_id = ?")
          .get(artifactId),
        "Artifact row",
        "artifact_id",
      ),
    );
    return {
      protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
      artifact,
    };
  }

  function updateArtifactsStatus(runId?: unknown, status?: unknown) {
    const run = getRun(runId);
    if (run && recordDenied(run.workspaceId)) return archivedWorkspaceFailure();
    const frozen = db.prepare(`SELECT 1 FROM aw_artifacts a JOIN aw_workspaces w ON w.workspace_id = a.workspace_id
      WHERE a.run_id = ? AND w.status = 'archived' LIMIT 1`).get(String(runId || ""));
    if (frozen) return archivedWorkspaceFailure();
    const timestamp = nowIso();
    db.prepare(
      "UPDATE aw_artifacts SET status = ?, updated_at = ? WHERE run_id = ?",
    ).run(String(status || "draft"), timestamp, String(runId || ""));
    return listRunArtifacts(runId);
  }

  function createIssue(input: DataRecord = {}) {
    const timestamp = nowIso();
    const issueId =
      String(input.issueId || "").trim() ||
      stableId(
        "issue",
        input.workspaceId || "",
        input.runId || "",
        input.title || "",
        timestamp,
      );
    const denied = recordDenied(input.workspaceId, selectIssueStmt.get(issueId));
    if (denied) return { ...denied, issue: null };
    insertIssueStmt.run(
      issueId,
      String(input.workspaceId || ""),
      String(input.runId || ""),
      String(input.type || "issue"),
      String(input.status || "open"),
      String(input.severity || "medium"),
      normalizeText(input.title || "Workspace issue") || "Workspace issue",
      stringifyJson(asObject(input.payload)),
      stringifyJson(
        normalizeEvidenceRefs(input.evidenceRefs, asObject(input.payload)),
        [],
      ),
      String(input.createdBy || input.agentId || ""),
      input.createdAt || timestamp,
      timestamp,
    );
    updateWorkspaceTimeStmt.run(timestamp, String(input.workspaceId || ""));
    return {
      protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
      issue: hydrateIssue(
        requireRow<IssueRow>(
          db.prepare("SELECT * FROM aw_issues WHERE issue_id = ?").get(issueId),
          "Issue row",
          "issue_id",
        ),
      ),
    };
  }

  function updateIssue(input: DataRecord = {}) {
    const issueId = String(input.issueId || "").trim();
    const current: Issue | null = hydrateIssue(selectIssueStmt.get(issueId));
    if (!current) {
      return null;
    }
    if (
      input.workspaceId &&
      current.workspaceId !== String(input.workspaceId)
    ) {
      return null;
    }
    if (!canAccessWorkspaceId(current.workspaceId, input)) {
      return null;
    }
    const denied = recordDenied(current.workspaceId);
    if (denied) return { ...denied, issue: null };
    const rawStatus =
      String(input.status || input.action || "resolved").trim() || "resolved";
    const status =
      rawStatus === "resolve"
        ? "resolved"
        : rawStatus === "reject"
          ? "rejected"
          : rawStatus === "reopen"
            ? "open"
            : rawStatus;
    const timestamp = nowIso();
    const payload: DataRecord = {
      ...current.payload,
      resolution: {
        action: status,
        note: normalizeText(input.note || input.reason || "").slice(0, 1000),
        resolvedBy: String(
          input.reviewerId || input.agentId || input.clientId || "",
        ),
        resolvedAt: timestamp,
      },
    };
    updateIssueStatusStmt.run(
      status,
      stringifyJson(payload),
      timestamp,
      issueId,
    );
    updateWorkspaceTimeStmt.run(timestamp, current.workspaceId);
    return {
      protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
      issue: hydrateIssue(selectIssueStmt.get(issueId)),
    };
  }

  function createDecision(input: DataRecord = {}) {
    const timestamp = nowIso();
    const decisionId =
      String(input.decisionId || "").trim() ||
      stableId(
        "decision",
        input.workspaceId || "",
        input.runId || "",
        input.title || "",
        timestamp,
      );
    const denied = recordDenied(input.workspaceId, selectDecisionOwner.get(decisionId));
    if (denied) return { ...denied, decision: null };
    insertDecisionStmt.run(
      decisionId,
      String(input.workspaceId || ""),
      String(input.runId || ""),
      String(input.status || "proposed"),
      normalizeText(input.title || "Decision proposal") || "Decision proposal",
      stringifyJson(asObject(input.payload)),
      String(input.createdBy || input.agentId || ""),
      input.createdAt || timestamp,
      timestamp,
    );
    updateWorkspaceTimeStmt.run(timestamp, String(input.workspaceId || ""));
    const decision: Decision | null = hydrateDecision(
      requireRow<DecisionRow>(
        db
          .prepare("SELECT * FROM aw_decisions WHERE decision_id = ?")
          .get(decisionId),
        "Decision row",
        "decision_id",
      ),
    );
    return {
      protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
      decision,
    };
  }

  function listRunArtifacts(runId?: unknown): Array<Artifact | null> {
    return db
      .prepare<ArtifactRow>(
        "SELECT * FROM aw_artifacts WHERE run_id = ? ORDER BY updated_at DESC",
      )
      .all(String(runId || ""))
      .map(hydrateArtifact);
  }

  function cleanupExpiredLocks(): void {
    deleteExpiredLocksStmt.run(nowIso());
  }

  function acquireLock(input: DataRecord = {}) {
    cleanupExpiredLocks();
    const workspaceId = String(input.workspaceId || "");
    const targetType = String(input.targetType || input.type || "").trim();
    const targetId = String(input.targetId || input.id || "").trim();
    const ownerAgentId = String(
      input.ownerAgentId || input.agentId || "",
    ).trim();
    if (workspaceId && !canAccessWorkspaceId(workspaceId, input)) {
      return {
        protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
        ok: false,
        error: "workspace_forbidden",
      };
    }
    if (!workspaceId || !targetType || !targetId || !ownerAgentId) {
      return {
        protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
        ok: false,
        error: "missing_lock_fields",
      };
    }
    const denied = recordDenied(workspaceId);
    if (denied) return denied;
    const existing: WorkspaceLock | null = hydrateLock(
      selectTargetLockStmt.get(workspaceId, targetType, targetId),
    );
    if (
      existing &&
      existing.ownerAgentId !== ownerAgentId &&
      existing.expiresAt > nowIso()
    ) {
      return {
        protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
        ok: false,
        error: "lock_held",
        lock: existing,
      };
    }
    const timestamp = nowIso();
    // M-6: cap lock TTL at 30 minutes to prevent agent lock starvation
    const ttlMs = Math.max(
      1000,
      Math.min(Number(input.ttlMs || 5 * 60 * 1000), 30 * 60 * 1000),
    );
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    const lockId =
      String(input.lockId || "").trim() ||
      existing?.lockId ||
      stableId("lock", workspaceId, targetType, targetId, ownerAgentId);
    insertLockStmt.run(
      lockId,
      workspaceId,
      targetType,
      targetId,
      ownerAgentId,
      expiresAt,
      timestamp,
    );
    updateWorkspaceTimeStmt.run(timestamp, workspaceId);
    return {
      protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
      ok: true,
      lock: hydrateLock(selectLockStmt.get(lockId)),
    };
  }

  function releaseLock(input: DataRecord = {}) {
    cleanupExpiredLocks();
    const workspaceId = String(input.workspaceId || "");
    const lockId = String(input.lockId || "").trim();
    const targetType = String(input.targetType || input.type || "").trim();
    const targetId = String(input.targetId || input.id || "").trim();
    const ownerAgentId = String(
      input.ownerAgentId || input.agentId || "",
    ).trim();
    const current: WorkspaceLock | null = lockId
      ? hydrateLock(selectLockStmt.get(lockId))
      : hydrateLock(
          selectTargetLockStmt.get(workspaceId, targetType, targetId),
        );
    if (!current) {
      return {
        protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
        ok: true,
        released: false,
      };
    }
    if (!canAccessWorkspaceId(current.workspaceId, input)) {
      return {
        protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
        ok: false,
        released: false,
        error: "workspace_forbidden",
      };
    }
    const denied = recordDenied(current.workspaceId);
    if (denied) return denied;
    // M-7: remove force bypass from public API — ownerAgentId is always enforced here.
    // Privileged force-release is only available via adminReleaseLock().
    if (ownerAgentId && current.ownerAgentId !== ownerAgentId) {
      return {
        protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
        ok: false,
        released: false,
        error: "lock_owner_mismatch",
        lock: current,
      };
    }
    deleteLockStmt.run(current.lockId);
    updateWorkspaceTimeStmt.run(nowIso(), current.workspaceId);
    return {
      protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
      ok: true,
      released: true,
      lock: current,
    };
  }

  function listLocks(input: DataRecord = {}) {
    if (!input.includeExpired) {
      cleanupExpiredLocks();
    }
    const workspaceId = String(input.workspaceId || "");
    if (!canAccessWorkspaceId(workspaceId, input)) {
      return [];
    }
    const limit = Math.max(1, Math.min(Number(input.limit || 100), 500));
    const rows = input.includeExpired
      ? db
          .prepare<LockRow>(
            "SELECT * FROM aw_locks WHERE workspace_id = ? ORDER BY expires_at ASC LIMIT ?",
          )
          .all(workspaceId, limit)
      : db
          .prepare<LockRow>(
            "SELECT * FROM aw_locks WHERE workspace_id = ? AND expires_at > ? ORDER BY expires_at ASC LIMIT ?",
          )
          .all(workspaceId, nowIso(), limit);
    return rows.map(hydrateLock);
  }

  function getWorkspace(input: DataRecord | string = {}) {
    const options: DataRecord =
      typeof input === "string" ? { workspaceId: input } : input;
    const workspaceId = options.workspaceId;
    const workspace = hydrateWorkspace(
      selectWorkspaceStmt.get(String(workspaceId || "")),
    );
    if (!workspace) {
      return null;
    }
    if (!canAccessWorkspace(workspace, options)) {
      return null;
    }
    const queryRows = <Row extends object>(
      baseSql: string,
      params: unknown[],
      identityColumn: string,
      limitValue?: unknown,
    ): Row[] => {
      const limit = optionalLimit(limitValue);
      const rows = limit
        ? db.prepare(`${baseSql} LIMIT ?`).all(...params, limit)
        : db.prepare(baseSql).all(...params);
      return rows.map((row) =>
        requireRow<Row>(row, "Workspace aggregate row", identityColumn)!,
      );
    };
    const includeRuns = options.includeRuns !== false;
    const includeRunDetails = options.includeRunDetails !== false;
    const runSql = includeRunDetails
      ? "SELECT * FROM aw_runs WHERE workspace_id = ? ORDER BY updated_at DESC"
      : `
        SELECT
          run_id, workspace_id, run_type, status, input_json,
          '[]' AS steps_json, '{}' AS coverage_json, artifact_ids_json,
          error, degraded, created_at, updated_at, started_at, completed_at
        FROM aw_runs
        WHERE workspace_id = ?
        ORDER BY updated_at DESC
      `;
    const runs = includeRuns
      ? queryRows<RunRow>(
          runSql,
          [workspace.workspaceId],
          "run_id",
          options.runLimit,
        ).map((row) => hydrateRun(row, { includeDetails: includeRunDetails }))
      : [];
    const submissions =
      options.includeSubmissions === false
        ? []
        : queryRows<SubmissionRow>(
            "SELECT * FROM aw_submissions WHERE workspace_id = ? ORDER BY updated_at DESC",
            [workspace.workspaceId],
            "submission_id",
            options.submissionLimit,
          ).map(hydrateSubmission);
    const artifacts =
      options.includeArtifacts === false
        ? []
        : queryRows<ArtifactRow>(
            "SELECT * FROM aw_artifacts WHERE workspace_id = ? ORDER BY updated_at DESC",
            [workspace.workspaceId],
            "artifact_id",
            options.artifactLimit,
          ).map(hydrateArtifact);
    const issues =
      options.includeIssues === false
        ? []
        : queryRows<IssueRow>(
            "SELECT * FROM aw_issues WHERE workspace_id = ? ORDER BY updated_at DESC",
            [workspace.workspaceId],
            "issue_id",
            options.issueLimit,
          ).map(hydrateIssue);
    const decisions =
      options.includeDecisions === false
        ? []
        : queryRows<DecisionRow>(
            "SELECT * FROM aw_decisions WHERE workspace_id = ? ORDER BY updated_at DESC",
            [workspace.workspaceId],
            "decision_id",
            options.decisionLimit,
          ).map(hydrateDecision);
    const locks =
      options.includeLocks === false
        ? []
        : listLocks({
            workspaceId: workspace.workspaceId,
            includeExpired: Boolean(options.includeExpiredLocks),
            limit: 100,
            actorUserId: options.actorUserId,
            canAccessAll: options.canAccessAll,
          });
    const privateStates = options.includePrivate
      ? queryRows<PrivateStateRow>(
          "SELECT * FROM aw_private_state WHERE workspace_id = ? ORDER BY updated_at DESC",
          [workspace.workspaceId],
          "id",
          options.privateStateLimit,
        ).map(hydratePrivateState)
      : [];
    return {
      protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
      workspace: projectWorkspace(workspace, (id) => canAccessWorkspaceId(id, options)),
      runs,
      submissions,
      artifacts,
      issues,
      decisions,
      locks,
      privateStates,
      summary: workspaceSummary(workspace.workspaceId),
    };
  }

  function close(): void {
    if (closed || db.open === false) return;
    db.close();
    closed = true;
  }

  /**
   * M-7: Force-release a lock regardless of owner, for use by privileged
   * administrative handlers only.  Never expose input.force from request body.
   */
  function adminReleaseLock(input: DataRecord = {}) {
    cleanupExpiredLocks();
    const workspaceId = String(input.workspaceId || "");
    const lockId = String(input.lockId || "").trim();
    const targetType = String(input.targetType || input.type || "").trim();
    const targetId = String(input.targetId || input.id || "").trim();
    const current: WorkspaceLock | null = lockId
      ? hydrateLock(selectLockStmt.get(lockId))
      : hydrateLock(
          selectTargetLockStmt.get(workspaceId, targetType, targetId),
        );
    if (!current) {
      return {
        protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
        ok: true,
        released: false,
      };
    }
    const denied = recordDenied(current.workspaceId);
    if (denied) return denied;
    deleteLockStmt.run(current.lockId);
    updateWorkspaceTimeStmt.run(nowIso(), current.workspaceId);
    return {
      protocolVersion: AGENT_WORKSPACE_PROTOCOL_VERSION,
      ok: true,
      released: true,
      lock: current,
    };
  }

  // Keep the archive/identity checks and their writes in one SQLite writer transaction.
  return {
    listWorkspaces,
    createWorkspace: db.transaction(createWorkspace).immediate,
    createRun: db.transaction(createRun).immediate,
    updateRun: db.transaction(updateRun).immediate,
    getRun,
    savePrivateState: db.transaction(savePrivateState).immediate,
    submit: db.transaction(submit).immediate,
    resolveSubmission: db.transaction(resolveSubmission).immediate,
    createArtifact: db.transaction(createArtifact).immediate,
    updateArtifactsStatus: db.transaction(updateArtifactsStatus).immediate,
    createIssue: db.transaction(createIssue).immediate,
    updateIssue: db.transaction(updateIssue).immediate,
    createDecision: db.transaction(createDecision).immediate,
    listRunArtifacts,
    cleanupExpiredLocks,
    acquireLock: db.transaction(acquireLock).immediate,
    releaseLock: db.transaction(releaseLock).immediate,
    listLocks,
    getWorkspace,
    adminReleaseLock: db.transaction(adminReleaseLock).immediate,
    close,
  };
}
