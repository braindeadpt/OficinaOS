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
/** Uma emissão encalhada (crash a meio) expira passados 5 minutos. */
const ISSUING_LOCK_TTL_MS = 5 * 60 * 1000;

export function isJobInvoiceLocked(job: {
  id?: string;
  invoiceDocId?: string | null;
  invoiceIssuingAt?: Date | null;
}): boolean {
  if (job.invoiceDocId) {
    return true;
  }
  // Emissão viva NESTE processo: bloqueia mesmo depois do TTL da marca —
  // o TTL existe só para emissões mortas (crash/restart), não para uma
  // emissão lenta ainda a correr.
  if (job.id && issuingKeys.has(`job:${job.id}`)) {
    return true;
  }
  if (!job.invoiceIssuingAt) {
    return false;
  }
  // Emissão em curso: as linhas já estão congeladas — uma mutação agora
  // faturava valores antigos e ficava bloqueada sem aparecer no documento.
  return Date.now() - job.invoiceIssuingAt.getTime() < ISSUING_LOCK_TTL_MS;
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
