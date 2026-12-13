import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { createAgentWorkspace } from "../../../packages/agents/src/agent-workspace/index.ts";
import { stableId } from "../../../packages/agents/src/agent-workspace/agent-workspace-support.ts";
import { SERVER_API_OPERATIONS } from "../../../packages/contracts/src/operations/operation-registry.ts";
import { validateInputSchema } from "../../../packages/capabilities/src/operation-permission-core/runtime-schema.ts";
import { createSystemControllerWorkspaceProtocolHandlers } from "../../../packages/protocols/http/controllers/system-controller-workspace-protocol-handlers.ts";
import { createSystemControllerWorkspaceRuntimeHandlers } from "../../../packages/protocols/http/controllers/system-controller-workspace-runtime-handlers.ts";
import {
  createInMemoryCloudWorkspaceStore,
  createPortableCloudWorkspace,
  type WorkspaceActor
} from "@meshrix/agents/agent-workspace/portable-cloud-workspace";
import { executeAgentWorkspaceManagementOperation } from "../../../packages/server-runtime/src/composition/console-domain/operation-executors/agent-workspace-management-executor.ts";
import { executeAgentWorkspaceFileOperation } from "../../../packages/server-runtime/src/composition/console-domain/operation-executors/agent-workspace-files-executor.ts";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const rules = { workspaceId: "project", path: "standards/review.md" };
const notes = { workspaceId: "plan", path: "context/notes.md" };
const maintainer = { actorRole: "maintainer" } as const;
const worker = { actorRole: "worker", agentId: "first" } as const;
const verifier = { actorRole: "verifier", agentId: "reviewer" } as const;
const archived = { ok: false, status: 409, code: "workspace_archived" };
const rulesDenied = { ok: false, status: 403, code: "canonical_rules_proposal_required" };
const stale = { ok: false, status: 409, code: "stale_revision" };

type Native = ReturnType<typeof createAgentWorkspace>;
type Engine = Native | ReturnType<typeof createPortableCloudWorkspace>;

