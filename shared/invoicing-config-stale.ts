export const INVOICING_CONFIG_STALE_FIELDS = [
  "documentSet",
  "paymentMethod",
  "tax",
] as const;

export type InvoicingConfigStaleField =
  (typeof INVOICING_CONFIG_STALE_FIELDS)[number];

export function isInvoicingConfigStaleField(
  value: unknown
): value is InvoicingConfigStaleField {
  return INVOICING_CONFIG_STALE_FIELDS.includes(
    value as InvoicingConfigStaleField
  );
}

/** Lista fechada do contrato Cloud — uma entrada desconhecida invalida a
 * resposta inteira, porque o aviso depende de nomes de campo inequívocos. */
export function parseInvoicingConfigStaleFields(
  value: unknown
): InvoicingConfigStaleField[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const fields: InvoicingConfigStaleField[] = [];
  for (const entry of value) {
    if (!isInvoicingConfigStaleField(entry)) {
      return null;
    }
    if (!fields.includes(entry)) {
      fields.push(entry);
    }
  }
  return fields;
}
