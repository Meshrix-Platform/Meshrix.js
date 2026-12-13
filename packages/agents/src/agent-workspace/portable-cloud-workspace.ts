import {
  applyReplacementHunks, applyUnifiedPatchText, encodeDocument, canMaintainRules, patchFailure,
  archivedWorkspaceFailure, DEFAULT_WORKSPACE_FILE_MAX_BYTES, expectedRevision, inheritedDocumentPrefix,
  documentPath, documentSections, DOCUMENT_SECTION_MAX_BYTES, DOCUMENT_SECTION_MAX_FILES,
  isDocumentText, proposalDecisionPayload, proposalPayload, proposalResolution, revisionConflict,
  visitWorkspaceAncestor, WorkspaceParentError, workspaceCreationDenied,
  workspaceArchiveDenied, workspaceFailure, workspaceMutationDenied, type WorkspaceDocument
} from "./workspace-documents.ts";

type Fields = Record<string, unknown>;
type Failure = ReturnType<typeof workspaceFailure>;

export type WorkspaceActor = {
  actorId?: string;
  role?: "worker" | "verifier" | "maintainer" | "owner" | "operator";
  actorRole?: WorkspaceActor["role"];
  canMaintainRules?: boolean;
};

function authority(input: Fields, actor?: WorkspaceActor): Fields {
  if (actor === undefined) return input;
  return { actorRole: actor?.role ?? actor?.actorRole, canMaintainRules: actor?.canMaintainRules };
}

export interface CloudWorkspaceOptions {
  maxFileBytes?: number;
  sectionMaxBytes?: number;
  sectionMaxFiles?: number;
}

type ArchiveOptions = { forceRulesArchive?: boolean; force_rules_archive?: boolean };

export interface CloudWorkspace {
  workspaceId: string;
  title: string;
  parentWorkspaceId: string | null;
  status: "active" | "archived";
  metadata: Fields;
  updatedAt: string;
}

export interface CloudWorkspaceFile {
  workspaceId: string;
  path: string;
  content: string;
  sha256: string;
  sizeBytes: number;
  updatedAt: string;
}

export interface CloudProposal {
  submissionId: string;
  workspaceId: string;
  type: "decisionProposal" | "canonicalChange";
  status: "proposed" | "pending_review" | "needs_review" | "accepted" | "rejected";
  payload: Fields;
  agentId: string;
  reviewerId?: string;
  updatedAt: string;
}

export interface CloudDecision {
  decisionId: string;
  workspaceId: string;
  status: "accepted";
  payload: Fields;
  createdBy: string;
  createdAt: string;
}

export interface CloudWorkspaceChange {
  workspaceId: string;
  updatedAt: string;
  archive?: boolean;
  file?: { value: CloudWorkspaceFile; expectedSha256: string | null };
  proposal?: { value: CloudProposal; expectedStatus: CloudProposal["status"] | null };
  decision?: CloudDecision;
}

/**
 * Bind a port to the caller's authorized workspace namespace. Inaccessible workspaces
 * must read as missing, including ancestors. commit must atomically check active
 * status for every file, proposal or decision, file hash and proposal status (null means absent) and
 * persist all rows or none. A database adapter can use one conditional batch.
 */
export interface CloudWorkspaceStore {
  createWorkspace(workspace: CloudWorkspace): Promise<boolean>;
  getWorkspace(workspaceId: string): Promise<CloudWorkspace | null>;
  getFile(workspaceId: string, path: string): Promise<CloudWorkspaceFile | null>;
  listFiles(workspaceId: string, options: { prefix: string; limit: number; contentBytes: number }):
    Promise<Array<Omit<CloudWorkspaceFile, "content"> & { content?: string }>>;
  getProposal(workspaceId: string, id: string): Promise<CloudProposal | null>;
  listDecisions(workspaceId: string): Promise<CloudDecision[]>;
  commit(change: CloudWorkspaceChange): Promise<Failure | null>;
}

