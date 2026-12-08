import { createHash } from "node:crypto";
import type {
  ImportPreviewResult,
  ImportPreviewRow,
  ImportRowAction,
  ImportRowError,
} from "@shared/schemas/data-io.schema";
import type { z } from "zod";
import { resolveValidationMessage } from "../utils/resolve-validation-messages.js";

export const IMPORTED_TERMINAL_AUDIT_KEY = "importedTerminalDate";

export function isImportedTerminalAudit(metadata: unknown): boolean {
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    (metadata as Record<string, unknown>)[IMPORTED_TERMINAL_AUDIT_KEY] === true
  );
}

export function pushIssues(
  error: z.ZodError,
  row: number,
  errors: ImportRowError[],
  locale: string
) {
  for (const issue of error.issues) {
    errors.push({
      row,
      field: String(issue.path[0] ?? ""),
      message: resolveValidationMessage(issue.message, locale),
    });
  }
}

export function pushRowError(
  row: number,
  field: string,
  key: string,
  errors: ImportRowError[],
  locale: string
) {
  errors.push({ row, field, message: resolveValidationMessage(key, locale) });
}

export function emptyPreviewResult(): ImportPreviewResult {
  return {
    created: 0,
    errors: [],
    review: 0,
    rows: [],
    skipped: 0,
    totalRows: 0,
    updated: 0,
  };
}

export function recordRow(
  result: ImportPreviewResult,
  row: number,
  action: ImportRowAction,
  errors: ImportRowError[] = [],
  reason?: string,
  targetId?: string
) {
  const entry: ImportPreviewRow = { action, errors, row };
  if (reason) {
    entry.reason = reason;
  }
  if (targetId) {
    entry.targetId = targetId;
  }
  result.rows.push(entry);
  result.errors.push(...errors);
  if (action === "create") {
    result.created += 1;
  } else if (action === "update") {
    result.updated += 1;
  } else if (action === "review") {
    result.review += 1;
  } else if (action === "skip") {
    result.skipped += 1;
  }
}

/** Stable fingerprint of what the owner reviewed: row decision, reason and
 * destination, never row content. Confirmation recomputes it before writing. */
export function importDecisionFingerprint(result: ImportPreviewResult): string {
  const canonical = result.rows.map((row) => [
    row.row,
    row.action,
    row.reason ?? "",
    row.targetId ?? "",
  ]);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function previewTargetKey(kind: string, id: string): string {
  return `${kind}:${createHash("sha256").update(id).digest("hex").slice(0, 24)}`;
}
