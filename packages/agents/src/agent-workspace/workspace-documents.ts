type Fields = Record<string, unknown>;

export interface WorkspaceDocument {
  workspaceId: string;
  workspaceTitle: string;
  path: string;
  sha256: string;
  content: string;
  updatedAt: string;
}

export function workspaceFailure(status: number, code: string, error: string) {
  return { ok: false as const, status, code, error };
}

export const MAX_WORKSPACE_INHERITANCE_DEPTH = 8;

export class WorkspaceParentError extends Error {
  readonly code = "invalid_parent";
  readonly status = 400;
}

export function visitWorkspaceAncestor(seen: Set<string>, id: string) {
  if (seen.has(id)) throw new WorkspaceParentError("Workspace inheritance cycle.");
  if (seen.size > MAX_WORKSPACE_INHERITANCE_DEPTH) {
    throw new WorkspaceParentError(`Workspace inheritance cannot exceed ${MAX_WORKSPACE_INHERITANCE_DEPTH} ancestors.`);
  }
  seen.add(id);
}

export function workspaceCreationDenied(actor: Fields) {
  return actor.actorRole === "verifier"
    ? workspaceFailure(403, "verifier_read_only", "Verifiers cannot create a workspace.")
    : null;
}

export function canMaintainRules(actor: Fields): boolean {
  if (actor.actorRole === "worker" || actor.actorRole === "verifier") return false;
  return actor.canMaintainRules === true || actor.actorRole === "maintainer" ||
    actor.actorRole === "owner" || actor.actorRole === "operator";
}

export function archivedWorkspaceFailure() {
  return workspaceFailure(409, "workspace_archived", "Archived workspaces are read-only.");
}

export function workspaceArchiveDenied(layer: unknown, actor: Fields, options: Fields) {
  if (layer === "project_rules" && (!canMaintainRules(actor) ||
      (options.forceRulesArchive !== true && options.force_rules_archive !== true))) {
    return workspaceFailure(403, "rules_archive_requires_force", "Archiving project rules requires a maintainer and explicit confirmation.");
  }
  if (actor.actorRole === "verifier") return workspaceFailure(403, "verifier_read_only", "Verifiers cannot archive a workspace.");
  return null;
}

export function workspaceMutationDenied(workspace: { status?: unknown; metadata?: unknown }, actor: Fields, reviewed = false) {
  if (workspace.status === "archived") return archivedWorkspaceFailure();
  if ((workspace.metadata as Fields | undefined)?.layer === "project_rules" && !(reviewed && canMaintainRules(actor))) {
    return workspaceFailure(403, "canonical_rules_proposal_required", "Submit a proposal to change project rules.");
  }
  if (actor.actorRole === "verifier") {
    return workspaceFailure(403, "verifier_read_only", "Verifiers may read documents and submit proposals.");
  }
  return null;
}

export function inheritedDocumentPrefix(layer: unknown): string | null {
  if (layer === "project_rules") return "";
  return layer == null ? "rules/" : null;
}

export function expectedRevision(input: Fields) {
  return input.expectedSha256 === undefined ? input.baseSha256 : input.expectedSha256;
}

