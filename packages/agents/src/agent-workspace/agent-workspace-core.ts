import { canonicalJson as stableJson } from "@meshrix/contracts/serialization/canonical-json";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { workspaceIntegerLimit } from "./agent-workspace-limits.ts";
import { ARCHIVE_WORKSPACE_EXTENSIONS, assertDocumentBytes, DEFAULT_WORKSPACE_FILE_MAX_BYTES } from "./workspace-documents.ts";
export * from "./workspace-documents.ts";

export const AGENT_WORKSPACE_PROTOCOL_VERSION = "v0.0.1:workspace:agent-workspace-1";
export const AGENT_WORKSPACE_CONTEXT_BUNDLE_VERSION = "v0.0.1:workspace:context-bundle-1";
export const AGENT_SESSION_THREAD_VERSION = "v0.0.1:agent:session-thread-1";
export const CONTEXT_BUNDLE_COMPRESSED_MAX_BYTES = workspaceIntegerLimit(
  "MESHRIX_AGENT_WORKSPACE_CONTEXT_BUNDLE_COMPRESSED_MAX_BYTES",
  { defaultValue: 2 * 1024 * 1024, minimum: 1024, maximum: 64 * 1024 * 1024 }
);
export const CONTEXT_BUNDLE_UNCOMPRESSED_MAX_BYTES = workspaceIntegerLimit(
  "MESHRIX_AGENT_WORKSPACE_CONTEXT_BUNDLE_UNCOMPRESSED_MAX_BYTES",
  {
    defaultValue: 16 * 1024 * 1024,
    minimum: CONTEXT_BUNDLE_COMPRESSED_MAX_BYTES,
    maximum: 256 * 1024 * 1024
  }
);
export const WORKSPACE_FILE_MAX_BYTES = workspaceIntegerLimit(
  "MESHRIX_AGENT_WORKSPACE_FILE_MAX_BYTES",
  { defaultValue: DEFAULT_WORKSPACE_FILE_MAX_BYTES, minimum: 1024, maximum: 64 * 1024 * 1024 }
);

export const ACCEPTED_SUBMISSION_TYPES = new Set<string>([
  "evidenceCard",
  "evidenceRef",
  "claim",
  "artifact",
  "issue",
  "decisionProposal",
  "taskState",
  "contextSummary",
  "canonicalChange",
  "entityMerge",
  "relationChange",
  "taxonomyChange"
]);

export const REVIEW_ONLY_TYPES = new Set<string>([
  "canonicalChange",
  "entityMerge",
  "relationChange",
  "taxonomyChange"
]);

export function nowIso(): string {
  return new Date().toISOString();
}

export function asArray<T = unknown>(value?: unknown): T[] {
  return Array.isArray(value) ? value as T[] : [];
}

export function asObject(value?: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function uniqueStrings(values: readonly unknown[] = []): string[] {
  return [...new Set<string>(values.map((value) => String(value || "").trim()).filter(Boolean))];
}

export function parseJson<T>(value: unknown, fallback: T): T {
  try {
    return value ? JSON.parse(String(value)) as T : fallback;
  } catch {
    return fallback;
  }
}

export function stringifyJson(value?: unknown, fallback: unknown = {}): string {
  return JSON.stringify(value === undefined ? fallback : value);
}

export function stableHash(...parts: unknown[]): string {
  return crypto
    .createHash("sha256")
    .update(parts.map((part) => String(part ?? "")).join("\n"))
    .digest("hex");
}


export function stableId(prefix: unknown, ...parts: unknown[]): string {
  return `${prefix}_${stableHash(prefix, ...parts).slice(0, 24)}`;
}

export function normalizeWorkspaceRelativePath(value?: unknown, options: { allowEmpty?: boolean } = {}): string {
  const raw = String(value || "").replace(/\\/g, "/").trim();
  if (!raw || raw === ".") {
    if (options.allowEmpty) {
      return "";
    }
    throw new Error("路径不能为空。");
  }
  if (raw.includes("\0") || raw.startsWith("/") || /^[A-Za-z]:\//.test(raw)) {
    throw new Error("路径必须是工作空间相对路径。");
  }
  const normalized = path.posix.normalize(raw);
  if (!normalized || normalized === ".") {
    if (options.allowEmpty) {
      return "";
    }
    throw new Error("路径不能为空。");
  }
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new Error("路径不能跳出工作空间。");
  }
  if (normalized.split("/").some((part) => /^\.document-/i.test(part))) {
    throw new Error("Reserved workspace path.");
  }
  return normalized.replace(/^\/+/, "");
}

export function workspaceFileExtension(relativePath: unknown = ""): string {
  const lower = String(relativePath || "").toLowerCase();
  const archiveExtension = ARCHIVE_WORKSPACE_EXTENSIONS.find((extension) => lower.endsWith(extension));
  return archiveExtension || path.posix.extname(lower);
}

export function assertWorkspaceFileContentPolicy({
  relativePath,
  contentBuffer = Buffer.alloc(0),
  sizeBytes = contentBuffer.length
}: { relativePath?: unknown; contentBuffer?: Buffer; sizeBytes?: number } = {}): void {
  const normalizedPath = normalizeWorkspaceRelativePath(relativePath, { allowEmpty: false });
  const extension = workspaceFileExtension(normalizedPath);
  assertDocumentBytes(extension, contentBuffer, sizeBytes, WORKSPACE_FILE_MAX_BYTES);
}

export function stripExecutableMode(absolutePath: fs.PathLike): void {
  try {
    const stat = fs.lstatSync(absolutePath);
    if (stat.isFile() && (stat.mode & 0o111)) {
      fs.chmodSync(absolutePath, stat.mode & 0o666);
    }
  } catch {
    // Permission normalization is best-effort after a successful guarded write.
  }
}

export function joinWorkspaceRelativePath(...parts: unknown[]): string {
  return normalizeWorkspaceRelativePath(
    parts.map((part) => String(part || "").replace(/\\/g, "/").trim()).filter(Boolean).join("/"),
    { allowEmpty: false }
  );
}

export function sha256Buffer(buffer: crypto.BinaryLike): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

export function optionalLimit(value?: unknown, max = 500): number | null {
  if (value === undefined || value === null || value === false) {
    return null;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return null;
  }
  return Math.max(1, Math.min(Math.floor(numeric), max));
}

export function normalizeText(value?: unknown): string {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

export function boundedInteger(value: unknown, fallback: number, min = 0, max = 1000): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.floor(numeric)));
}

export function truncateText(value?: unknown, maxChars: unknown = 800): string {
  const text = normalizeText(value);
  const limit = boundedInteger(maxChars, 800, 0, 10000);
  if (limit <= 0 || text.length <= limit) {
    return text;
  }
  return `${text.slice(0, Math.max(0, limit - 15))}...<truncated>`;
}

export function normalizeEvidenceRefs(value?: unknown, payload: Record<string, unknown> = {}): string[] {
  const refs = [
    ...asArray(value),
    ...asArray(payload.evidenceRefs),
    payload.evidenceId,
    payload.sourceEvidenceId
  ]
    .map((item) => {
      if (!item) {
        return "";
      }
      if (typeof item === "string") {
        return item.trim();
      }
      const record = asObject(item);
      return String(record.evidenceId || record.id || record.ref || "").trim();
    })
    .filter(Boolean);
  return [...new Set<string>(refs)];
}

export { stableJson };
