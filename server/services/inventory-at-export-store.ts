export const INVENTORY_AT_EXPORT_COOKIE_PREFIX =
  "oficinaos_inventory_at_export_";
export const INVENTORY_EXPORT_TTL_SECONDS = 300;

const INVENTORY_EXPORT_TTL_MS = INVENTORY_EXPORT_TTL_SECONDS * 1000;
const INVENTORY_EXPORT_MAX_ENTRIES = 100;
const INVENTORY_EXPORT_MAX_ENTRIES_PER_USER = 10;

interface PreparedInventoryExport {
  date: string;
  expiresAt: number;
  secret: string;
  timer: ReturnType<typeof setTimeout>;
  userId: string;
  xml: string;
}

const preparedExports = new Map<string, PreparedInventoryExport>();

function deletePreparedExport(id: string) {
  const prepared = preparedExports.get(id);
  if (!prepared) {
    return;
  }
  clearTimeout(prepared.timer);
  preparedExports.delete(id);
}

function prunePreparedExports(now = Date.now()) {
  for (const [id, prepared] of preparedExports) {
    if (prepared.expiresAt <= now) {
      deletePreparedExport(id);
    }
  }
  while (preparedExports.size > INVENTORY_EXPORT_MAX_ENTRIES) {
    const oldest = preparedExports.keys().next().value;
    if (!oldest) {
      return;
    }
    deletePreparedExport(oldest);
  }
}

function pruneUserPreparedExports(userId: string) {
  const userEntries = [...preparedExports.entries()].filter(
    ([, prepared]) => prepared.userId === userId
  );
  while (userEntries.length >= INVENTORY_EXPORT_MAX_ENTRIES_PER_USER) {
    const oldest = userEntries.shift()?.[0];
    if (!oldest) {
      return;
    }
    deletePreparedExport(oldest);
  }
}

export function storeInventoryAtExport(
  xml: string,
  userId: string,
  date: string
): { id: string; secret: string } {
  prunePreparedExports();
  pruneUserPreparedExports(userId);
  const id = globalThis.crypto.randomUUID();
  const secret = globalThis.crypto.randomUUID();
  const timer = setTimeout(() => {
    preparedExports.delete(id);
  }, INVENTORY_EXPORT_TTL_MS);
  timer.unref?.();
  preparedExports.set(id, {
    date,
    expiresAt: Date.now() + INVENTORY_EXPORT_TTL_MS,
    secret,
    timer,
    userId,
    xml,
  });
  return { id, secret };
}

export function getInventoryAtExport(
  id: string | undefined,
  userId: string,
  date: string,
  secret: string | undefined
): string | null {
  prunePreparedExports();
  if (!(id && secret)) {
    return null;
  }
  const prepared = preparedExports.get(id);
  if (
    !prepared ||
    prepared.userId !== userId ||
    prepared.date !== date ||
    prepared.secret !== secret
  ) {
    return null;
  }
  return prepared.xml;
}

export function resetInventoryAtExportStore() {
  for (const id of preparedExports.keys()) {
    deletePreparedExport(id);
  }
}