async function native(test: (api: Native, root: string) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-documents-"));
  let api: Native | undefined;
  try {
    api = createAgentWorkspace({ userDataPath: root, defaultCanAccessAll: true });
    await test(api, root);
  } finally {
    try {
      api?.close();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
}

async function layers(api: Engine) {
  await api.createWorkspace({ workspaceId: "project", title: "Standards", metadata: { layer: "project_rules" } });
  await api.createWorkspace({
    workspaceId: "plan", title: "Task", parentWorkspaceId: "project", metadata: { layer: "plan_context" }
  });
}

async function propose(api: Engine, change: Record<string, unknown>) {
  const created = await api.createProposal({ ...verifier, workspaceId: "project", ...change });
  expect(created).toMatchObject({ ok: true, proposal: { status: "pending_review", type: "canonicalChange" } });
  if (!created.ok || !created.proposal) throw new Error("Expected a reviewable proposal.");
  return { workspaceId: created.proposal.workspaceId, proposalId: created.proposal.submissionId, resolution: "accept" };
}

async function publish(api: Engine, content: string, path = rules.path) {
  const pending = await propose(api, { path, content });
  expect(await api.applyProposal({ ...pending, ...maintainer })).toMatchObject({ ok: true, applied: true });
}

describe.each(["native", "portable"])("%s layered documents", (backend) => {
  async function run(test: (api: Engine) => Promise<void>) {
    const scenario = async (api: Engine) => {
      await layers(api);
      await test(api);
    };
    if (backend === "native") await native(scenario);
    else await scenario(createPortableCloudWorkspace(createInMemoryCloudWorkspaceStore()));
  }

  it("applies exact multi-hunk edits, including newline markers and zero-length ranges", () => run(async (api) => {
    await api.writeFile({ ...notes, content: "first\nupdated\nthird\n" });
    const patch = [
      "--- a/notes/README.md", "+++ b/notes/README.md", "@@ -1,2 +1,3 @@",
      " first", "-updated", "+next", "+extra", "@@ -3 +4 @@",
      "-third", "+last", "\\ No newline at end of file", ""
    ].join("\r\n");
    const expected = "first\nnext\nextra\nlast";
    expect(await api.patchFile({ ...notes, patch })).toMatchObject({ ok: true, afterSha256: sha(expected) });
    expect(await api.readFile(notes)).toMatchObject({ content: expected });
    expect(await api.patchFile({
      ...notes, patch: "@@ -4 +4 @@ end\r-last\r\\ No newline at end of file\r+last\r"
    })).toMatchObject({ afterSha256: sha(expected + "\n") });
    expect(await api.patchFile({ ...notes, patch: "@@ -0,0 +1 @@\n+start\n@@ -4 +4,0 @@\n-last\n" }))
      .toMatchObject({ afterSha256: sha("start\nfirst\nnext\nextra\n") });
  }));

  it("distinguishes invalid diff syntax from conflicting source content without changing the file", () => run(async (api) => {
    const content = "first\nupdated\nthird\n";
    await api.writeFile({ ...notes, content });
    const valid = "@@ -1 +1 @@\n-first\n+next\n";
    for (const patch of [
      "", "--- a/file\n+++ b/file\n", `junk\n${valid}`, `${valid}junk\n`, `${valid}\n`, `${valid}${valid}`,
      `${valid}\\ No newline at end of file\n`,
      "@@ -1 +1 @@\n first\n", `${valid}@@ -2 +2 @@\n updated\n`,
      "@@ -1,3 +1 @@\n-first\n+no\n", "@@ -1 +1,2 @@\n-first\n+no\n", "@@ -0,0 +0,0 @@\n",
      "@@ -1 +2 @@\n-first\n+next\n", "@@ -5 +5 @@\n-first\n+next\n",
      "@@ -1 +1 @@junk\n-first\n+no\n", "@@ -1 +1 @@\n\\ No newline at end of file\n-first\n+next\n"
    ]) {
      expect(await api.patchFile({ ...notes, patch }), patch).toMatchObject({ status: 400, code: "invalid_patch" });
    }
    expect(await api.patchFile({ ...notes, patch: "@@ -1 +1 @@\n-bad\n+updated\n" }))
      .toMatchObject({ status: 409, code: "patch_conflict" });
    expect(await api.readFile(notes)).toMatchObject({ content });
  }));

  it("rejects missing and ambiguous replacements unless replaceAll is explicit", () => run(async (api) => {
    await api.writeFile({ ...notes, content: "aaa aaa" });
    for (const hunks of [[], [{}], [{ oldText: "", newText: "x" }]]) {
      expect(await api.patchFile({ ...notes, hunks })).toMatchObject({ status: 400, code: "invalid_patch" });
    }
    for (const oldText of ["missing", "aaa", "aa"]) {
      expect(await api.patchFile({ ...notes, hunks: [{ oldText, newText: "x" }] }))
        .toMatchObject({ status: 409, code: "patch_conflict" });
    }
    expect(await api.patchFile({ ...notes, hunks: [{ oldText: "aaa", newText: "$&", replaceAll: true }] }))
      .toMatchObject({ afterSha256: sha("$& $&") });
    await api.writeFile({ ...notes, content: "aaa" });
    expect(await api.patchFile({ ...notes, hunks: [{ oldText: "aa", newText: "x" }] }))
      .toMatchObject({ status: 409, code: "patch_conflict" });
  }));

  it("pins an omitted proposal revision to absence or the observed bytes before review", () => run(async (api) => {
    for (const [expected, winner] of [[null, "created"], [sha("created"), "changed"]] as const) {
      const pending = await api.createProposal({ ...rules, content: "late" });
      if (!pending.ok || !pending.proposal) throw new Error("Missing pending proposal.");
      expect(pending.proposal.payload).toMatchObject({ expectedSha256: expected });
      await publish(api, winner);
      const before = await api.getWorkspace("project");
      const approval = { ...maintainer, workspaceId: "project", proposalId: pending.proposal.submissionId };
      expect(await api.applyProposal({ ...approval, expectedSha256: sha(winner) })).toMatchObject(stale);
      expect(await api.getWorkspace("project")).toEqual(before);
      expect(await api.readFile(rules)).toMatchObject({ content: winner });
      expect(await api.applyProposal({ ...approval, resolution: "reject" })).toMatchObject({ status: "rejected" });
    }
  }));

  it("validates proposal digests and content before creating a record", () => run(async (api) => {
    for (const expectedSha256 of ["sha256:bad", "x".repeat(64), " " + sha("a"), 123]) {
      expect(await api.createProposal({ ...rules, content: "test", expectedSha256 }))
        .toMatchObject({ status: 400, code: "invalid_proposal" });
    }
    for (const change of [{ content: "#!script" }, { path: "script.sh", content: "script" }]) {
      expect(await api.createProposal({ ...rules, ...change })).toMatchObject({ status: 400, code: "invalid_content" });
    }
    expect(await api.createProposal({ ...rules, content: "test", expectedSha256: `sha256:${sha("a").toUpperCase()}` }))
      .toMatchObject({ proposal: { payload: { expectedSha256: sha("a") } } });
  }));

  it("rejects verifier creation, self-parenting, missing parents and a ninth ancestor edge", () => run(async (api) => {
    expect(await api.createWorkspace({ ...verifier, workspaceId: "denied" }))
      .toMatchObject({ status: 403, code: "verifier_read_only" });
    expect(await api.createWorkspace({ workspaceId: "same", parentWorkspaceId: "same" }))
      .toMatchObject({ status: 400, code: "invalid_parent" });
    expect(await api.createWorkspace({ workspaceId: "missing", parentWorkspaceId: "denied" }))
      .toMatchObject({ status: 404, code: "workspace_unavailable" });
    let parentWorkspaceId = "plan";
    for (let depth = 2; depth <= 8; depth++) {
      const workspaceId = `layer-${depth}`;
      expect(await api.createWorkspace({ workspaceId, parentWorkspaceId })).toMatchObject({ workspace: { workspaceId } });
      parentWorkspaceId = workspaceId;
    }
    expect(await api.resolveWorkspaceChain(parentWorkspaceId)).toHaveLength(9);
    expect(await api.createWorkspace({ workspaceId: "too-deep", parentWorkspaceId }))
      .toMatchObject({ status: 400, code: "invalid_parent" });
    expect(await api.getWorkspace("too-deep")).toBeNull();
  }));

  it("inherits readable rule documents root-first and renders child notes separately", () => run(async (api) => {
    const content = "Review every change.\n";
    await publish(api, content);
    await publish(api, "not\0text", "binary.dat");
    await api.writeWorkspaceFile({ ...notes, ...worker, content: "Investigate results." });
    const expected = {
      workspaceId: "project", workspaceTitle: "Standards", path: rules.path,
      sha256: sha(content), content, updatedAt: expect.any(String)
    };
    const context = await api.getWorkspaceContext("plan", verifier);
    expect(context?.inheritedRules).toEqual([expected]);
    expect((await api.getWorkspaceContext("project"))?.inheritedRules).toEqual([]);
    const exported = await api.exportWorkspaceContextBundle("plan", verifier);
    expect(exported?.bundle?.inheritedRules).toEqual([expected]);
    expect(exported?.bundle?.handoffMarkdown).toMatch(
      /## Inherited Project Rules \(Read-Only\)[\s\S]*Review every change\.[\s\S]*## Working Context Documents[\s\S]*Investigate results\./
    );
    expect(await api.downloadWorkspaceFile({ ...notes, ...verifier })).toMatchObject({ content: "Investigate results." });
    expect(await api.listWorkspaceFiles({ workspaceId: "plan", ...verifier, includeDirectories: false }))
      .toMatchObject({ paths: [notes.path] });
  }));

  it("denies all direct canonical writes, including maintainer writes and caller-supplied bypass flags", () => run(async (api) => {
    for (const actor of [{}, worker, { ...worker, canMaintainRules: true }, { ...verifier, canMaintainRules: true },
      maintainer, { actorRole: "operator" }, { actorRole: "owner" }, { canMaintainRules: true }]) {
      for (const write of [api.writeWorkspaceFile, api.uploadWorkspaceFile, api.patchWorkspaceFile]) {
        expect(await write({
          ...rules, ...actor, content: "bad", reviewed: true, approved: true, operationId: "workspace.proposal.apply"
        })).toMatchObject(rulesDenied);
      }
    }
    expect(await api.readFile(rules)).toMatchObject({ status: 404 });
  }));

  it("skips plan_context even under rules/ and keeps the unlayered rules/ fallback", () => run(async (api) => {
    await publish(api, "Long-term rules");
    await api.writeFile({ ...notes, content: "Work in progress" });
    await api.writeFile({ ...notes, path: "rules/scope.md", content: "Local rules" });
    await api.createWorkspace({ workspaceId: "task", title: "Subtask", parentWorkspaceId: "plan" });
    await api.uploadFile({ workspaceId: "task", path: "rules/legacy.md", content: "Legacy" });
    await api.uploadFile({ workspaceId: "task", path: "other.md", content: "Other" });
    await api.createWorkspace({ workspaceId: "leaf", title: "Leaf", parentWorkspaceId: "task" });
    const context = await api.getWorkspaceContext("leaf");
    expect(context?.inheritedRules.map((doc) => doc.content)).toEqual(["Long-term rules", "Legacy"]);
    expect(await api.submit({ workspaceId: "project", type: "decisionProposal", payload: { title: "Discuss rules" } }))
      .toMatchObject({ submission: { type: "canonicalChange", status: "pending_review" } });
  }));

  it("accepts only the reviewed bytes and records exactly one decision per applied proposal", () => run(async (api) => {
    const proposal = await propose(api, { targetPath: rules.path, content: "One\n" });
    expect(await api.downloadWorkspaceFile(rules)).toMatchObject({ ok: false, status: 404 });
    for (const actor of [{}, worker, { ...verifier, canMaintainRules: true }]) {
      expect(await api.applyProposal({ ...proposal, ...actor })).toMatchObject({ ok: false, status: 403 });
    }
    const approved = await api.applyProposal({
      ...proposal, ...maintainer, content: "tamper", contentBase64: "YmFk",
      decision: { sourceProposalId: "wrong", targetPath: "wrong", sha256: "wrong" }
    });
    expect(approved).toMatchObject({
      ok: true, applied: true, status: "accepted", proposal: { status: "accepted" },
      decision: { payload: { sourceProposalId: proposal.proposalId, targetPath: rules.path, sha256: sha("One\n") } },
      file: { sha256: sha("One\n") }
    });
    expect(await api.applyProposal({ ...proposal, ...maintainer })).toMatchObject({ ok: false, status: 409 });
    const replacement = await propose(api, {
      proposal: { path: rules.path, hunks: [{ oldText: "One", newText: "Two" }], expectedSha256: sha("One\n") }
    });
    expect(await api.applyProposal({ ...replacement, ...maintainer })).toMatchObject({ file: { sha256: sha("Two\n") } });
    const diff = await propose(api, {
      path: rules.path, patch: "@@ -1,1 +1,1 @@\n-Two\n+Three\n", expectedSha256: sha("Two\n")
    });
    expect(await api.applyProposal({ ...diff, ...maintainer })).toMatchObject({ file: { sha256: sha("Three\n") } });
    expect((await api.getWorkspace("project"))?.decisions).toHaveLength(3);
    expect((await api.getWorkspaceContext("plan"))?.inheritedRules[0].content).toBe("Three\n");
  }));

  it("preserves the file, pending proposal and ledger on stale writes and patches", () => run(async (api) => {
    await publish(api, "current");
    for (const change of [{ content: "new" }, { hunks: [{ before: "current", after: "changed" }] }]) {
      const proposal = await propose(api, { path: rules.path, ...change, expectedSha256: sha("old") });
      expect(await api.applyProposal({ ...proposal, ...maintainer, expectedSha256: sha("current") }))
        .toMatchObject({ ok: false, code: "stale_revision", status: 409 });
      expect(await api.applyProposal({ ...proposal, ...maintainer, resolution: "reject" }))
        .toMatchObject({ applied: false, status: "rejected" });
    }
    expect((await api.getWorkspace("project"))?.decisions).toHaveLength(1);
    expect(await api.downloadWorkspaceFile(rules)).toMatchObject({ content: "current" });
  }));

  it("serializes conflicting agent changes, protects verifiers and freezes only the archived child", () => run(async (api) => {
    await publish(api, "Permanent.");
    const before = await api.getWorkspace("project");
    await api.writeWorkspaceFile({ ...notes, ...worker, content: "start\n" });
    const second = { ...notes, actorRole: "worker", agentId: "second" };
    const results = await Promise.all(["left", "right"].map((after) =>
      api.patchWorkspaceFile({ ...second, hunks: [{ before: "start", after }], expectedSha256: sha("start\n") })
    ));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ code: "stale_revision", status: 409 });
    const current = await api.downloadWorkspaceFile(notes);
    if (!("content" in current) || typeof current.content !== "string") throw new Error("Working document not found.");
    const patch = `--- a/notes.md\n+++ b/notes.md\n@@ -1 +1 @@\n-${current.content}+done\n`;
    expect(await api.patchWorkspaceFile({ ...second, patch, expectedSha256: sha(current.content) }))
      .toMatchObject({ file: { sha256: sha("done\n") } });
    for (const write of [api.writeWorkspaceFile, api.patchWorkspaceFile, api.uploadWorkspaceFile]) {
      expect(await write({ ...notes, ...verifier, content: "bad" }))
        .toMatchObject({ status: 403, code: "verifier_read_only" });
    }
    const change = await propose(api, { ...notes, content: "late" });
    expect(await api.archiveWorkspace("plan", maintainer)).toMatchObject({ workspace: { status: "archived" } });
    expect(await api.createWorkspace({ workspaceId: "plan", title: "Overwrite" })).toMatchObject({ status: 409 });
    for (const write of [api.writeWorkspaceFile, api.patchWorkspaceFile, api.uploadWorkspaceFile]) {
      expect(await write({ ...notes, ...maintainer, content: "bad" })).toMatchObject({ status: 409, code: "workspace_archived" });
    }
    expect(await api.applyProposal({ ...change, ...maintainer }))
      .toMatchObject({ status: 409, code: "workspace_archived" });
    expect(await api.downloadWorkspaceFile(notes)).toMatchObject({ content: "done\n" });
    expect((await api.exportWorkspaceContextBundle("plan"))?.bundle?.handoffMarkdown).toContain("Permanent.");
    expect(await api.getWorkspace("project")).toEqual(before);
  }));

  it("distinguishes absence, unconditional, invalid and exact SHA-256 conditions", () => run(async (api) => {
    for (const expectedSha256 of ["", "sha256:", "bad", "a".repeat(65), 1, false, {}]) {
      expect(await api.writeFile({ ...notes, expectedSha256, content: "bad" })).toMatchObject(stale);
    }
    expect(await api.writeFile({ ...notes, content: "start", expectedSha256: null, baseSha256: "wrong" }))
      .toMatchObject({ ok: true });
    for (const write of [api.writeFile, api.uploadFile, api.patchFile]) {
      expect(await write({ ...notes, expectedSha256: null, baseSha256: sha("start"), content: "bad" }))
        .toMatchObject(stale);
    }
    expect(await api.writeFile({ ...notes, expectedSha256: " " + sha("start"), content: "bad" })).toMatchObject(stale);
    expect(await api.writeFile({ ...notes, expectedSha256: "sha256:" + sha("start").toUpperCase(), content: "second" }))
      .toMatchObject({ ok: true });
    expect(await api.writeFile({ ...notes, content: "third" })).toMatchObject({ ok: true });
    const first = await propose(api, { ...rules, content: "first", expectedSha256: null });
    const second = await propose(api, { proposal: { ...rules, content: "second", expectedSha256: null } });
    expect(await api.applyProposal({ ...second, ...maintainer })).toMatchObject({ applied: true });
    expect(await api.applyProposal({ ...first, ...maintainer })).toMatchObject(stale);
    expect(await api.readFile(rules)).toMatchObject({ content: "second" });
    expect((await api.getWorkspace("project"))?.decisions).toHaveLength(1);
    expect(await api.applyProposal({ ...first, ...maintainer, resolution: "reject" })).toMatchObject({ status: "rejected" });
  }));

  it("requires force and authority, and freezes even decision-only proposal changes", () => run(async (api) => {
    const denied = { status: 403, code: "rules_archive_requires_force" };
    const pending = await propose(api, { title: "Pending" });
    expect(await api.archiveWorkspace("project", maintainer)).toMatchObject(denied);
    expect(await api.archiveWorkspace("project", { ...worker, forceRulesArchive: true })).toMatchObject(denied);
    expect(await api.archiveWorkspace("project", { ...maintainer, force_rules_archive: true })).toMatchObject({ ok: true });
    const frozen = await api.getWorkspace("project");
    expect(await api.archiveWorkspace("project")).toMatchObject({ ok: true });
    expect(await api.createProposal({ ...rules, content: "new" })).toMatchObject(archived);
    expect(await api.submit({ workspaceId: "project", type: "issue" })).toMatchObject(archived);
    for (const resolution of ["accept", "reject", "needs_review"]) {
      expect(await api.applyProposal({ ...pending, ...maintainer, resolution })).toMatchObject(archived);
    }
    expect(await api.getWorkspace("project")).toEqual(frozen);
    expect(await api.writeFile({ ...notes, content: "alive" })).toMatchObject({ ok: true });
  }));
});

