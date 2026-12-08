import { isImportedTerminalAudit } from "../services/import-utils.js";

interface TerminalTransition {
  createdAt: Date;
  metadata?: unknown;
  toValue: string | null;
}

/** First real DELIVERED wins; otherwise only an audit row explicitly marked
 * as an imported terminal date can supply the historical delivery date. */
export function deliveryDateFromTerminalTransitions(
  rows: TerminalTransition[]
): Date | null {
  const delivered = rows.find((row) => row.toValue === "DELIVERED");
  if (delivered) {
    return delivered.createdAt;
  }
  const imported = rows.find(
    (row) =>
      row.toValue !== "DELIVERED" && isImportedTerminalAudit(row.metadata)
  );
  return imported?.createdAt ?? null;
}
