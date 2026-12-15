import {
  type InvoicingConfigStaleField,
  parseInvoicingConfigStaleFields,
} from "@shared/invoicing-config-stale";

type Translate = (key: string, opts?: Record<string, unknown>) => string;

const FIELD_MESSAGE_KEYS: Record<InvoicingConfigStaleField, string> = {
  documentSet: "invoicing.config_stale_document_set",
  paymentMethod: "invoicing.config_stale_payment_method",
  tax: "invoicing.config_stale_tax",
};

function errorCode(err: unknown): string | null {
  const direct = (err as { code?: unknown } | null)?.code;
  if (typeof direct === "string") {
    return direct;
  }
  const nested = (err as { response?: { data?: { code?: unknown } } } | null)
    ?.response?.data?.code;
  return typeof nested === "string" ? nested : null;
}

function staleFieldsFromDetails(details: unknown): InvoicingConfigStaleField[] {
  const fields = (details as { fields?: unknown } | null)?.fields;
  const direct = parseInvoicingConfigStaleFields(fields);
  if (direct) {
    return direct;
  }
  const objectFields = Array.isArray(fields)
    ? fields.map((field) => (field as { field?: unknown } | null)?.field)
    : null;
  return parseInvoicingConfigStaleFields(objectFields) ?? [];
}

/** Campos inequívocos devolvidos pela Cloud. Um código certo com details
 * malformados não chega para acusar configuração desatualizada. */
export function extractInvoicingConfigStaleFields(
  err: unknown
): InvoicingConfigStaleField[] {
  if (errorCode(err) !== "INVOICING_CONFIG_STALE") {
    return [];
  }
  const direct = staleFieldsFromDetails(
    (err as { details?: unknown } | null)?.details
  );
  if (direct.length > 0) {
    return direct;
  }
  return staleFieldsFromDetails(
    (err as { response?: { data?: { details?: unknown } } } | null)?.response
      ?.data?.details
  );
}

export function invoicingConfigStaleMessage(
  fields: InvoicingConfigStaleField[],
  t: Translate
): string {
  return [
    t("invoicing.config_stale_title"),
    ...fields.map((field) => t(FIELD_MESSAGE_KEYS[field])),
    t("invoicing.config_stale_retry"),
  ].join(" ");
}

export function invoicingConfigStaleErrorMessage(
  err: unknown,
  t: Translate
): string | null {
  const fields = extractInvoicingConfigStaleFields(err);
  return fields.length > 0 ? invoicingConfigStaleMessage(fields, t) : null;
}