it("bounds native reparenting for the entire subtree and rejects corrupted chains on read", () => native(async (api, root) => {
  api.createWorkspace({ workspaceId: "0" });
  for (let i = 1; i <= 8; i++) api.createWorkspace({ workspaceId: String(i), parentWorkspaceId: String(i - 1) });
  api.createWorkspace({ workspaceId: "new-root" });
  const invalid = { ok: false, status: 400, code: "invalid_parent" };
  expect(api.setWorkspaceParent("new-root", "8")).toMatchObject(invalid);
  expect(api.setWorkspaceParent("0", "new-root")).toMatchObject(invalid);
  expect(api.setWorkspaceParent("0", "7")).toMatchObject(invalid);
  expect(api.setWorkspaceParent("1", "new-root")).toMatchObject({ ok: true });
  expect(api.resolveWorkspaceChain("8")).toHaveLength(9);
  const db = new Database(path.join(root, "agent-workspaces", "agent-workspace.sqlite"));
  try {
    db.prepare("UPDATE aw_workspaces SET parent_workspace_id = ? WHERE workspace_id = ?").run("0", "new-root");
    expect(() => api.resolveWorkspaceChain("8")).toThrow(/ancestors/);
    db.prepare("UPDATE aw_workspaces SET parent_workspace_id = ? WHERE workspace_id = ?").run("1", "new-root");
    expect(() => api.resolveWorkspaceChain("1")).toThrow(/cycle/);
  } finally {
    db.close();
  }
}));