export function createInMemoryCloudWorkspaceStore(): CloudWorkspaceStore {
  const workspaces = new Map<string, {
    workspace: CloudWorkspace;
    files: Map<string, CloudWorkspaceFile>;
    proposals: Map<string, CloudProposal>;
    decisions: Map<string, CloudDecision>;
  }>();
  return {
    async createWorkspace(workspace) {
      if (workspaces.has(workspace.workspaceId)) return false;
      workspaces.set(workspace.workspaceId, {
        workspace: structuredClone(workspace), files: new Map(), proposals: new Map(), decisions: new Map()
      });
      return true;
    },
    async getWorkspace(id) {
      return structuredClone(workspaces.get(id)?.workspace ?? null);
    },
    async getFile(id, path) {
      return structuredClone(workspaces.get(id)?.files.get(path) ?? null);
    },
    async listFiles(id, { prefix, limit, contentBytes }) {
      const entries = [...(workspaces.get(id)?.files.values() ?? [])]
        .filter((file) => file.path.startsWith(prefix)).sort((a, b) => a.path.localeCompare(b.path));
      const files = [];
      for (const { content, ...file } of entries) {
        if (files.length >= limit) break;
        if (!contentBytes) files.push(file);
        else if (file.sizeBytes <= contentBytes) {
          files.push({ ...file, content });
          contentBytes -= file.sizeBytes;
          if (!contentBytes) break;
        }
      }
      return files;
    },
    async getProposal(id, proposalId) {
      return structuredClone(workspaces.get(id)?.proposals.get(proposalId) ?? null);
    },
    async listDecisions(id) {
      return structuredClone([...(workspaces.get(id)?.decisions.values() ?? [])]);
    },
    async commit(change) {
      const { workspaceId, archive, updatedAt, file, proposal, decision } = structuredClone(change);
      const state = workspaces.get(workspaceId);
      if (!state) return unavailable();
      if (state.workspace.status === "archived") {
        return file || proposal || decision ? archivedWorkspaceFailure() : null;
      }
      if (file) {
        if ((state.files.get(file.value.path)?.sha256 ?? null) !== file.expectedSha256) {
          return workspaceFailure(409, "stale_revision", "Document changed before commit.");
        }
      }
      if (proposal && (state.proposals.get(proposal.value.submissionId)?.status ?? null) !== proposal.expectedStatus) {
        return workspaceFailure(409, "proposal_resolved", "Proposal changed before commit.");
      }
      if (archive) state.workspace.status = "archived";
      if (file) state.files.set(file.value.path, file.value);
      if (proposal) state.proposals.set(proposal.value.submissionId, proposal.value);
      if (decision) state.decisions.set(decision.decisionId, decision);
      state.workspace.updatedAt = updatedAt;
      return null;
    }
  };
}

function unavailable() {
  return workspaceFailure(404, "workspace_unavailable", "Workspace is unavailable.");
}

function asFields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

function metadata({ content, ...file }: CloudWorkspaceFile) {
  return { ...file, relativePath: file.path, contentSha256: file.sha256 };
}

async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Pass a trusted second argument (even an empty actor) for every host request.
 * Single-argument calls are reserved for trusted, in-process callers. */