function normalizedRevision(value: unknown) {
  if (typeof value !== "string") return null;
  const digest = value.replace(/^sha256:/i, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(digest) ? digest : null;
}

export function revisionConflict(expected: unknown, currentSha256: string | null) {
  if (expected === undefined || (expected === null && currentSha256 === null)) return null;
  const expectedSha256 = normalizedRevision(expected);
  if (expectedSha256 && expectedSha256 === currentSha256) return null;
  return {
    ...workspaceFailure(409, "stale_revision", "The document no longer matches expectedSha256."),
    expectedSha256, currentSha256
  };
}

export function documentPath(value: unknown): string {
  if (typeof value !== "string") throw new Error("A document path is required.");
  const relative = value.trim().replace(/\\/g, "/");
  if (!relative || relative.includes("\0") || /^[A-Za-z]:/.test(relative) ||
      relative.split("/").some((part) => !part || part.startsWith("."))) {
    throw new Error("Expected a relative workspace document path.");
  }
  return relative;
}

export function proposalPayload(input: Fields, nested: Fields): Fields {
  const payload = { ...nested };
  for (const key of ["title", "summary", "content", "patch", "hunks", "expectedSha256"]) {
    if (input[key] !== undefined) payload[key] = input[key];
  }
  if (payload.expectedSha256 === undefined) {
    const base = input.baseSha256 === undefined ? payload.baseSha256 : input.baseSha256;
    if (base !== undefined) payload.expectedSha256 = base;
  }
  if (payload.expectedSha256 !== undefined && payload.expectedSha256 !== null) {
    const digest = normalizedRevision(payload.expectedSha256);
    if (!digest) throw new Error("expectedSha256 must be a SHA-256 digest or null.");
    payload.expectedSha256 = digest;
  }
  const target = input.targetPath ?? input.path ?? payload.targetPath ?? payload.path;
  if (target !== undefined) {
    payload.targetPath = documentPath(target);
    delete payload.path;
    const changes = ["content", "patch", "hunks"].filter((key) => payload[key] !== undefined);
    if (changes.length !== 1 || (payload.content !== undefined && typeof payload.content !== "string") ||
        (payload.patch !== undefined && typeof payload.patch !== "string") ||
        (payload.hunks !== undefined && (!Array.isArray(payload.hunks) || !payload.hunks.length))) {
      throw new Error("Supply one document change: content, patch, or hunks.");
    }
    payload.title ||= payload.targetPath;
  }
  return payload;
}

export function proposalResolution(input: Fields) {
  const action = String(input.resolution || input.action || "accept").trim().toLowerCase();
  if (["accept", "accepted", "approve", "approved"].includes(action)) return "accepted";
  if (["reject", "rejected", "deny", "denied"].includes(action)) return "rejected";
  return "needs_review";
}

export function proposalDecisionPayload(sourceProposalId: string, payload: Fields, decision: Fields, sha256?: string) {
  const { content, patch, hunks, ...summary } = payload;
  return {
    ...(sha256 ? summary : payload),
    ...decision,
    sourceProposalId,
    ...(sha256 ? { targetPath: payload.targetPath, sha256 } : {})
  };
}

export function documentSections(rules: readonly WorkspaceDocument[], documents: readonly WorkspaceDocument[]) {
  const render = (doc: WorkspaceDocument) => [
    `### ${doc.workspaceTitle} / ${doc.path}`,
    `workspaceId: ${doc.workspaceId} · sha256: ${doc.sha256}`,
    "",
    doc.content,
    ""
  ];
  return [
    "## Inherited Project Rules (Read-Only)", "",
    ...rules.flatMap(render),
    "## Working Context Documents", "",
    ...documents.flatMap(render)
  ];
}

export const DEFAULT_WORKSPACE_FILE_MAX_BYTES = 8 * 1024 * 1024;
export const DOCUMENT_SECTION_MAX_BYTES = 2 * 1024 * 1024;
export const DOCUMENT_SECTION_MAX_FILES = 500;

const encoder = new TextEncoder();

export function encodeDocument(path: string, content: string, maxBytes: number) {
  const bytes = encoder.encode(content);
  assertDocumentBytes(path.match(/\.[^./]+$/u)?.[0].toLowerCase() ?? "", bytes, bytes.length, maxBytes);
  return bytes;
}

export function isDocumentText(content: string): boolean {
  return !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(content);
}

export const DANGEROUS_WORKSPACE_EXTENSIONS = new Set<string>([
  ".app",
  ".bat",
  ".bash",
  ".bin",
  ".cmd",
  ".com",
  ".command",
  ".csh",
  ".dll",
  ".dmg",
  ".exe",
  ".fish",
  ".jar",
  ".js",
  ".jse",
  ".ksh",
  ".lua",
  ".ts",
  ".msi",
  ".pkg",
  ".pl",
  ".ps1",
  ".py",
  ".rb",
  ".run",
  ".scr",
  ".sh",
  ".so",
  ".vbe",
  ".vbs",
  ".wsf",
  ".zsh"
]);
export const ARCHIVE_WORKSPACE_EXTENSIONS: string[] = [
  ".7z",
  ".gz",
  ".rar",
  ".tar",
  ".tar.gz",
  ".tgz",
  ".xz",
  ".zip"
];

export function hasExecutableMagic(buffer: Uint8Array = new Uint8Array()): boolean {
  if (buffer.length >= 4) {
    const magic = new DataView(buffer.buffer, buffer.byteOffset, 4).getUint32(0);
    if ([0x7f454c46, 0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(magic)) return true;
  }
  return buffer.length >= 2 && buffer[0] === 0x4d && buffer[1] === 0x5a;
}

export function hasArchiveMagic(buffer: Uint8Array = new Uint8Array()): boolean {
  if (buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && [0x03, 0x05, 0x07].includes(buffer[2])) {
    return true;
  }
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) return true;
  return buffer.length >= 263 && String.fromCharCode(...buffer.subarray(257, 263)) === "ustar\0";
}

export function assertDocumentBytes(extension: string, contentBuffer: Uint8Array, sizeBytes = contentBuffer.length, maxBytes = DEFAULT_WORKSPACE_FILE_MAX_BYTES): void {
  if (Number(sizeBytes || 0) > maxBytes) {
    throw new Error("文件超过工作空间单文件大小限制。");
  }
  if (DANGEROUS_WORKSPACE_EXTENSIONS.has(extension)) {
    throw new Error("不允许写入可执行或脚本扩展名文件。");
  }
  if (ARCHIVE_WORKSPACE_EXTENSIONS.includes(extension)) {
    throw new Error("不允许通过工作空间文件接口写入归档文件。");
  }
  if (contentBuffer.length >= 2 && contentBuffer[0] === 0x23 && contentBuffer[1] === 0x21) {
    throw new Error("不允许写入 shebang 脚本内容。");
  }
  if (hasExecutableMagic(contentBuffer)) {
    throw new Error("不允许写入可执行文件内容。");
  }
  if (hasArchiveMagic(contentBuffer)) {
    throw new Error("不允许写入归档文件内容。");
  }
}

export function normalizeSha256(value: unknown = ""): string {
  return String(value || "").replace(/^sha256:/, "").trim();
}

interface UnifiedPatchHunk { start: number; newStart: number; lines: string[] }
interface ReplacementHunk { oldText?: unknown; search?: unknown; before?: unknown; newText?: unknown; replace?: unknown; after?: unknown; replaceAll?: boolean }

class PatchError extends Error {
  readonly status: number;
  readonly code: "invalid_patch" | "patch_conflict";

  constructor(code: "invalid_patch" | "patch_conflict", message: string) {
    super(message);
    this.code = code;
    this.status = code === "invalid_patch" ? 400 : 409;
  }
}

export function patchFailure(error: unknown) {
  if (!(error instanceof PatchError)) throw error;
  return workspaceFailure(error.status, error.code, error.message);
}

export function parseUnifiedPatch(patchText: unknown = ""): UnifiedPatchHunk[] {
  if (typeof patchText !== "string") throw new PatchError("invalid_patch", "Expected a unified diff.");
  const patch = patchText.replace(/\r\n?/gu, "\n").split("\n");
  if (patch.at(-1) === "") patch.pop();
  const hunks: UnifiedPatchHunk[] = [];
  let i = 0;
  if (patch[i]?.startsWith("--- ")) i++;
  if (patch[i]?.startsWith("+++ ")) i++;
  let oldEnd = false;
  let newEnd = false;
  while (i < patch.length) {
    const header = patch[i++].match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/u);
    if (!header) throw new PatchError("invalid_patch", "Invalid unified diff header.");
    const oldCount = Number(header[2] ?? 1);
    const newCount = Number(header[4] ?? 1);
    const start = Number(header[1]) - (oldCount ? 1 : 0);
    const newStart = Number(header[3]) - (newCount ? 1 : 0);
    const lines: string[] = [];
    let removed = 0;
    let added = 0;
    let changed = false;
    while (i < patch.length && !patch[i].startsWith("@@")) {
      const entry = patch[i++];
      const prefix = entry[0];
      if (prefix !== " " && prefix !== "-" && prefix !== "+") {
        throw new PatchError("invalid_patch", "Invalid unified diff line.");
      }
      if (prefix !== " ") changed = true;
      const noNewline = patch[i] === "\\ No newline at end of file";
      if (noNewline) i++;
      // The marker terminates only the side(s) represented by the preceding line.
      if (prefix !== "+") {
        if (oldEnd) throw new PatchError("invalid_patch", "Unexpected line after source EOF.");
        oldEnd = noNewline;
        removed++;
      }
      if (prefix !== "-") {
        if (newEnd) throw new PatchError("invalid_patch", "Unexpected line after destination EOF.");
        newEnd = noNewline;
        added++;
      }
      lines.push(noNewline ? entry : entry + "\n");
    }
    if (!changed) throw new PatchError("invalid_patch", "A hunk must contain an addition or removal.");
    if (removed !== oldCount || added !== newCount) {
      throw new PatchError("invalid_patch", "Unified diff line counts do not match the header.");
    }
    hunks.push({ start, newStart, lines });
  }
  if (!hunks.length) throw new PatchError("invalid_patch", "patch 必须包含至少一个 unified diff hunk。");
  return hunks;
}

