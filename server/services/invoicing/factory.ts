import { AppError } from "@shared/errors/app-error.js";
import { createInvoiceXpressProvider } from "./invoicexpress.provider.js";
import type { InvoicingProvider } from "./provider.js";

export interface InvoicingProviderConfig {
  account: string;
  apiKey: string;
  provider?: string | null;
}

export function getInvoicingProvider(
  config: InvoicingProviderConfig
): InvoicingProvider {
  const provider = config.provider?.trim() || "invoicexpress";
  if (provider !== "invoicexpress") {
    throw new AppError("INVOICING_NOT_CONFIGURED", {
      detail: `Fornecedor de faturação não suportado: ${provider}`,
      provider,
    });
  }
  return createInvoiceXpressProvider({
    account: config.account,
    apiKey: config.apiKey,
  });
}