it("rejects portable cycles and deep stored chains but truncates at unavailable ancestors", async () => {
  const store = createInMemoryCloudWorkspaceStore();
  const api = createPortableCloudWorkspace(store);
  const seed = (workspaceId: string, parentWorkspaceId: string | null) => store.createWorkspace({
    workspaceId, parentWorkspaceId, title: workspaceId, metadata: {}, status: "active", updatedAt: ""
  });
  await seed("a", "b");
  expect(await api.resolveWorkspaceChain("a")).toMatchObject([{ workspaceId: "a", parentWorkspaceId: null }]);
  expect(await api.createWorkspace({ workspaceId: "child", parentWorkspaceId: "a" }))
    .toMatchObject({ status: 400, code: "invalid_parent" });
  await seed("b", "a");
  await expect(api.resolveWorkspaceChain("b")).rejects.toMatchObject({ code: "invalid_parent" });
  expect(await api.createWorkspace({ workspaceId: "c", parentWorkspaceId: "a" }))
    .toMatchObject({ status: 400, code: "invalid_parent" });
  for (let i = 0; i <= 9; i++) await seed(String(i), String(i - 1));
  const visible = await api.resolveWorkspaceChain("8");
  expect(visible).toHaveLength(9);
  expect(visible[0]).toMatchObject({ workspaceId: "0", parentWorkspaceId: null });
  await expect(api.resolveWorkspaceChain("9")).rejects.toMatchObject({ code: "invalid_parent" });
});

