import { describe, expect, it } from "vitest";
import {
  computeCollectibleBalanceDueCents,
  computeReceiptMoney,
  confirmedCreditedCents,
  eurosToCents,
  sumEurosToCents,
} from "../balance.service.js";
import { computeJobBalance } from "../payment.service.js";

describe("confirmedCreditedCents", () => {
  it("sums only issued credit notes", () => {
    expect(
      confirmedCreditedCents([
        { creditTotalCents: 1000, status: "issued" },
        { creditTotalCents: 500, status: "issuing" },
        { creditTotalCents: 200, status: "failed" },
        { creditTotalCents: 300, status: "issued" },
      ])
    ).toBe(1300);
  });
});

describe("sumEurosToCents", () => {
  it("sums 0.10 + 0.20 as exact 30 cents without float drift", () => {
    expect(sumEurosToCents([0.1, 0.2])).toBe(30);
    expect(eurosToCents(0.1) + eurosToCents(0.2)).toBe(30);
    // Classic float trap — accumulating euros first then converting can drift.
    expect(Math.round((0.1 + 0.2) * 100)).toBe(30);
    expect(sumEurosToCents([0.1, 0.2])).toBe(30);
  });
});

describe("computeReceiptMoney", () => {
  it("matches the collectible formula with discount and credit notes", () => {
    const money = computeReceiptMoney({
      creditNotes: [{ creditTotalCents: 2000, status: "issued" }],
      depositCents: 1000,
      invoiceDiscountCents: 1500,
      partsTotalCents: 10_000,
      paymentsTotalCents: 2000,
      repairsTotalCents: 5000,
    });
    // 150 − 15 − 20 − 10 − 20 = 85
    expect(money.displayCost).toBe(150);
    expect(money.deposit).toBe(10);
    expect(money.paidWithDeposit).toBe(30);
    expect(money.balanceDue).toBe(85);
  });

  it("falls back to estimatedCost when there are no line items", () => {
    const money = computeReceiptMoney({
      depositCents: 2000,
      estimatedCostCents: 20_000,
      invoiceDiscountCents: 0,
      partsTotalCents: 0,
      paymentsTotalCents: 0,
      repairsTotalCents: 0,
    });
    expect(money.displayCost).toBe(200);
    expect(money.balanceDue).toBe(180);
    expect(money.paidWithDeposit).toBe(20);
  });

  it("floors the balance at zero", () => {
    expect(
      computeCollectibleBalanceDueCents({
        creditedCents: 5000,
        depositCents: 0,
        invoiceDiscountCents: 0,
        paidCents: 10_000,
        totalCents: 10_000,
      })
    ).toBe(0);
  });

  it("keeps 0.10 + 0.20 as exact 0.30 balance", () => {
    const money = computeReceiptMoney({
      partsTotalCents: sumEurosToCents([0.1, 0.2]),
      paymentsTotalCents: 0,
      repairsTotalCents: 0,
    });
    expect(money.displayCost).toBe(0.3);
    expect(money.balanceDue).toBe(0.3);
    expect(eurosToCents(money.displayCost)).toBe(30);
  });

  it("matches computeJobBalance on estimatedCost + discount + credit notes", () => {
    const receipt = computeReceiptMoney({
      creditNotes: [{ creditTotalCents: 2000, status: "issued" }],
      depositCents: 2000,
      estimatedCostCents: 20_000,
      invoiceDiscountCents: 1500,
      partsTotalCents: 0,
      paymentsTotalCents: 1000,
      repairsTotalCents: 0,
    });
    const job = computeJobBalance({
      creditNotes: [{ creditTotalCents: 2000, status: "issued" }],
      depositAmount: { toNumber: () => 20 },
      estimatedCost: { toNumber: () => 200 },
      invoiceDiscountCents: 1500,
      payments: [{ amount: { toNumber: () => 10 } }],
      partsUsed: [],
      repairs: [],
    });
    // 200 − 15 − 20 − 20 − 10 = 135
    expect(receipt.balanceDue).toBe(135);
    expect(job.balanceDue).toBe(receipt.balanceDue);
    expect(job.paidTotal).toBe(10);
  });

  it("matches computeJobBalance when line items are present", () => {
    const receipt = computeReceiptMoney({
      creditNotes: [{ creditTotalCents: 500, status: "issued" }],
      depositCents: 0,
      estimatedCostCents: 99_900,
      invoiceDiscountCents: 0,
      partsTotalCents: 4000,
      paymentsTotalCents: 1000,
      repairsTotalCents: 6000,
    });
    const job = computeJobBalance({
      creditNotes: [{ creditTotalCents: 500, status: "issued" }],
      depositAmount: { toNumber: () => 0 },
      estimatedCost: { toNumber: () => 999 },
      invoiceDiscountCents: 0,
      payments: [{ amount: { toNumber: () => 10 } }],
      partsUsed: [{ totalCost: { toNumber: () => 40 } }],
      repairs: [{ price: { toNumber: () => 60 } }],
    });
    expect(job.balanceDue).toBe(receipt.balanceDue);
    expect(job.paidTotal).toBe(10);
  });

  it("sums 0.10 + 0.20 line items to exact 30 cents via computeJobBalance", () => {
    const job = computeJobBalance({
      partsUsed: [
        { totalCost: { toNumber: () => 0.1 } },
        { totalCost: { toNumber: () => 0.2 } },
      ],
      payments: [],
      repairs: [],
    });
    expect(job.balanceDue).toBe(0.3);
    expect(eurosToCents(job.balanceDue)).toBe(30);
  });
});
