import { AppError } from "@shared/errors/app-error.js";
import type {
  ImportEntity,
  ImportOptions,
} from "@shared/schemas/data-io.schema";
import { IMPORT_FILE_MAX_ROWS } from "@shared/schemas/data-io.schema";

const PREVIEW_TTL_MS = 30 * 60 * 1000;
const MAX_PREVIEW_SESSIONS = 5;

interface PreviewSession {
  chunks: Map<number, unknown[]>;
  createdAt: number;
  entity: ImportEntity;
  expiresAt: number;
  options: ImportOptions;
  totalChunks: number;
}

export interface CompletePreviewInput {
  chunkIndex: number;
  entity: ImportEntity;
  options: ImportOptions;
  previewId: string;
  rows: unknown[];
  totalChunks: number;
}

export interface PreviewSessionRows {
  options: ImportOptions;
  rows: unknown[];
}

const sessions = new Map<string, PreviewSession>();
const CLEANUP_INTERVAL_MS = 60 * 1000;

function cleanupExpired(now = Date.now()) {
  for (const [id, session] of sessions) {
    if (session.expiresAt <= now) {
      sessions.delete(id);
    }
  }
}

function sameOptions(a: ImportOptions, b: ImportOptions): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Small in-memory staging area for chunked previews. Rows live only in the
 * shop server process, never in logs/telemetry, and expire shortly after the
 * preview. This is what lets the server validate cross-chunk duplicates
 * without writing anything before the owner confirms.
 */
export function stagePreviewChunk(
  input: CompletePreviewInput
): { complete: false } | { complete: true; rows: unknown[] } {
  const now = Date.now();
  cleanupExpired(now);
  let session = sessions.get(input.previewId);
  if (!session) {
    if (sessions.size >= MAX_PREVIEW_SESSIONS) {
      throw new AppError("CONFLICT");
    }
    session = {
      chunks: new Map(),
      createdAt: now,
      entity: input.entity,
      expiresAt: now + PREVIEW_TTL_MS,
      options: input.options,
      totalChunks: input.totalChunks,
    };
    sessions.set(input.previewId, session);
  }
  if (
    session.entity !== input.entity ||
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
  return { complete: true, rows };
}

export function getPreviewRows(
  previewId: string,
  entity: ImportEntity
): PreviewSessionRows {
  cleanupExpired();
  const session = sessions.get(previewId);
  if (!session || session.entity !== entity) {
    throw new AppError("NOT_FOUND");
  }
  const rows: unknown[] = [];
  for (let i = 0; i < session.totalChunks; i++) {
    const chunk = session.chunks.get(i);
    if (!chunk) {
      throw new AppError("NOT_FOUND");
    }
    rows.push(...chunk);
  }
  return { options: session.options, rows };
}

// Expired rows hold personal data only in server memory; sweep them even
// when nobody starts another import, instead of waiting for the next call.
const cleanupTimer = setInterval(() => cleanupExpired(), CLEANUP_INTERVAL_MS);
cleanupTimer.unref();

export function discardPreview(previewId: string) {
  sessions.delete(previewId);
}

/** Test hook — previews are process-local state and must not leak between tests. */
export function clearPreviewSessions() {
  sessions.clear();
}