export function createPortableCloudWorkspace(store: CloudWorkspaceStore, options: CloudWorkspaceOptions = {}) {
  const {
    maxFileBytes = DEFAULT_WORKSPACE_FILE_MAX_BYTES,
    sectionMaxBytes = DOCUMENT_SECTION_MAX_BYTES,
    sectionMaxFiles = DOCUMENT_SECTION_MAX_FILES
  } = options;
  for (const limit of [maxFileBytes, sectionMaxBytes, sectionMaxFiles]) {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("Workspace limits must be positive integers.");
  }

  async function createWorkspace(input: Fields, actor?: WorkspaceActor) {
    const denied = workspaceCreationDenied(authority(input, actor));
    if (denied) return denied;
    const workspaceId = String(input.workspaceId || crypto.randomUUID()).trim();
    const parentWorkspaceId = String(input.parentWorkspaceId || "").trim() || null;
    if (parentWorkspaceId) {
      try {
        const ancestors = await readChain(parentWorkspaceId, workspaceId);
        if (!ancestors.length) return unavailable();
      } catch (error) {
        if (!(error instanceof WorkspaceParentError)) throw error;
        return workspaceFailure(error.status, error.code, error.message);
      }
    }
    const workspace: CloudWorkspace = {
      workspaceId, title: String(input.title || workspaceId), parentWorkspaceId,
      metadata: asFields(input.metadata), status: input.status === "archived" ? "archived" : "active",
      updatedAt: new Date().toISOString()
    };
    if (workspace.status === "archived") {
      const denied = workspaceArchiveDenied(workspace.metadata.layer, authority(input, actor), input);
      if (denied) return denied;
    }
    if (!await store.createWorkspace(workspace)) return workspaceFailure(409, "workspace_exists", "Workspace already exists.");
    return { ok: true as const, workspace };
  }

  async function getWorkspace(input: Fields | string) {
    const workspaceId = typeof input === "string" ? input : String(input.workspaceId);
    const workspace = await store.getWorkspace(workspaceId);
    if (!workspace) return null;
    return { workspace: await visibleWorkspace(workspace), decisions: await store.listDecisions(workspaceId) };
  }

  async function visibleWorkspace(workspace: CloudWorkspace) {
    if (!workspace.parentWorkspaceId || await store.getWorkspace(workspace.parentWorkspaceId)) return workspace;
    return { ...workspace, parentWorkspaceId: null };
  }

  /** Host calls use (request, actor) or (id, options, actor). The legacy
   * (id, options) form is for trusted in-process options only. */
  async function archiveWorkspace(
    target: string | ({ workspaceId: string } & ArchiveOptions & Fields),
    options?: ArchiveOptions & WorkspaceActor,
    actor?: WorkspaceActor
  ) {
    const workspaceId = typeof target === "string" ? target : target.workspaceId;
    const workspace = await store.getWorkspace(workspaceId);
    if (!workspace) return unavailable();
    if (workspace.status === "archived") return { ok: true as const, workspace: await visibleWorkspace(workspace) };
    const request = typeof target === "string" ? options ?? {} : target;
    const trusted = typeof target === "string" ? actor === undefined ? options : actor : options;
    const denied = workspaceArchiveDenied(workspace.metadata.layer, authority(request, trusted), request);
    if (denied) return denied;
    const updatedAt = new Date().toISOString();
    const failure = await store.commit({ workspaceId, updatedAt, archive: true });
    return failure ?? { ok: true as const, workspace: await visibleWorkspace({ ...workspace, status: "archived", updatedAt }) };
  }

  async function listFiles(input: Fields) {
    const workspaceId = String(input.workspaceId);
    if (!await store.getWorkspace(workspaceId)) return unavailable();
    const files = await store.listFiles(workspaceId, {
      prefix: String(input.path || input.folderPath || ""), contentBytes: 0,
      limit: Math.max(1, Math.min(5000, Number(input.limit) || 500))
    });
    return { ok: true as const, workspaceId, files, count: files.length, paths: files.map((file) => file.path) };
  }

  async function readFile(input: Fields) {
    const workspaceId = String(input.workspaceId);
    if (!await store.getWorkspace(workspaceId)) return unavailable();
    let path;
    try {
      path = documentPath(input.path ?? input.relativePath);
    } catch (error) {
      return workspaceFailure(400, "invalid_path", (error as Error).message);
    }
    const file = await store.getFile(workspaceId, path);
    if (!file) return workspaceFailure(404, "file_not_found", "Document not found.");
    return { ok: true as const, workspaceId, file: metadata(file), content: file.content };
  }

  async function prepareFile(workspace: CloudWorkspace, actor: Fields, input: Fields, patch: boolean, reviewed = false) {
    const denied = workspaceMutationDenied(workspace, actor, reviewed);
    if (denied) return denied;
    const { workspaceId } = workspace;
    let path;
    try {
      path = documentPath(input.path ?? input.targetPath ?? input.relativePath);
    } catch (error) {
      return workspaceFailure(400, "invalid_path", (error as Error).message);
    }
    const previous = await store.getFile(workspaceId, path);
    const expectedSha256 = previous?.sha256 ?? null;
    const stale = revisionConflict(expectedRevision(input), expectedSha256);
    if (stale) return stale;
    if (previous && input.overwrite === false) return workspaceFailure(409, "file_exists", "Document already exists.");
    let content = input.content;
    if (patch) {
      if (!previous) return workspaceFailure(404, "file_not_found", "Document not found.");
      try {
        content = input.hunks !== undefined
          ? applyReplacementHunks(previous.content, Array.isArray(input.hunks) ? input.hunks : [])
          : applyUnifiedPatchText(previous.content, input.patch);
      } catch (error) {
        return patchFailure(error);
      }
      if (content === previous.content) return workspaceFailure(409, "patch_conflict", "Patch made no changes.");
    }
    if (typeof content !== "string") return workspaceFailure(400, "invalid_content", "Text content is required.");
    let bytes;
    try {
      bytes = encodeDocument(path, content, maxFileBytes);
    } catch (error) {
      return workspaceFailure(400, "invalid_content", (error as Error).message);
    }
    const value: CloudWorkspaceFile = {
      workspaceId, path, content, sizeBytes: bytes.length, sha256: await sha256(bytes), updatedAt: new Date().toISOString()
    };
    return { ok: true as const, file: { value, expectedSha256 } };
  }

  async function mutate(input: Fields, patch: boolean, actor?: WorkspaceActor) {
    const workspace = await store.getWorkspace(String(input.workspaceId));
    if (!workspace) return unavailable();
    const prepared = await prepareFile(workspace, authority(input, actor), input, patch);
    if (!prepared.ok) return prepared;
    const { file } = prepared;
    const { workspaceId, updatedAt } = file.value;
    const failure = await store.commit({ workspaceId, updatedAt, file });
    return failure ?? {
      ok: true as const, workspaceId, file: metadata(file.value), overwritten: file.expectedSha256 !== null,
      ...(patch ? { patched: true, beforeSha256: file.expectedSha256, afterSha256: file.value.sha256 } : {})
    };
  }

  async function createProposal(input: Fields, actor?: WorkspaceActor) {
    const workspaceId = String(input.workspaceId);
    const workspace = await store.getWorkspace(workspaceId);
    if (!workspace) return unavailable();
    if (workspace.status === "archived") return archivedWorkspaceFailure();
    let payload;
    try {
      payload = proposalPayload(input, asFields(input.proposal ?? input.payload));
    } catch (error) {
      return workspaceFailure(400, "invalid_proposal", (error as Error).message);
    }
    if (typeof payload.content === "string") {
      try {
        encodeDocument(String(payload.targetPath ?? ""), payload.content, maxFileBytes);
      } catch (error) {
        return workspaceFailure(400, "invalid_content", (error as Error).message);
      }
    }
    if (payload.targetPath && payload.expectedSha256 === undefined) {
      const current = await store.getFile(workspaceId, String(payload.targetPath));
      payload.expectedSha256 = current?.sha256 ?? null;
    }
    const canonical = input.type === "canonicalChange" || workspace.metadata.layer === "project_rules" || Boolean(payload.targetPath);
    const updatedAt = new Date().toISOString();
    const proposal: CloudProposal = {
      submissionId: crypto.randomUUID(), workspaceId, payload, updatedAt,
      agentId: actor === undefined ? String(input.agentId || input.actorUserId || "") : actor?.actorId ?? "",
      type: canonical ? "canonicalChange" : "decisionProposal", status: canonical ? "pending_review" : "proposed"
    };
    const failure = await store.commit({ workspaceId, updatedAt, proposal: { value: proposal, expectedStatus: null } });
    return failure ?? { ok: true as const, created: true, proposal, submission: proposal };
  }

  async function applyProposal(input: Fields, actor?: WorkspaceActor) {
    const workspaceId = String(input.workspaceId);
    const workspace = await store.getWorkspace(workspaceId);
    if (!workspace) return unavailable();
    if (workspace.status === "archived") return archivedWorkspaceFailure();
    const reviewer = authority(input, actor);
    if (!canMaintainRules(reviewer)) return workspaceFailure(403, "maintainer_required", "Proposal review requires maintainer authority.");
    const proposalId = String(input.proposalId || input.submissionId || "");
    const current = await store.getProposal(workspaceId, proposalId);
    if (!current || current.workspaceId !== workspaceId) return workspaceFailure(404, "proposal_not_found", "Proposal not found.");
    if (current.status === "accepted" || current.status === "rejected") {
      return workspaceFailure(409, "proposal_resolved", "Proposal is already resolved.");
    }
    const { payload } = current;
    const status = proposalResolution(input);
    const applied = status === "accepted";
    let file: CloudWorkspaceChange["file"];
    if (applied && payload.targetPath) {
      const prepared = await prepareFile(workspace, reviewer, payload, typeof payload.content !== "string", true);
      if (!prepared.ok) return prepared;
      file = prepared.file;
    }
    const updatedAt = new Date().toISOString();
    const reviewerId = actor === undefined ? String(input.reviewerId || input.actorUserId || "") : actor?.actorId ?? "";
    const proposal: CloudProposal = { ...current, status, updatedAt, reviewerId };
    const decision: CloudDecision | undefined = applied ? {
      decisionId: crypto.randomUUID(), workspaceId, status: "accepted",
      payload: proposalDecisionPayload(proposalId, payload, asFields(input.decision), file?.value.sha256),
      createdBy: reviewerId, createdAt: updatedAt
    } : undefined;
    const failure = await store.commit({
      workspaceId, updatedAt, file, proposal: { value: proposal, expectedStatus: current.status }, decision
    });
    return failure ?? { ok: true as const, applied, status, proposal, submission: proposal, decision, file: file && metadata(file.value) };
  }

  async function readChain(id: string, childId?: string) {
    const chain: CloudWorkspace[] = [];
    const seen = new Set<string>(childId === undefined ? [] : [childId]);
    while (id) {
      const workspace = await store.getWorkspace(id);
      // Reads stop at the visibility boundary; creation must validate the entire ancestry.
      if (workspace || childId !== undefined) visitWorkspaceAncestor(seen, id);
      if (!workspace) {
        if (childId !== undefined && chain.length) throw new WorkspaceParentError("Incomplete workspace ancestry.");
        if (chain.length) chain[chain.length - 1] = { ...chain[chain.length - 1], parentWorkspaceId: null };
        break;
      }
      chain.push(workspace);
      id = workspace.parentWorkspaceId || "";
    }
    return chain.reverse();
  }

  function resolveWorkspaceChain(id: string) {
    return readChain(id);
  }

  async function documents(chain: CloudWorkspace[], inherited: boolean) {
    let contentBytes = sectionMaxBytes;
    const result: WorkspaceDocument[] = [];
    for (const workspace of chain) {
      const { workspaceId, title: workspaceTitle } = workspace;
      const prefix = inherited ? inheritedDocumentPrefix(workspace.metadata.layer) : "";
      if (prefix === null) continue;
      const limit = sectionMaxFiles - result.length;
      if (!limit || !contentBytes) break;
      const files = await store.listFiles(workspaceId, { prefix, contentBytes, limit });
      for (const { path, content, sha256, updatedAt, sizeBytes } of files) {
        if (result.length >= sectionMaxFiles || !contentBytes) break;
        if (!path.startsWith(prefix) || content === undefined || !isDocumentText(content) || sizeBytes > contentBytes) continue;
        result.push({ workspaceId, workspaceTitle, path, content, sha256, updatedAt });
        contentBytes -= sizeBytes;
      }
    }
    return result;
  }

  async function getWorkspaceContext(workspaceId: string, _options: Fields = {}) {
    const inheritanceChain = await resolveWorkspaceChain(workspaceId);
    if (!inheritanceChain.length) return null;
    return { workspaceId, inheritanceChain, inheritedRules: await documents(inheritanceChain.slice(0, -1), true) };
  }

  async function exportWorkspaceContextBundle(workspaceId: string, options: Fields = {}) {
    const context = await getWorkspaceContext(workspaceId, options);
    if (!context) return null;
    const workingContextDocuments = await documents(context.inheritanceChain.slice(-1), false);
    const { inheritedRules } = context;
    const handoffMarkdown = ["# Workspace Context Bundle", "", ...documentSections(inheritedRules, workingContextDocuments)].join("\n");
    return { workspaceId, inheritedRules, bundle: { context, inheritedRules, workingContextDocuments, handoffMarkdown } };
  }

  const writeFile = (input: Fields, actor?: WorkspaceActor) => mutate(input, false, actor);
  const patchFile = (input: Fields, actor?: WorkspaceActor) => mutate(input, true, actor);
  return {
    createWorkspace, getWorkspace, archiveWorkspace, resolveWorkspaceChain, getWorkspaceContext, exportWorkspaceContextBundle,
    listFiles, readFile, writeFile, patchFile, uploadFile: writeFile,
    listWorkspaceFiles: listFiles, downloadWorkspaceFile: readFile, writeWorkspaceFile: writeFile,
    patchWorkspaceFile: patchFile, uploadWorkspaceFile: writeFile,
    createProposal, submit: createProposal, applyProposal, proposal: { create: createProposal, apply: applyProposal }
  };
}