it("rolls the review back if SQLite cannot record a decision", () => native(async (api, root) => {
  await layers(api);
  await publish(api, "before");
  const proposal = await propose(api, { path: rules.path, content: "after" });
  const db = new Database(path.join(root, "agent-workspaces", "agent-workspace.sqlite"));
  try {
    db.exec("CREATE TRIGGER refuse BEFORE INSERT ON aw_decisions BEGIN SELECT RAISE(ABORT, 'refused'); END;");
    await expect(api.applyProposal({ ...proposal, ...maintainer })).rejects.toThrow("refused");
    expect(api.getWorkspace("project")?.submissions.find((s) => s?.submissionId === proposal.proposalId)?.status).toBe("pending_review");
    expect(api.getWorkspace("project")?.decisions).toHaveLength(1);
    expect(await api.downloadWorkspaceFile(rules)).toMatchObject({ content: "before" });
    expect(api.resolveSubmission({ submissionId: proposal.proposalId, status: "accepted" })).toBeNull();
  } finally {
    db.close();
  }
}));

it("checks ancestor access and never follows a rule symlink or includes unrelated files", () => native(async (api, root) => {
  api.createWorkspace({ workspaceId: "source", title: "Source", ownerUserId: "parent" });
  api.createWorkspace({ workspaceId: "target", title: "Target", parentWorkspaceId: "source", ownerUserId: "child" });
  for (const file of ["rules/guide.md", "private.txt"]) {
    await api.uploadWorkspaceFile({ workspaceId: "source", path: file, content: "parent text" });
  }
  const folders = path.join(root, "agent-workspaces", "folders");
  const source = path.join(folders, stableId("workspace-folder", "source"));
  await fs.symlink(path.join(source, "private.txt"), path.join(source, "rules", "link.md"));
  const access = { canAccessAll: false, actorUserId: "child" };
  expect(api.getWorkspaceContext("target", access)?.inheritedRules).toEqual([]);
  expect(api.exportWorkspaceContextBundle("target", access)?.bundle?.inheritedRules).toEqual([]);
  expect(api.getWorkspaceContext("target")?.inheritedRules.map((file) => file.path)).toEqual(["rules/guide.md"]);
}));