export function applyUnifiedPatchText(sourceText?: unknown, patchText?: unknown): string {
  const source = String(sourceText ?? "").replace(/\r\n?/gu, "\n");
  const lines = source.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const output: string[] = [];
  let offset = 0;
  for (const hunk of parseUnifiedPatch(patchText)) {
    const { start, newStart } = hunk;
    if (start < offset || start > lines.length || newStart !== output.length + start - offset) {
      throw new PatchError("invalid_patch", "Invalid or overlapping unified diff range.");
    }
    while (offset < start) output.push(lines[offset++]);
    for (const entry of hunk.lines) {
      const line = entry.slice(1);
      if (entry[0] !== "+") {
        if (lines[offset] !== line) {
          throw new PatchError("patch_conflict", `patch hunk 与当前文件不匹配：第 ${offset + 1} 行。`);
        }
        offset++;
      }
      if (entry[0] !== "-") output.push(line);
    }
  }
  while (offset < lines.length) output.push(lines[offset++]);
  for (let i = 0; i < output.length - 1; i++) {
    if (!output[i].endsWith("\n")) throw new PatchError("invalid_patch", "Unexpected text after destination EOF.");
  }
  return output.join("");
}

export function applyReplacementHunks(sourceText: unknown, hunks: readonly ReplacementHunk[] = []): string {
  if (!Array.isArray(hunks) || !hunks.length) {
    throw new PatchError("invalid_patch", "没有可应用的 replacement hunk。");
  }
  let nextText = String(sourceText ?? "");
  for (const hunk of hunks) {
    const oldText = hunk?.oldText ?? hunk?.search ?? hunk?.before;
    const newText = hunk?.newText ?? hunk?.replace ?? hunk?.after ?? "";
    if (typeof oldText !== "string" || !oldText || typeof newText !== "string") {
      throw new PatchError("invalid_patch", "replacement hunk 必须提供 oldText/search。");
    }
    const at = nextText.indexOf(oldText);
    if (at < 0) throw new PatchError("patch_conflict", "replacement hunk 与当前文件不匹配。");
    if (hunk.replaceAll === true) {
      nextText = nextText.split(oldText).join(newText);
    } else {
      if (nextText.indexOf(oldText, at + 1) >= 0) {
        throw new PatchError("patch_conflict", "Replacement text is ambiguous.");
      }
      nextText = nextText.slice(0, at) + newText + nextText.slice(at + oldText.length);
    }
  }
  return nextText;
}
