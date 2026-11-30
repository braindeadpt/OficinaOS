import { INACTIVE_STATUSES } from "@shared/constants/job-statuses";
import { issuingKeys } from "./issuing-claims.js";

export function assertJobMutable(job: {
  status: string;
}): { error: "JOB_IN_TERMINAL_STATUS" } | null {
  if ((INACTIVE_STATUSES as string[]).includes(job.status)) {
    return { error: "JOB_IN_TERMINAL_STATUS" as const };
  }
  return null;
}

/**
 * T6 — reparação faturada fica bloqueada para alterações financeiras:
 * depois de emitido o documento fiscal, juntar/alterar/retirar serviços
 * ou peças (e mexer em preços/descontos/pagamentos) tornaria a contabilidade
 * divergente do documento — a correção fiscal é nota de crédito (FX4).
 * Notas, fotos, estado e mensagens não passam por aqui.
 */
export function isJobInvoiceLocked(job: {
  id?: string;
  invoiceDocId?: string | null;
  invoiceIssuingAt?: Date | null;
}): boolean {
  if (job.invoiceDocId) {
    return true;
  }
  // Emissão viva NESTE processo: sempre bloqueado.
  if (job.id && issuingKeys.has(`job:${job.id}`)) {
    return true;
  }
  // Marca sem documento = emissão encalhada por crash. NÃO expira por
  // tempo: a ambiguidade resolve-se no provider na próxima tentativa de
  // mutação/faturação (resettleJobIssuanceLock) — adota o documento se
  // ele existir, limpa a marca se não existir.
  return Boolean(job.invoiceIssuingAt);
}

export function assertJobFinanciallyMutable(job: {
  invoiceDocId?: string | null;
  invoiceIssuingAt?: Date | null;
}): { error: "JOB_INVOICED" } | null {
  if (isJobInvoiceLocked(job)) {
    return { error: "JOB_INVOICED" as const };
  }
  return null;
}
