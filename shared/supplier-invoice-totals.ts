import type { SupplierInvoiceVatRateTotal } from "./supplier-invoice-qr";

export interface SupplierInvoiceLineInput {
  discountPercent: number;
  isShipping: boolean;
  quantity: number;
  unitCost: number;
  vatRate: number;
}

export interface CalculatedSupplierInvoiceLine
  extends SupplierInvoiceLineInput {
  effectiveUnitCost: number;
  lineGross: number;
  lineNet: number;
  lineTax: number;
}

export interface SupplierInvoiceRateDifference {
  actualBase: number;
  actualTax: number;
  baseDifference: number;
  expectedBase: number;
  expectedTax: number;
  rate: number;
  regions: string[];
  taxDifference: number;
}

export interface SupplierInvoiceReconciliation {
  differences: SupplierInvoiceRateDifference[];
  matches: boolean;
  totalActual: number;
  totalDifference: number;
  totalExpected: number;
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function calculateSupplierInvoiceLine<
  T extends SupplierInvoiceLineInput,
>(line: T): T & CalculatedSupplierInvoiceLine {
  const discountFactor = 1 - line.discountPercent / 100;
  const lineNet = roundMoney(line.quantity * line.unitCost * discountFactor);
  const lineTax = roundMoney((lineNet * line.vatRate) / 100);
  return {
    ...line,
    effectiveUnitCost: roundMoney(lineNet / line.quantity),
    lineGross: roundMoney(lineNet + lineTax),
    lineNet,
    lineTax,
  };
}

function rateKey(rate: number): string {
  return rate.toFixed(2);
}

function emptyRate(rate: number): {
  actualBase: number;
  actualTax: number;
  rate: number;
} {
  return { actualBase: 0, actualTax: 0, rate };
}

/** Confere a digitação manual das linhas com os totais fiscais do QR.
 * Portes entram na conferência do documento, mas quem decide se entram no
 * custo médio é o movimento de stock — e não entram. */
export function reconcileSupplierInvoice(
  lines: SupplierInvoiceLineInput[],
  expectedRates: SupplierInvoiceVatRateTotal[],
  expectedTotal: number,
  extras: { notSubjectAmount?: number; stampTax?: number } = {}
): SupplierInvoiceReconciliation {
  const calculated = lines.map(calculateSupplierInvoiceLine);
  const actual = new Map<string, ReturnType<typeof emptyRate>>();
  for (const line of calculated) {
    const key = rateKey(line.vatRate);
    const bucket = actual.get(key) ?? emptyRate(line.vatRate);
    bucket.actualBase = roundMoney(bucket.actualBase + line.lineNet);
    bucket.actualTax = roundMoney(bucket.actualTax + line.lineTax);
    actual.set(key, bucket);
  }

  const rates = new Map<string, SupplierInvoiceVatRateTotal>();
  const fiscalRates = [...expectedRates];
  if ((extras.notSubjectAmount ?? 0) !== 0) {
    fiscalRates.push({
      base: extras.notSubjectAmount ?? 0,
      rate: 0,
      region: expectedRates[0]?.region ?? "PT",
      tax: 0,
    });
  }
  for (const expected of fiscalRates) {
    const key = rateKey(expected.rate);
    const existing = rates.get(key);
    if (existing) {
      existing.base = roundMoney(existing.base + expected.base);
      existing.tax = roundMoney(existing.tax + expected.tax);
      if (!existing.region.includes(expected.region)) {
        existing.region = `${existing.region},${expected.region}`;
      }
    } else {
      rates.set(key, { ...expected });
    }
  }

  const keys = new Set([...rates.keys(), ...actual.keys()]);
  const differences = [...keys]
    .sort((a, b) => Number(a) - Number(b))
    .map((key) => {
      const expected = rates.get(key);
      const seen = actual.get(key) ?? emptyRate(Number(key));
      const expectedBase = expected?.base ?? 0;
      const expectedTax = expected?.tax ?? 0;
      return {
        actualBase: seen.actualBase,
        actualTax: seen.actualTax,
        baseDifference: roundMoney(seen.actualBase - expectedBase),
        expectedBase,
        expectedTax,
        rate: Number(key),
        regions: expected?.region.split(",").filter(Boolean) ?? [],
        taxDifference: roundMoney(seen.actualTax - expectedTax),
      } satisfies SupplierInvoiceRateDifference;
    });

  const totalActual = roundMoney(
    calculated.reduce((sum, line) => sum + line.lineGross, 0) +
      (extras.stampTax ?? 0)
  );
  const totalDifference = roundMoney(totalActual - expectedTotal);
  const matches =
    differences.every(
      (difference) =>
        Math.abs(difference.baseDifference) <= 0.01 &&
        Math.abs(difference.taxDifference) <= 0.01
    ) && Math.abs(totalDifference) <= 0.01;
  return {
    differences,
    matches,
    totalActual,
    totalDifference,
    totalExpected: roundMoney(expectedTotal),
  };
}
