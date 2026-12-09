import { randomUUID } from "node:crypto";
import { AppError } from "@shared/errors/app-error.js";
import type {
  ImportEntity,
  ImportOptions,
  ImportSummary,
} from "@shared/schemas/data-io.schema";
import { IMPORT_FILE_MAX_ROWS } from "@shared/schemas/data-io.schema";

const PREVIEW_TTL_MS = 30 * 60 * 1000;
const MAX_PREVIEW_SESSIONS = 5;

type PreviewStatus =
  | "staging"
  | "validating"
  | "ready"
  | "running"
  | "audit"
  | "auditing"
  | "completed";

interface PreviewSession {
  chunks: Map<number, unknown[]>;
  createdAt: number;
  decisionFingerprint?: string;
  entity: ImportEntity;
  expiresAt: number;
  fileHash?: string;
  fileName?: string;
  generation: string;
  options: ImportOptions;
  result?: ImportSummary;
  rows?: unknown[];
  status: PreviewStatus;
  totalChunks: number;
  writeUserId?: string;
}

export interface CompletePreviewInput {
  chunkIndex: number;
  entity: ImportEntity;
  fileHash?: string;
  fileName?: string;
  options: ImportOptions;
  previewId: string;
  rows: unknown[];
  totalChunks: number;
}

export type ClaimedPreview =
  | {
      decisionFingerprint?: string;
      fileHash?: string;
      fileName?: string;
      options: ImportOptions;
      rows: unknown[];
      status: "ready";
    }
  | { result: ImportSummary; status: "audit"; userId: string }
  | { result: ImportSummary; status: "completed" };

const sessions = new Map<string, PreviewSession>();
const CLEANUP_INTERVAL_MS = 60 * 1000;

function countsTowardPreviewQuota(status: PreviewStatus): boolean {
  return (
    status === "staging" ||
    status === "validating" ||
    status === "ready" ||
    status === "running"
  );
}

function cleanupExpired(now = Date.now()) {
  for (const [id, session] of sessions) {
    if (
      session.expiresAt <= now &&
      session.status !== "running" &&
      session.status !== "auditing"
    ) {
      sessions.delete(id);
    }
  }
}

function sameOptions(a: ImportOptions, b: ImportOptions): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function sessionFor(previewId: string, entity: ImportEntity): PreviewSession {
  cleanupExpired();
  const session = sessions.get(previewId);
  if (!session || session.entity !== entity) {
    throw new AppError("NOT_FOUND");
  }
  return session;
}

/**
 * Small in-memory staging area for chunked previews. Rows live only in the
 * shop server process, never in logs/telemetry, and expire shortly after the
 * preview. Once the last chunk arrives the buffer is frozen: a preview ID is
 * the exact content the owner reviewed, not a mutable upload slot.
 */
export function stagePreviewChunk(
  input: CompletePreviewInput
):
  | { complete: false }
  | { complete: true; generation: string; rows: unknown[] } {
  const now = Date.now();
  cleanupExpired(now);
  let session = sessions.get(input.previewId);
  if (!session) {
    const activePreviews = [...sessions.values()].filter((existing) =>
      countsTowardPreviewQuota(existing.status)
    ).length;
    if (activePreviews >= MAX_PREVIEW_SESSIONS) {
      throw new AppError("CONFLICT");
    }
    session = {
      chunks: new Map(),
      createdAt: now,
      entity: input.entity,
      expiresAt: now + PREVIEW_TTL_MS,
      fileHash: input.fileHash,
      fileName: input.fileName,
      generation: randomUUID(),
      options: input.options,
      status: "staging",
      totalChunks: input.totalChunks,
    };
    sessions.set(input.previewId, session);
  }
  if (session.status !== "staging") {
    throw new AppError("CONFLICT");
  }
  if (
    session.entity !== input.entity ||
    session.fileHash !== input.fileHash ||
    session.fileName !== input.fileName ||
    session.totalChunks !== input.totalChunks ||
    !sameOptions(session.options, input.options)
  ) {
    throw new AppError("CONFLICT");
  }
  session.expiresAt = now + PREVIEW_TTL_MS;
  session.chunks.set(input.chunkIndex, input.rows);

  if (input.chunkIndex !== input.totalChunks - 1) {
    return { complete: false };
  }
  for (let i = 0; i < input.totalChunks; i++) {
    if (!session.chunks.has(i)) {
      throw new AppError("VALIDATION_ERROR");
    }
  }
  const rows: unknown[] = [];
  for (let i = 0; i < input.totalChunks; i++) {
    rows.push(...(session.chunks.get(i) ?? []));
  }
  if (rows.length > IMPORT_FILE_MAX_ROWS) {
    sessions.delete(input.previewId);
    throw new AppError("VALIDATION_ERROR");
  }
  session.rows = rows;
  session.chunks.clear();
  session.status = "validating";
  return { complete: true, generation: session.generation, rows };
}

