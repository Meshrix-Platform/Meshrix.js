import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SERVER_API_OPERATIONS } from "#meshrix/operation-registry";
import { createToolCatalog } from "../../packages/capabilities/src/operation-permission-core/catalog.ts";
import { startHttpServer } from "../../apps/server/runtime/http-server.ts";
import { provisionVerifierLocalSecretKey } from "./lib/local-secret-verifier-key.ts";
import { authHeaders, installAuthenticatedFetch } from "./test-auth-helper.ts";

async function fetchJson(url?: any, options: Record<string, any> = {}) : Promise<any> {
  const response: any = await fetch(url, options);
  const text: any = await response.text();
  const payload: any = text.trim() ? JSON.parse(text) : {};
  assert.equal(response.ok, true, JSON.stringify(payload, null, 2));
  return payload;
}

async function rpc(server?: any, auth?: any, method?: any, params: Record<string, any> = {}, id: any = method) : Promise<any> {
  const payload: any = await fetchJson(`${server.url}/api/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(auth, { method: "POST" })
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params
    })
  });
  assert.equal(payload.error, undefined, JSON.stringify(payload.error || {}, null, 2));
  return payload.result;
}

const operationsById: any = new Map<any, any>(SERVER_API_OPERATIONS.map((operation?: any) : any => [operation.id, operation]));
for (const operationId of ["workspace.proposal.create", "workspace.proposal.apply"]) {
  assert.ok(operationsById.has(operationId), `${operationId} must be registered`);
}

const catalog: any = createToolCatalog({ operations: SERVER_API_OPERATIONS });
for (const operationId of ["workspace.proposal.create", "workspace.proposal.apply"]) {
  assert.ok(catalog.tools.some((tool?: any) : any => tool.operationId === operationId), `${operationId} must be exposed as a tool`);
}

const userDataPath: any = await fs.mkdtemp(path.join(os.tmpdir(), "meshrix-workspace-proposal-protocol-"));
let server: Awaited<ReturnType<typeof startHttpServer>> | undefined;
let custody: Awaited<ReturnType<typeof provisionVerifierLocalSecretKey>> | undefined;
try {
  custody = await provisionVerifierLocalSecretKey();
  server = await startHttpServer({ userDataPath, distPath: "", port: 0, runtimeOptions: { profile: "minimal" } });
  const auth: any = await installAuthenticatedFetch(server);
  const createdWorkspace: any = await rpc(server, auth, "agent_workspaces.create", {
    title: "Workspace proposal protocol verification",
    objective: "Verify proposal create/apply through protocol facade"
  });
  const workspaceId: any = createdWorkspace.workspace.workspaceId;

  const createdProposal: any = await rpc(server, auth, "workspace.proposal.create", {
    workspaceId,
    runId: "verify-run",
    title: "Publish verified decision",
    summary: "Proposal must stay review-gated before becoming a decision.",
    evidenceRefs: ["evidence://proposal/1"],
    proposal: {
      proposedAction: "publish_decision",
      decisionPayload: {
        releaseGate: "verified"
      }
    }
  });
  assert.equal(createdProposal.ok, true);
  assert.equal(createdProposal.created, true);
  assert.equal(createdProposal.proposal.type, "decisionProposal");
  assert.equal(createdProposal.proposal.status, "proposed");
  assert.equal(createdProposal.proposal.payload.title, "Publish verified decision");

  const appliedProposal: any = await rpc(server, auth, "workspace.proposal.apply", {
    workspaceId,
    proposalId: createdProposal.proposal.submissionId,
    resolution: "accept",
    note: "verified proposal flow"
  });
  assert.equal(appliedProposal.ok, true);
  assert.equal(appliedProposal.applied, true);
  assert.equal(appliedProposal.proposal.status, "accepted");
  assert.equal(appliedProposal.decision.status, "accepted");
  assert.equal(appliedProposal.decision.payload.sourceProposalId, createdProposal.proposal.submissionId);

  const workspace: any = await rpc(server, auth, "agent_workspaces.get", { workspaceId });
  assert.ok(workspace.decisions.some((item?: any) : any => item.decisionId === appliedProposal.decision.decisionId));

  const parent = await rpc(server, auth, "agent_workspaces.create", {
    title: "Project rules", metadata: { layer: "project_rules" }
  });
  const parentWorkspaceId = parent.workspace.workspaceId;
  const child = await rpc(server, auth, "agent_workspaces.create", {
    title: "Working context", metadata: { layer: "plan_context" }, parentWorkspaceId
  });
  const canonical = await rpc(server, auth, "workspace.proposal.create", {
    workspaceId: parentWorkspaceId, targetPath: "rules/review.md", content: "Review changes.", expectedSha256: null
  });
  assert.equal(canonical.proposal.status, "pending_review");
  assert.equal(canonical.proposal.payload.expectedSha256, null);
  const approved = await rpc(server, auth, "workspace.proposal.apply", {
    workspaceId: parentWorkspaceId, proposalId: canonical.proposal.submissionId, resolution: "accept"
  });
  assert.equal(approved.file.contentSha256, approved.decision.payload.sha256);
  const archived = await rpc(server, auth, "agent_workspaces.archive", { workspaceId: child.workspace.workspaceId });
  assert.equal(archived.workspace.status, "archived");
  const context = await rpc(server, auth, "agent_workspaces.context.get", { workspaceId: child.workspace.workspaceId });
  assert.equal(context.inheritedRules[0].content, "Review changes.");
  const archivedRules = await rpc(server, auth, "agent_workspaces.archive", {
    workspaceId: parentWorkspaceId, forceRulesArchive: true
  });
  assert.equal(archivedRules.workspace.status, "archived");
  console.log("workspace proposal protocol verification passed");
} finally {
  try {
    await server?.close();
  } finally {
    try {
      await custody?.close();
    } finally {
      await fs.rm(userDataPath, { recursive: true, force: true });
    }
  }
}
