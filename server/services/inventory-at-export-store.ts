export const INVENTORY_AT_EXPORT_COOKIE = "oficinaos_inventory_at_export";
export const INVENTORY_EXPORT_TTL_SECONDS = 60;

const INVENTORY_EXPORT_TTL_MS = INVENTORY_EXPORT_TTL_SECONDS * 1000;
const INVENTORY_EXPORT_MAX_ENTRIES = 100;

interface PreparedInventoryExport {
  date: string;
  expiresAt: number;
  userId: string;
  xml: string;
}

const preparedExports = new Map<string, PreparedInventoryExport>();

function prunePreparedExports(now = Date.now()) {
  for (const [id, prepared] of preparedExports) {
    if (prepared.expiresAt <= now) {
      preparedExports.delete(id);
    }
  }
  while (preparedExports.size > INVENTORY_EXPORT_MAX_ENTRIES) {
    const oldest = preparedExports.keys().next().value;
    if (!oldest) {
      return;
    }
    preparedExports.delete(oldest);
  }
}

export function storeInventoryAtExport(
  xml: string,
  userId: string,
  date: string
): string {
  prunePreparedExports();
  const id = globalThis.crypto.randomUUID();
  preparedExports.set(id, {
    date,
    expiresAt: Date.now() + INVENTORY_EXPORT_TTL_MS,
    userId,
    xml,
  });
  return id;
}

export function takeInventoryAtExport(
  id: string | undefined,
  userId: string,
  date: string
): string | null {
  prunePreparedExports();
  if (!id) {
    return null;
  }
  const prepared = preparedExports.get(id);
  if (!prepared || prepared.userId !== userId || prepared.date !== date) {
    return null;
  }
  preparedExports.delete(id);
  return prepared.xml;
}

export function resetInventoryAtExportStore() {
  preparedExports.clear();
}
