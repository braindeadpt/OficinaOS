import { describe, expect, it } from "vitest";
import { addLaborContribution, buildMarginDetails } from "../margin.service.js";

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