export function markPreviewReady(
  previewId: string,
  entity: ImportEntity,
  generation: string,
  decisionFingerprint: string
) {
  const session = sessionFor(previewId, entity);
  if (session.generation !== generation || session.status !== "validating") {
    throw new AppError("CONFLICT");
  }
  session.decisionFingerprint = decisionFingerprint;
  session.status = "ready";
}

/**
 * Atomically moves a frozen preview into `running`. Because this transition is
 * synchronous, two confirmations cannot both start the same batch; a retry
 * after a completed response still receives the recorded outcome instead of
 * writing twice.
 */
export function claimPreview(
  previewId: string,
  entity: ImportEntity,
  generation: string,
  physicalLineCount?: number
): ClaimedPreview {
  const session = sessionFor(previewId, entity);
  if (session.generation !== generation) {
    throw new AppError("CONFLICT");
  }
  if (session.status === "completed" && session.result) {
    return { result: session.result, status: "completed" };
  }
  if (session.status === "audit" && session.result && session.writeUserId) {
    session.status = "auditing";
    return {
      result: session.result,
      status: "audit",
      userId: session.writeUserId,
    };
  }
  if (session.status === "running" || session.status === "auditing") {
    throw new AppError("CONFLICT");
  }
  if (session.status !== "ready" || !session.rows) {
    throw new AppError("NOT_FOUND");
  }
  if (
    physicalLineCount !== undefined &&
    physicalLineCount !== session.rows.length
  ) {
    throw new AppError("VALIDATION_ERROR");
  }
  session.status = "running";
  return {
    decisionFingerprint: session.decisionFingerprint,
    fileHash: session.fileHash,
    fileName: session.fileName,
    options: session.options,
    rows: session.rows,
    status: "ready",
  };
}

export function finishPreviewWrite(
  previewId: string,
  result: ImportSummary,
  writeUserId: string
) {
  const session = sessions.get(previewId);
  if (!session || session.status !== "running") {
    return;
  }
  session.result = result;
  session.rows = undefined;
  session.writeUserId = writeUserId;
  session.chunks.clear();
  session.status = "auditing";
  session.expiresAt = Date.now() + PREVIEW_TTL_MS;
}

export function completePreviewAudit(previewId: string) {
  const session = sessions.get(previewId);
  if (!session || session.status !== "auditing") {
    return;
  }
  session.status = "completed";
  session.expiresAt = Date.now() + PREVIEW_TTL_MS;
}

export function failPreviewAudit(previewId: string) {
  const session = sessions.get(previewId);
  if (!session || session.status !== "auditing") {
    return;
  }
  session.status = "audit";
  session.expiresAt = Date.now() + PREVIEW_TTL_MS;
}

export function cancelPreview(previewId: string, entity: ImportEntity) {
  const session = sessionFor(previewId, entity);
  if (
    session.status === "running" ||
    session.status === "audit" ||
    session.status === "auditing"
  ) {
    throw new AppError("CONFLICT");
  }
  sessions.delete(previewId);
}

// Expired rows hold personal data only in server memory; sweep them even
// when nobody starts another import, instead of waiting for the next call.
const cleanupTimer = setInterval(() => cleanupExpired(), CLEANUP_INTERVAL_MS);
cleanupTimer.unref();

export function discardPreview(previewId: string, generation?: string) {
  const session = sessions.get(previewId);
  if (!generation || session?.generation === generation) {
    sessions.delete(previewId);
  }
}

/** Test hook — previews are process-local state and must not leak between tests. */
export function clearPreviewSessions() {
  sessions.clear();
}
