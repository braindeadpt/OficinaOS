let invoicingConfigLockTail: Promise<void> = Promise.resolve();

/** Mutex local do processo (a app corre numa única instância) que ordena
 * alterações da configuração de faturação com o início de escritas fiscais. */
export async function acquireInvoicingConfigLock(): Promise<() => void> {
  const previous = invoicingConfigLockTail;
  let release!: () => void;
  invoicingConfigLockTail = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  return release;
}

export async function withInvoicingConfigLock<T>(
  operation: () => Promise<T>
): Promise<T> {
  const release = await acquireInvoicingConfigLock();
  try {
    return await operation();
  } finally {
    release();
  }
}