it("stops scoped traversal at a hidden parent, including shared sources, profiles, exports and chain.get", () => native(async (api) => {
  const access = { canAccessAll: false, allowedWorkspaceIds: ["leaf", "root"] };
  api.createWorkspace({ workspaceId: "root", title: "Top", metadata: { layer: "project_rules" } });
  api.createWorkspace({ workspaceId: "middle", title: "Private", parentWorkspaceId: "root" });
  api.createWorkspace({ workspaceId: "leaf", title: "Leaf", parentWorkspaceId: "middle" });
  api.setOwnedSourceIds("root", ["top-source"]);
  api.hotSwapProfile("middle", { contextProfileId: "hidden-profile", modelAlias: "hidden-model" });
  api.setOwnedSourceIds("middle", ["hidden-source"]);
  api.shareWorkspace("middle", "leaf");
  api.setOwnedSourceIds("leaf", ["local"]);
  expect(api.createWorkspace({ workspaceId: "other", parentWorkspaceId: "middle", ...access }))
    .toMatchObject({ status: 403 });
  expect(api.setWorkspaceParent("leaf", "middle", access)).toMatchObject({ ok: false });
  expect(api.setWorkspaceParent("root", "leaf", access)).toMatchObject({ ok: false });
  expect(api.getWorkspaceContext("leaf", access)).toMatchObject({
    inheritedRules: [], gatewaySourceIds: ["local"], contextProfileId: "", modelAlias: "",
    inheritanceChain: [{ workspaceId: "leaf" }], chainGenerations: [{ workspaceId: "leaf" }]
  });
  const response = await executeAgentWorkspaceManagementOperation({
    operationId: "agent_workspaces.chain.get", input: { workspaceId: "leaf" },
    context: { agentWorkspace: api, authSession: { user: { roleId: "worker", ...access } } }
  });
  expect(response).toMatchObject({ status: 200, payload: {
    chain: [{ workspaceId: "leaf", parentWorkspaceId: null, accessibleWorkspaceIds: [] }],
    resolvedSourceIds: ["local"], resolvedProfile: { modelAlias: "" }
  } });
  const bundle = api.exportWorkspaceContextBundle("leaf", access)?.bundle;
  expect(JSON.stringify([bundle, response.payload, api.getWorkspace({ workspaceId: "leaf", ...access })]))
    .not.toMatch(/fsPath|middle|"Private"|hidden-source|hidden-profile|top-source/);
  expect(api.resolveWorkspaceSourceIds("leaf")).toContain("top-source");
  const full = api.exportWorkspaceContextBundle("leaf")!;
  expect(api.restoreWorkspaceContextBundle("leaf", { bundle: full.bundle }, access))
    .toMatchObject({ ok: true, restoredContext: { gatewaySourceIds: ["local"] } });
}));

it("blocks non-document mutations and ID replacement against archived native state", () => native(async (api) => {
  await layers(api);
  const input = { workspaceId: "plan", title: "Before", runId: "run", issueId: "issue", decisionId: "decision",
    artifactId: "artifact", sessionId: "session", agentId: "agent" };
  const pending = api.createProposal(input).proposal!;
  expect(pending.type).toBe("decisionProposal");
  const resolution = { ...input, submissionId: pending.submissionId, status: "accepted" };
  expect(api.resolveSubmission({ ...resolution, ...maintainer, reviewedProposal: pending })).toBeNull();
  api.createRun(input);
  api.createDecision(input);
  api.createIssue(input);
  api.createSession(input);
  api.createArtifact(input);
  api.savePrivateState(input);
  await api.archiveWorkspace("plan", maintainer);
  const before = api.getWorkspace({ ...input, includePrivate: true });
  const late = { ...input, title: "Changed", status: "resolved" };
  for (const result of [
    api.resolveSubmission(resolution), api.createDecision(late), api.createIssue(late), api.updateIssue(late),
    api.updateRun("run", { workspaceId: "project" }), api.createRun(late), api.createArtifact(late),
    api.updateArtifactsStatus("run", "changed"), api.savePrivateState(late), api.createSession(late),
    api.appendSessionEvent(late), api.forkSession(late), api.archiveSession(late), api.setWorkspaceParent("plan", null),
    api.hotSwapProfile("plan", {}), api.setOwnedSourceIds("plan", []), api.restoreWorkspaceContextBundle("plan", {}),
    api.deleteWorkspace("plan"), await api.applyProposal({ ...resolution, ...maintainer }),
    await api.createWorkspaceFolder(late), await api.moveWorkspaceFile(late), await api.deleteWorkspaceFile(late),
    await api.restoreWorkspaceFiles(late)
  ]) expect(result).toMatchObject(archived);
  const replacement = { ...late, workspaceId: "project" };
  for (const create of [api.createDecision, api.createRun, api.createIssue, api.createArtifact, api.createSession]) {
    expect(create(replacement)).toMatchObject({ ok: false });
  }
  expect(api.getWorkspace({ ...input, includePrivate: true })).toEqual(before);
}));

it("denies canonical folder, delete, move, restore and sync, and hides abandoned staging files", () => native(async (api, root) => {
  const input = { ...rules, ...maintainer, approved: true };
  await layers(api);
  for (const mutate of [api.createWorkspaceFolder, api.deleteWorkspaceFile, api.moveWorkspaceFile, api.restoreWorkspaceFiles]) {
    expect(await mutate(input)).toMatchObject(rulesDenied);
  }
  expect(api.restoreWorkspaceContextBundle("project", {}, maintainer)).toMatchObject(rulesDenied);
  const storage = path.join(root, "agent-workspaces", "folders", stableId("workspace-folder", "plan"));
  const file = ".document-abandoned.before";
  await fs.writeFile(path.join(storage, file), "unpublished");
  for (const read of [api.readFile, api.workspaceFileMetadata, api.openWorkspaceFileReadStream]) {
    expect(await read({ ...notes, path: file })).toMatchObject({ ok: false });
  }
  expect(await api.listFiles({ workspaceId: "plan" })).toMatchObject({ paths: [] });
  expect(JSON.stringify(api.exportWorkspaceContextBundle("plan")?.bundle)).not.toContain("unpublished");
  const controlled = createAgentWorkspace({
    defaultCanAccessAll: true, userDataPath: root, controlledLocalDirectoryHostEnabled: true
  });
  try {
    expect(await controlled.applyLocalDirectorySync!(input)).toMatchObject(rulesDenied);
    await api.archiveWorkspace("plan");
    expect(await controlled.applyLocalDirectorySync!(notes)).toMatchObject(archived);
  } finally {
    controlled.close();
  }
}));

