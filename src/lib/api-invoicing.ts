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
  docType: "FS" | "FR",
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
