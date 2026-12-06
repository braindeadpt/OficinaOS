export const INVENTORY_EXPORT_TTL_SECONDS = 300;

const INVENTORY_EXPORT_TTL_MS = INVENTORY_EXPORT_TTL_SECONDS * 1000;
const INVENTORY_EXPORT_MAX_ENTRIES = 100;
const INVENTORY_EXPORT_MAX_ENTRIES_PER_USER = 10;

interface PreparedInventoryExport {
  date: string;
  expiresAt: number;
  sessionId: string;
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
  sessionId: string,
  date: string
): string {
  prunePreparedExports();
  pruneUserPreparedExports(userId);
  const id = globalThis.crypto.randomUUID();
  const timer = setTimeout(() => {
    preparedExports.delete(id);
  }, INVENTORY_EXPORT_TTL_MS);
  timer.unref?.();
  preparedExports.set(id, {
    date,
    expiresAt: Date.now() + INVENTORY_EXPORT_TTL_MS,
    sessionId,
    timer,
    userId,
    xml,
  });
  return id;
}

export function getInventoryAtExport(
  id: string | undefined,
  userId: string,
  sessionId: string,
  date: string
): string | null {
  prunePreparedExports();
  if (!id) {
    return null;
  }
  const prepared = preparedExports.get(id);
  if (
    !prepared ||
    prepared.userId !== userId ||
    prepared.sessionId !== sessionId ||
    prepared.date !== date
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