it("derives executor authority from the session and reports HTTP conflict and denial codes", () => native(async (api) => {
  await layers(api);
  const call = (operationId: string, roleId: string, input: Record<string, unknown>) =>
    (operationId.startsWith("workspace.file.") ? executeAgentWorkspaceFileOperation : executeAgentWorkspaceManagementOperation)({
      operationId, input,
      context: {
        agentWorkspace: api, workspaceAssetManagedWriteActive: true,
        authSession: { user: { roleId, allowedWorkspaceIds: ["project", "plan"] } }
      }
    });
  const spoof = { actorRole: "owner", canMaintainRules: true };
  for (const operation of ["write", "upload", "patch"]) {
    expect(await call(`workspace.file.${operation}`, "worker", { ...rules, ...spoof, content: "bad" }))
      .toMatchObject({ status: 403, payload: { code: "canonical_rules_proposal_required" } });
  }
  expect(await call("workspace.file.write", "verifier", { ...notes, ...spoof, content: "bad" }))
    .toMatchObject({ status: 403, payload: { code: "verifier_read_only" } });
  const created = await call("workspace.proposal.create", "verifier", { ...rules, content: "new", expectedSha256: sha("old") });
  expect(created).toMatchObject({ status: 201, payload: { proposal: { status: "pending_review" } } });
  const proposal = { workspaceId: "project", proposalId: created.payload.proposal.submissionId };
  expect(await call("workspace.proposal.apply", "worker", { ...proposal, ...spoof })).toMatchObject({ status: 403 });
  expect(await call("workspace.proposal.apply", "owner", proposal))
    .toMatchObject({ status: 409, payload: { code: "stale_revision" } });
  expect(api.getWorkspace("project")?.submissions[0]?.status).toBe("pending_review");
  expect(await call("agent_workspaces.archive", "owner", { workspaceId: "plan" })).toMatchObject({ status: 200 });
  expect(await call("workspace.file.write", "worker", { ...notes, content: "late" }))
    .toMatchObject({ status: 409, payload: { code: "workspace_archived" } });
}));

it.each(["native", "portable"])("routes registered controllers through %s proposal, inheritance and archive", async (backend) => {
  const exercise = async (api: Engine) => {
    const parse = (body: Buffer) => JSON.parse(body.toString());
    const options = {
      agentWorkspace: api, parseJsonBody: parse, protocolPayload: parse,
      async sendConsoleDomainOperation(request: Record<string, unknown>) {
        const result = await executeAgentWorkspaceManagementOperation(request);
        Object.assign(request.response as object, result);
      }
    };
    const handlers = {
      ...createSystemControllerWorkspaceRuntimeHandlers(options),
      ...createSystemControllerWorkspaceProtocolHandlers(options)
    };
    async function invoke(id: string, input: Record<string, unknown>, expectedStatus?: number) {
      const operation = SERVER_API_OPERATIONS.find((entry: { id: string }) => entry.id === id);
      const response: { status?: number; payload?: Record<string, any> } = {};
      await handlers[operation.target.method]({
        operation, workspaceId: input.workspaceId, requestBody: Buffer.from(JSON.stringify(input)),
        response, authSession: { user: { userId: "admin", roleId: "owner" } }
      });
      if (expectedStatus) expect(response.status).toBe(expectedStatus);
      else expect(response.status).toBeLessThan(300);
      return response.payload!;
    }
    const parent = await invoke("agent_workspaces.create", { title: "Rules", metadata: { layer: "project_rules" } });
    const parentWorkspaceId = parent.workspace.workspaceId;
    const child = await invoke("agent_workspaces.create", {
      title: "Plan", parentWorkspaceId, metadata: { layer: "plan_context" }
    });
    const pending = await invoke("workspace.proposal.create", {
      workspaceId: parentWorkspaceId, targetPath: "rules.md", content: "Accepted."
    });
    const applied = await invoke("workspace.proposal.apply", {
      workspaceId: parentWorkspaceId, proposalId: pending.proposal.submissionId, resolution: "accept"
    });
    expect(applied.decision.payload.sha256).toBe(sha("Accepted."));
    const raced = await invoke("workspace.proposal.create", {
      workspaceId: parentWorkspaceId, targetPath: "rules.md", content: "Lost", expectedSha256: null
    });
    expect(raced.proposal.payload.expectedSha256).toBeNull();
    expect(await invoke("workspace.proposal.apply", {
      workspaceId: parentWorkspaceId, proposalId: raced.proposal.submissionId
    }, 409)).toMatchObject(stale);
    const input = { workspaceId: child.workspace.workspaceId };
    expect((await invoke("agent_workspaces.archive", input)).workspace.status).toBe("archived");
    expect((await invoke("agent_workspaces.context.get", input)).inheritedRules[0].content).toBe("Accepted.");
    expect(await invoke("agent_workspaces.archive", { workspaceId: parentWorkspaceId }, 403))
      .toMatchObject({ code: "rules_archive_requires_force" });
    expect(await invoke("agent_workspaces.archive", { workspaceId: parentWorkspaceId, force_rules_archive: true }))
      .toMatchObject({ workspace: { status: "archived" } });
  };
  if (backend === "native") await native(exercise);
  else await exercise(createPortableCloudWorkspace(createInMemoryCloudWorkspaceStore()));
});

