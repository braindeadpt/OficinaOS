export interface SupplierInvoiceVatRegion {
  exemptBase: number;
  intermediateBase: number;
  intermediateTax: number;
  reducedBase: number;
  reducedTax: number;
  region: string;
  standardBase: number;
  standardTax: number;
}

export interface SupplierInvoiceVatRateTotal {
  base: number;
  rate: number;
  region: string;
  tax: number;
}

export interface SupplierInvoiceQr {
  atcud: string;
  buyerCountry: string;
  buyerTaxId: string;
  certificateNumber: string;
  documentDate: string;
  documentNumber: string;
  documentType: string;
  hash: string;
  issuerTaxId: string;
  notSubjectAmount: number;
  otherInformation: string | null;
  raw: string;
  regions: SupplierInvoiceVatRegion[];
  stampTax: number;
  status: string;
  totalDocument: number;
  totalTax: number;
  vatRateTotals: SupplierInvoiceVatRateTotal[];
  withholdingTax: number;
}

export class SupplierInvoiceQrParseError extends Error {
  readonly missingFields: string[];

  constructor(missingFields: string[]) {
    super(`QR da AT inválido: faltam ${missingFields.join(", ")}`);
    this.name = "SupplierInvoiceQrParseError";
    this.missingFields = missingFields;
  }
}

const REQUIRED_FIELDS = [
  "A",
  "B",
  "C",
  "D",
  "E",
  "F",
  "G",
  "H",
  "I1",
  "N",
  "O",
  "Q",
  "R",
];

const FIELD_RE = /^([A-Z]\d?):(.*)$/;
const DATE_RE = /^(\d{4})(\d{2})(\d{2})$/;

