import type { PrismaClient } from "@generated/client";
import type { JobMarginDetails, MarginDetails } from "@shared/types/margin";
import { findShopSettingsUnique } from "../repositories/settings.repository.js";
import { toMoney } from "../utils/time-range.js";

const TAX_RATE_RE = /IVA(\d+)/i;

/** "IVA23" → 23 (percentagem). Nomes desconhecidos usam a taxa continental. */
export function taxRatePercentFromName(
  taxName: string | null | undefined
): number {
  const match = TAX_RATE_RE.exec(taxName ?? "");
  return match ? Number.parseInt(match[1], 10) : 23;
}

interface CostLine {
  quantity: number;
  unitCostAtUse?: number | { toNumber: () => number } | null;
}

function decimalNumber(
  value: number | { toNumber: () => number } | null | undefined
): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === "number" ? value : value.toNumber();
}

function costCoverage(lines: CostLine[]) {
  const withCost = lines.filter(
    (line) => decimalNumber(line.unitCostAtUse) !== null
  );
  const partsCost = toMoney(
    withCost.reduce(
      (sum, line) =>
        sum + (decimalNumber(line.unitCostAtUse) ?? 0) * line.quantity,
      0
    )
  );
  return {
    coverage: { known: withCost.length, total: lines.length },
    complete: withCost.length === lines.length,
    partsCost,
  };
}

export function buildMarginDetails(input: {
  lines: CostLine[];
  revenueGross: number;
  taxRate: number;
}): MarginDetails {
  const revenueNet = toMoney(input.revenueGross / (1 + input.taxRate / 100));
  const coverage = costCoverage(input.lines);
  return {
    amount: coverage.complete ? toMoney(revenueNet - coverage.partsCost) : null,
    complete: coverage.complete,
    coverage: coverage.coverage,
    partsCost: coverage.partsCost,
    revenueNet,
    taxRate: input.taxRate,
  };
}

export function addLaborContribution(
  margin: MarginDetails,
  input: {
    hourlyCost?: number | { toNumber: () => number } | null;
    hours?: number | { toNumber: () => number } | null;
  }
): JobMarginDetails {
  const hours = decimalNumber(input.hours);
  const hourlyCost = decimalNumber(input.hourlyCost);
  const laborCost =
    hours !== null && hourlyCost !== null ? toMoney(hours * hourlyCost) : null;
  const contribution =
    margin.amount !== null && laborCost !== null
      ? toMoney(margin.amount - laborCost)
      : null;
  let status:
    | "complete"
    | "incomplete_margin"
    | "missing_hourly_cost"
    | "missing_time" = "complete";
  if (hours === null) {
    status = "missing_time";
  } else if (hourlyCost === null) {
    status = "missing_hourly_cost";
  } else if (!margin.complete) {
    status = "incomplete_margin";
  }
  return {
    ...margin,
    labor: {
      contribution,
      cost: laborCost,
      hourlyCost,
      hours,
      status,
    },
  };
}

async function defaultTaxRate(prisma: PrismaClient): Promise<number> {
  const settings = await findShopSettingsUnique(prisma);
  return taxRatePercentFromName(settings?.invoicingTaxName);
}

function frozenOrDefaultTaxRate(
  invoiceTaxRate: number | { toNumber: () => number } | null | undefined,
  fallback: number
): number {
  return decimalNumber(invoiceTaxRate) ?? fallback;
}

export async function jobMargin(
  prisma: PrismaClient,
  job: {
    invoiceTaxRate?: number | { toNumber: () => number } | null;
    actualLaborHours?: number | { toNumber: () => number } | null;
    partsUsed: Array<{
      quantity: number;
      totalCost: number | { toNumber: () => number };
      unitCostAtUse?: number | { toNumber: () => number } | null;
    }>;
    repairs: Array<{ price: number | { toNumber: () => number } }>;
    technicianId?: string | null;
  }
): Promise<JobMarginDetails> {
  const fallbackRate = await defaultTaxRate(prisma);
  const taxRate = frozenOrDefaultTaxRate(job.invoiceTaxRate, fallbackRate);
  const technician = job.technicianId
    ? await prisma.user.findUnique({
        select: { laborCostPerHour: true },
        where: { id: job.technicianId },
      })
    : null;
  const revenueGross =
    job.repairs.reduce(
      (sum, repair) => sum + (decimalNumber(repair.price) ?? 0),
      0
    ) +
    job.partsUsed.reduce(
      (sum, part) => sum + (decimalNumber(part.totalCost) ?? 0),
      0
    );
  const margin = buildMarginDetails({
    lines: job.partsUsed,
    revenueGross,
    taxRate,
  });
  return addLaborContribution(margin, {
    hourlyCost: technician?.laborCostPerHour,
    hours: job.actualLaborHours,
  });
}

export async function saleMargin(
  prisma: PrismaClient,
  sale: {
    invoiceTaxRate?: number | { toNumber: () => number } | null;
    items: Array<{
      lineTotal: number | { toNumber: () => number };
      quantity: number;
      unitCostAtUse?: number | { toNumber: () => number } | null;
    }>;
  }
): Promise<MarginDetails> {
  const fallbackRate = await defaultTaxRate(prisma);
  const taxRate = frozenOrDefaultTaxRate(sale.invoiceTaxRate, fallbackRate);
  const revenueGross = sale.items.reduce(
    (sum, item) => sum + (decimalNumber(item.lineTotal) ?? 0),
    0
  );
  return buildMarginDetails({
    lines: sale.items,
    revenueGross,
    taxRate,
  });
}
