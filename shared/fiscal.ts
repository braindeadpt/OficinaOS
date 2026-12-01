export const FISCAL_REGIONS = {
  ACORES: { label: "Açores", normalRatePercent: 16, taxName: "IVA16" },
  CONTINENTE: { label: "Continente", normalRatePercent: 23, taxName: "IVA23" },
  MADEIRA: { label: "Madeira", normalRatePercent: 22, taxName: "IVA22" },
} as const;

export type FiscalRegionCode = keyof typeof FISCAL_REGIONS;

export const DEFAULT_FISCAL_REGION: FiscalRegionCode = "CONTINENTE";
export const MARGIN_EXEMPTION_CODE = "M13";
export const MARGIN_EXEMPTION_MENTION =
  "Regime da margem de lucro – Bens em segunda mão";
export const ZERO_RATED_TAX_NAME = "IVA0";
/** O imposto de 0 % escolhe-se pelo VALOR na lista da conta; estes nomes
 * têm preferência porque são os que as contas InvoiceXpress trazem de
 * origem («Isento») ou os que a documentação fiscal portuguesa usa. */
export const ZERO_RATED_TAX_PREFERRED_NAMES = ["Isento", "IVA0"] as const;

const REGION_VALUES = new Set<string>(Object.keys(FISCAL_REGIONS));
const SIMPLE_IVA_NAME_RE = /^IVA\d+$/i;

export function resolveFiscalRegion(value: unknown): FiscalRegionCode {
  const normalized = String(value ?? "").toUpperCase();
  return REGION_VALUES.has(normalized)
    ? (normalized as FiscalRegionCode)
    : DEFAULT_FISCAL_REGION;
}

/**
 * O imposto esperado é o da região fiscal. Um nome livremente configurado
 * que não siga o formato IVAxx é respeitado para contas já adaptadas; os
 * nomes simples IVA23/IVA22/IVA16 são sempre derivados da região para que
 * mudar a região nunca fature com a taxa errada.
 */
export function expectedInvoicingTaxName(
  regionValue: unknown,
  configuredTaxName?: string | null
): string {
  const region = resolveFiscalRegion(regionValue);
  const configured = configuredTaxName?.trim() ?? "";
  if (configured && !SIMPLE_IVA_NAME_RE.test(configured)) {
    return configured;
  }
  return FISCAL_REGIONS[region].taxName;
}

export function normalVatRatePercent(regionValue: unknown): number {
  return FISCAL_REGIONS[resolveFiscalRegion(regionValue)].normalRatePercent;
}

/** IVA da margem em cêntimos: margem × taxa ÷ (100 + taxa). Margem negativa → 0. */
export function marginVatCents(
  marginCentsInput: number,
  ratePercent: number
): number {
  const marginCents = Math.trunc(marginCentsInput);
  if (marginCents <= 0) {
    return 0;
  }
  return Math.round((marginCents * ratePercent) / (100 + ratePercent));
}
