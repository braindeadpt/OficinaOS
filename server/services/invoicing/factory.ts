import { createCloudInvoicingProvider } from "./cloud.provider.js";
import type { InvoicingProvider } from "./provider.js";

export interface InvoicingProviderConfig {
  apiUrl: string;
  token: string;
}

export function getInvoicingProvider(
  config: InvoicingProviderConfig
): InvoicingProvider {
  return createCloudInvoicingProvider({
    apiUrl: config.apiUrl,
    token: config.token,
  });
}
