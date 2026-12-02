import type { PrismaClient } from "@generated/client";
import { describe, expect, it, vi } from "vitest";
import {
  addLaborContribution,
  buildMarginDetails,
  jobMargin,
  saleMargin,
} from "../margin.service.js";

function mockMarginPrisma() {
  return {
    shopSettings: {
      findUnique: vi.fn().mockResolvedValue({ invoicingTaxName: "IVA23" }),
    },
  } as unknown as PrismaClient;
}

async function jobAndSaleMargins(document: {
  invoiceDocId?: string;
  invoiceNumber?: string;
  invoiceTaxRate?: number | null;
}) {
  const prisma = mockMarginPrisma();
  const job = await jobMargin(prisma, {
    ...document,
    partsUsed: [{ quantity: 1, totalCost: 30, unitCostAtUse: 20 }],
    repairs: [{ price: 93 }],
  });
  const sale = await saleMargin(prisma, {
    ...document,
    items: [{ lineTotal: 123, quantity: 1, unitCostAtUse: 20 }],
  });
  return [job, sale];
}

describe("margin details", () => {
  it("calculates margin net of VAT only when every line has frozen cost", () => {
    const margin = buildMarginDetails({
      lines: [{ quantity: 2, unitCostAtUse: 8.8 }],
      revenueGross: 30.75,
      taxRate: 23,
    });
    expect(margin.revenueNet).toBe(25);
    expect(margin.amount).toBe(7.4);
    expect(margin.complete).toBe(true);
  });

  it("marks margin incomplete with coverage when a cost is missing", () => {
    const margin = buildMarginDetails({
      lines: [
        { quantity: 1, unitCostAtUse: 10 },
        { quantity: 1, unitCostAtUse: null },
        { quantity: 1, unitCostAtUse: 5 },
      ],
      revenueGross: 123,
      taxRate: 23,
    });
    expect(margin.amount).toBeNull();
    expect(margin.complete).toBe(false);
    expect(margin.coverage).toEqual({ known: 2, total: 3 });
  });

  it("distinguishes missing hourly cost from a computable contribution", () => {
    const margin = buildMarginDetails({
      lines: [{ quantity: 1, unitCostAtUse: 10 }],
      revenueGross: 61.5,
      taxRate: 23,
    });
    const missing = addLaborContribution(margin, {
      hourlyCost: null,
      hours: 1,
    });
    expect(missing.labor.status).toBe("missing_hourly_cost");
    expect(missing.labor.contribution).toBeNull();
  });

  it("computes contribution with labor time and reports missing time", () => {
    const margin = buildMarginDetails({
      lines: [{ quantity: 1, unitCostAtUse: 10 }],
      revenueGross: 61.5,
      taxRate: 23,
    });
    const complete = addLaborContribution(margin, {
      hourlyCost: 20,
      hours: 1.5,
    });
    expect(complete.labor.cost).toBe(30);
    expect(complete.labor.contribution).toBe(10);
    const missing = addLaborContribution(margin, {
      hourlyCost: 20,
      hours: null,
    });
    expect(missing.labor.status).toBe("missing_time");
    expect(missing.labor.contribution).toBeNull();
  });
});

describe("taxa do documento na margem (#251)", () => {
  it("sem fatura emitida usa a taxa da loja", async () => {
    for (const margin of await jobAndSaleMargins({ invoiceTaxRate: null })) {
      expect(margin.taxRate).toBe(23);
      expect(margin.revenueNet).toBe(100);
      expect(margin.amount).toBe(80);
      expect(margin.complete).toBe(true);
      expect(margin.incompleteReason).toBeNull();
    }
  });

  it("fatura com taxa apurável usa a taxa congelada", async () => {
    for (const margin of await jobAndSaleMargins({
      invoiceDocId: "doc-1",
      invoiceTaxRate: 0,
    })) {
      expect(margin.taxRate).toBe(0);
      expect(margin.revenueNet).toBe(123);
      expect(margin.amount).toBe(103);
      expect(margin.complete).toBe(true);
      expect(margin.incompleteReason).toBeNull();
    }
  });

  it.each([
    { invoiceDocId: "doc-1" },
    { invoiceNumber: "FR 2026/1" },
  ])("fatura emitida sem taxa apurável fica fora da margem — %o", async (document) => {
    for (const margin of await jobAndSaleMargins({
      ...document,
      invoiceTaxRate: null,
    })) {
      expect(margin.amount).toBeNull();
      expect(margin.complete).toBe(false);
      expect(margin.coverage).toEqual({ known: 1, total: 1 });
      expect(margin.incompleteReason).toBe("unknown_document_tax_rate");
      expect(margin.revenueNet).toBeNull();
      expect(margin.taxRate).toBeNull();
    }
  });
});
