import api from "@/lib/api";
import { openPdfBlob } from "@/lib/open-pdf";

export interface IssuedInvoice {
  docId: string;
  docType: "FS" | "FR";
  emailRefused: boolean;
  number: string | null;
  permalink: string | null;
  settled: boolean;
}

export interface InvoiceDiscount {
  value: number;
  valueType: "percentage" | "absolute";
}

export async function fetchInvoicingStatus(): Promise<{
  emailAvailable: boolean;
  enabled: boolean;
  module: boolean;
}> {
  const res = await api.get("/invoicing/status");
  return res.data as {
    emailAvailable: boolean;
    enabled: boolean;
    module: boolean;
  };
}

export async function issueSaleInvoice(saleId: string): Promise<IssuedInvoice> {
  const res = await api.post(`/sales/${saleId}/invoice`, undefined, {
    timeout: 60_000,
  });
  return res.data as IssuedInvoice;
}

export async function issueJobInvoice(
  jobId: string,
  discount?: InvoiceDiscount
): Promise<IssuedInvoice> {
  const res = await api.post(
    `/jobs/${jobId}/invoice`,
    { discount },
    {
      timeout: 60_000,
    }
  );
  return res.data as IssuedInvoice;
}

export interface PendingInvoiceSettlement {
  code: string;
  customerName: string | null;
  docId: string;
  docType: "FS" | "FR";
  entity: "job" | "sale";
  entityId: string;
  invoicedAt: string | null;
  number: string | null;
  outcomeUnknown: boolean;
}

export async function listPendingInvoiceSettlements(): Promise<
  PendingInvoiceSettlement[]
> {
  const res = await api.get("/invoicing/pending-settlements");
  return (res.data as { items: PendingInvoiceSettlement[] }).items;
}

export async function recheckInvoiceSettlement(
  docType: "FS" | "FR",
  docId: string
): Promise<{ pending: boolean; settled: boolean }> {
  const res = await api.post(
    `/invoicing/documents/${docType}/${docId}/settle`,
    undefined,
    { timeout: 90_000 }
  );
  return res.data as { pending: boolean; settled: boolean };
}

export async function sendInvoiceEmail(
  docType: "FS" | "FR",
  docId: string,
  email: string,
  name: string
): Promise<void> {
  await api.post(
    `/invoicing/documents/${docType}/${docId}/email`,
    {
      email,
      name,
    },
    { timeout: 75_000 }
  );
}

/** Abre o PDF inline no visualizador do browser. O pedido passa pelo cliente
 * autenticado da app (inclui Android/WebView); o blob abre sem `<a download>`
 * porque o Chrome bloqueia essa transferência em HTTP de rede local. */
export async function openInvoicePdf(
  docType: "FS" | "FR" | "NC",
  docId: string,
  targetWindow?: Window | null
): Promise<{ opened: boolean; url: string }> {
  const res = await api.get(`/invoicing/documents/${docType}/${docId}/pdf`, {
    responseType: "blob",
    timeout: 45_000,
  });
  const blob = res.data as Blob;
  if (blob.type !== "application/pdf") {
    throw new Error(
      `unexpected invoice PDF media type: ${blob.type || "none"}`
    );
  }
  return openPdfBlob(blob, targetWindow);
}

export interface CreditNoteLineSelection {
  lineIndex: number;
  quantity: number;
}

export interface CreditNote {
  createdAt: string;
  creditDocId: string | null;
  creditDocNumber: string | null;
  creditTotalCents: number;
  id: string;
  lines: { amountCents: number; lineIndex: number; quantity: number }[];
  reason: string;
  reference: string;
  returnStock: boolean;
  status: "failed" | "issued" | "issuing";
}

export async function createSaleCreditNote(
  saleId: string,
  input: {
    lines: CreditNoteLineSelection[];
    reason: string;
    refundMethod?: string;
    returnStock: boolean;
  }
): Promise<CreditNote> {
  const res = await api.post(`/sales/${saleId}/credit-note`, input, {
    timeout: 90_000,
  });
  return res.data as CreditNote;
}

export async function createJobCreditNote(
  jobId: string,
  input: {
    lines: CreditNoteLineSelection[];
    reason: string;
    refundMethod?: string;
    returnStock: boolean;
  }
): Promise<CreditNote> {
  const res = await api.post(`/jobs/${jobId}/credit-note`, input, {
    timeout: 90_000,
  });
  return res.data as CreditNote;
}

export async function listSaleCreditNotes(
  saleId: string
): Promise<CreditNote[]> {
  const res = await api.get(`/sales/${saleId}/credit-notes`);
  return (res.data as { items: CreditNote[] }).items;
}

export async function listJobCreditNotes(jobId: string): Promise<CreditNote[]> {
  const res = await api.get(`/jobs/${jobId}/credit-notes`);
  return (res.data as { items: CreditNote[] }).items;
}

/** Linhas do documento original no serviço de faturação — lidas na hora
 * para o diálogo de seleção da nota de crédito. */
export interface OriginalDocumentLine {
  description?: string | null;
  itemCode?: string | null;
  quantity?: number | string | null;
  taxRateValue?: number | null;
  unitPriceNet?: number | string | null;
}

export interface OriginalDocumentForCredit {
  lines?: OriginalDocumentLine[];
  netTotal?: number | string | null;
  taxTotal?: number | string | null;
}

export async function fetchInvoiceDocument(
  docType: "FS" | "FR" | "FT",
  docId: string
): Promise<OriginalDocumentForCredit> {
  const res = await api.get(`/invoicing/documents/${docType}/${docId}`, {
    timeout: 45_000,
  });
  return (res.data as { document: OriginalDocumentForCredit }).document;
}

/** Lista o que já foi creditado por linha no documento original, segundo o
 * serviço de faturação — o que resta creditar vem daqui, não de contas da app. */
export async function fetchCreditNotesOfDocument(
  docType: "FS" | "FR" | "FT",
  docId: string
): Promise<{ lineIndex: number; quantity: number }[]> {
  const res = await api.get(
    `/invoicing/documents/${docType}/${docId}/credit-notes`,
    {
      timeout: 45_000,
    }
  );
  return (
    res.data as { creditedByLine: { lineIndex: number; quantity: number }[] }
  ).creditedByLine;
}