function money(fields: Map<string, string>, key: string): number {
  const value = fields.get(key);
  if (value === undefined) {
    return 0;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function dateIso(value: string): string {
  const match = DATE_RE.exec(value);
  if (!match) {
    return value;
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function regionFrom(fields: Map<string, string>, prefix: "I" | "J" | "K") {
  const region = fields.get(`${prefix}1`);
  if (!region) {
    return null;
  }
  return {
    exemptBase: money(fields, `${prefix}2`),
    intermediateBase: money(fields, `${prefix}5`),
    intermediateTax: money(fields, `${prefix}6`),
    reducedBase: money(fields, `${prefix}3`),
    reducedTax: money(fields, `${prefix}4`),
    region,
    standardBase: money(fields, `${prefix}7`),
    standardTax: money(fields, `${prefix}8`),
  } satisfies SupplierInvoiceVatRegion;
}

const PT_RATES: Record<
  string,
  { reduced: number; intermediate: number; standard: number }
> = {
  PT: { intermediate: 13, reduced: 6, standard: 23 },
  "PT-AC": { intermediate: 9, reduced: 4, standard: 18 },
  "PT-MA": { intermediate: 12, reduced: 5, standard: 22 },
};

function applicablePtRates(region: string, documentDate?: string) {
  const rates = PT_RATES[region];
  if (!rates) {
    return rates;
  }
  if (region === "PT-AC" && documentDate && documentDate >= "2021-07-01") {
    return { ...rates, standard: 16 };
  }
  if (region === "PT-MA" && documentDate && documentDate >= "2024-10-01") {
    return { ...rates, reduced: 4 };
  }
  return rates;
}

function inferredRate(
  region: string,
  kind: "reduced" | "intermediate" | "standard",
  base: number,
  tax: number,
  documentDate?: string
): number {
  const current = applicablePtRates(region, documentDate)?.[kind];
  if (current !== undefined) {
    const historical = PT_RATES[region]?.[kind];
    const candidates = [current];
    if (historical !== undefined && historical !== current) {
      candidates.push(historical);
    }
    if (base > 0) {
      // Uma NC pode corrigir uma fatura anterior à mudança de taxa. Compara os
      // cêntimos arredondados do imposto; se ambas couberem, ganha a taxa da data.
      const taxCents = Math.round(tax * 100);
      const matches = candidates.filter(
        (rate) =>
          Math.abs(Math.round(((base * rate) / 100) * 100) - taxCents) <= 1
      );
      if (matches.length === 1) {
        return matches[0];
      }
    }
    return current;
  }
  if (base > 0) {
    return Math.round((tax / base) * 10_000) / 100;
  }
  return 0;
}

function appendRate(
  totals: SupplierInvoiceVatRateTotal[],
  region: string,
  rate: number,
  base: number,
  tax: number
) {
  if (base === 0 && tax === 0) {
    return;
  }
  const existing = totals.find(
    (item) => item.region === region && Math.abs(item.rate - rate) < 0.005
  );
  if (existing) {
    existing.base = Math.round((existing.base + base) * 100) / 100;
    existing.tax = Math.round((existing.tax + tax) * 100) / 100;
    return;
  }
  totals.push({ base, rate, region, tax });
}

export function vatRateTotals(
  regions: SupplierInvoiceVatRegion[],
  documentDate?: string
): SupplierInvoiceVatRateTotal[] {
  const totals: SupplierInvoiceVatRateTotal[] = [];
  for (const region of regions) {
    appendRate(totals, region.region, 0, region.exemptBase, 0);
    appendRate(
      totals,
      region.region,
      inferredRate(
        region.region,
        "reduced",
        region.reducedBase,
        region.reducedTax,
        documentDate
      ),
      region.reducedBase,
      region.reducedTax
    );
    appendRate(
      totals,
      region.region,
      inferredRate(
        region.region,
        "intermediate",
        region.intermediateBase,
        region.intermediateTax,
        documentDate
      ),
      region.intermediateBase,
      region.intermediateTax
    );
    appendRate(
      totals,
      region.region,
      inferredRate(
        region.region,
        "standard",
        region.standardBase,
        region.standardTax,
        documentDate
      ),
      region.standardBase,
      region.standardTax
    );
  }
  return totals;
}

/** Parser determinístico do QR obrigatório da AT (Portaria n.º 195/2020). */
export function parseSupplierInvoiceQr(raw: string): SupplierInvoiceQr {
  const normalized = raw.trim().replace(/[\r\n]+/g, "");
  const fields = new Map<string, string>();
  for (const token of normalized.split("*")) {
    const match = FIELD_RE.exec(token);
    if (!match) {
      continue;
    }
    // A especificação proíbe repetir códigos; o primeiro valor ganha para que
    // uma colagem acidental de dois QR não mude silenciosamente o documento.
    if (!fields.has(match[1])) {
      fields.set(match[1], match[2]);
    }
  }
  const missing = REQUIRED_FIELDS.filter((field) => !fields.get(field));
  if (missing.length > 0) {
    throw new SupplierInvoiceQrParseError(missing);
  }
  const regions = (["I", "J", "K"] as const)
    .map((prefix) => regionFrom(fields, prefix))
    .filter((region): region is SupplierInvoiceVatRegion => region !== null);
  return {
    atcud: fields.get("H") ?? "",
    buyerCountry: fields.get("C") ?? "",
    buyerTaxId: fields.get("B") ?? "",
    certificateNumber: fields.get("R") ?? "",
    documentDate: dateIso(fields.get("F") ?? ""),
    documentNumber: fields.get("G") ?? "",
    documentType: fields.get("D") ?? "",
    hash: fields.get("Q") ?? "",
    issuerTaxId: fields.get("A") ?? "",
    notSubjectAmount: money(fields, "L"),
    otherInformation: fields.get("S") ?? null,
    raw: normalized,
    regions,
    stampTax: money(fields, "M"),
    status: fields.get("E") ?? "",
    totalDocument: money(fields, "O"),
    totalTax: money(fields, "N"),
    vatRateTotals: vatRateTotals(regions, dateIso(fields.get("F") ?? "")),
    withholdingTax: money(fields, "P"),
  };
}

export const ACCEPTED_SUPPLIER_DOCUMENT_TYPES = ["FT", "FR", "FS", "NC"];

export function validateSupplierInvoiceHeader(
  qr: Pick<SupplierInvoiceQr, "buyerTaxId" | "documentType" | "status">,
  shopTaxId: string | null | undefined
): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!ACCEPTED_SUPPLIER_DOCUMENT_TYPES.includes(qr.documentType)) {
    errors.push("unsupported_document_type");
  }
  if (qr.status === "A") {
    errors.push("cancelled_document");
  }
  const normalize = (value: string | null | undefined) =>
    (value ?? "").replace(/\D/g, "");
  if (
    shopTaxId &&
    normalize(shopTaxId) &&
    normalize(qr.buyerTaxId) &&
    normalize(qr.buyerTaxId) !== normalize(shopTaxId)
  ) {
    warnings.push("buyer_tax_id_mismatch");
  }
  return { errors, warnings };
}