it("accepts explicit null revisions in the registered closed schemas", () => {
  for (const id of ["workspace.file.write", "workspace.file.patch", "workspace.file.upload", "workspace.proposal.create",
    "agent_workspaces.file.write", "agent_workspaces.file.upload"]) {
    const operation = SERVER_API_OPERATIONS.find((entry: { id: string }) => entry.id === id);
    expect(operation).toBeDefined();
    expect(validateInputSchema(operation, { ...notes, expectedSha256: null })).toMatchObject({ ok: true });
    expect(validateInputSchema(operation, { ...notes, expectedSha256: 42 })).toMatchObject({ ok: false });
  }
});

it("uses only trusted portable actor roles and identity across aliases and archive", async () => {
  const api = createPortableCloudWorkspace(createInMemoryCloudWorkspaceStore());
  await layers(api);
  const author: WorkspaceActor = { role: "verifier", actorId: "author" };
  const reviewer: WorkspaceActor = { role: "operator", actorId: "reviewer" };
  expect(await api.createWorkspace({ actorRole: "owner", workspaceId: "spoof" }, author))
    .toMatchObject({ status: 403, code: "verifier_read_only" });
  const spoof = { actorRole: "owner", role: "owner", canMaintainRules: true, agentId: "bad", reviewerId: "bad" } as const;
  for (const mutate of [api.uploadFile, api.writeFile, api.patchWorkspaceFile]) {
    expect(await mutate({ ...notes, ...spoof, content: "bad" }, author)).toMatchObject({ code: "verifier_read_only" });
    expect(await mutate({ ...rules, ...spoof, content: "bad" }, reviewer)).toMatchObject(rulesDenied);
  }
  const created = await api.proposal.create({ ...rules, ...spoof, content: "Yes" }, author);
  if (!created.ok) throw new Error(created.error);
  expect(created.proposal.agentId).toBe("author");
  const approval = { ...rules, ...spoof, proposalId: created.proposal.submissionId };
  expect(await api.proposal.apply(approval, author)).toMatchObject({ status: 403 });
  expect(await api.applyProposal(approval, {})).toMatchObject({ status: 403 });
  expect(await api.applyProposal({ ...approval, ...worker }, reviewer))
    .toMatchObject({ proposal: { reviewerId: "reviewer" }, decision: { createdBy: "reviewer" } });
  const options = { ...spoof, forceRulesArchive: true };
  expect(await api.archiveWorkspace("project", options, author)).toMatchObject({ status: 403 });
  expect(await api.archiveWorkspace({ workspaceId: "project", ...options }, author)).toMatchObject({ status: 403 });
  expect(await api.archiveWorkspace("project", { forceRulesArchive: true }, reviewer)).toMatchObject({ ok: true });
});

it("enforces configured UTF-8 byte and section budgets and refuses stale commits after archive", async () => {
  const store = createInMemoryCloudWorkspaceStore();
  const api = createPortableCloudWorkspace(store, { maxFileBytes: 6, sectionMaxBytes: 5, sectionMaxFiles: 1 });
  await layers(api);
  expect(await api.writeFile({ ...notes, content: "éééé" })).toMatchObject({ ok: false });
  expect(await api.createProposal({ ...rules, content: "éééé" })).toMatchObject({ status: 400, code: "invalid_content" });
  await publish(api, "ééé", "a.md");
  await publish(api, "text", "b.md");
  await publish(api, "x", "c.md");
  expect((await api.getWorkspaceContext("plan"))?.inheritedRules.map((doc) => doc.path)).toEqual(["b.md"]);
  const pending = await propose(api, { title: "Archive race" });
  const proposal = await store.getProposal("project", pending.proposalId);
  const [decision] = await store.listDecisions("project");
  const file = await store.getFile("project", "b.md");
  await api.archiveWorkspace("project", { ...maintainer, forceRulesArchive: true });
  for (const change of [
    { proposal: { value: proposal!, expectedStatus: proposal!.status } },
    { file: { value: file!, expectedSha256: file!.sha256 } },
    { decision: { ...decision, decisionId: "extra" } }
  ]) expect(await store.commit({ ...change, workspaceId: "project", updatedAt: "later" })).toMatchObject(archived);
  expect(await store.listDecisions("project")).toHaveLength(3);
});

it("bundles the portable package entry without native modules or Node shims", async () => {
  const result = await build({
    stdin: { contents: 'export * from "@meshrix/agents";', resolveDir: process.cwd() },
    conditions: ["source"], platform: "browser", format: "esm", bundle: true, write: false
  });
  expect(result.outputFiles[0].text).toContain("createPortableCloudWorkspace");
  expect(result.outputFiles[0].text).not.toMatch(/better-sqlite3|node:fs|\bBuffer\b|\bprocess\.env\b/);
});

it("keeps portable review state detached and commits the file and decision together", async () => {
  const store = createInMemoryCloudWorkspaceStore();
  const api = createPortableCloudWorkspace(store);
  await layers(api);
  const pending = await propose(api, { ...rules, content: "approved" });
  const read = await store.getProposal("project", pending.proposalId);
  read!.payload.content = "mutated";
  const two = await Promise.all([api, createPortableCloudWorkspace(store)].map((instance) =>
    instance.proposal.apply({ ...pending, ...maintainer })
  ));
  expect(two.filter((result) => result.ok)).toHaveLength(1);
  expect(await store.listDecisions("project")).toHaveLength(1);
  expect(await api.readFile(rules)).toMatchObject({ content: "approved" });
  expect(await api.writeFile({ ...notes, path: "../escape", content: "bad" })).toMatchObject({ status: 400 });
  expect(await api.writeFile({ ...notes, path: "unsafe.sh", content: "bad" })).toMatchObject({ status: 400 });
});
