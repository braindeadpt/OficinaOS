export const IMPORT_STOCK_SOURCE = "IMPORT";
export const IMPORT_UNDO_STOCK_SOURCE = "IMPORT_UNDO";
export const NON_IMPORT_MOVEMENT_COUNT_KEY = "__nonImportMovementCount";

function nullableIdentityText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/** Stable catalogue identity copied into import ledger rows so a historical
 * inventory can still name an article after an undo removes its catalogue row. */
export function stockMovementIdentity(part: {
  category?: unknown;
  code?: unknown;
  id?: unknown;
  name: string;
}): {
  partCategory: string | null;
  partCode: string | null;
  partLifetimeId: string | null;
  partName: string;
} {
  return {
    partCategory: nullableIdentityText(part.category),
    partCode: nullableIdentityText(part.code),
    partLifetimeId: nullableIdentityText(part.id),
    partName: part.name,
  };
}
