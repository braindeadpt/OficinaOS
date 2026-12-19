import { describe, expect, it } from "vitest";
import {
  computeCollectibleBalanceDueCents,
  computeReceiptMoney,
  confirmedCreditedCents,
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

describe("computeReceiptMoney", () => {
  it("matches the collectible formula with discount and credit notes", () => {
    const money = computeReceiptMoney({
      creditNotes: [{ creditTotalCents: 2000, status: "issued" }],
      depositAmount: 10,
      invoiceDiscountCents: 1500,
      partsTotal: 100,
      paymentsTotal: 20,
      repairsTotal: 50,
    });
    // 150 − 15 − 20 − 10 − 20 = 85
    expect(money.displayCost).toBe(150);
    expect(money.deposit).toBe(10);
    expect(money.paidWithDeposit).toBe(30);
    expect(money.balanceDue).toBe(85);
  });

  it("falls back to estimatedCost when there are no line items", () => {
    const money = computeReceiptMoney({
      depositAmount: 20,
      estimatedCost: 200,
      invoiceDiscountCents: 0,
      partsTotal: 0,
      paymentsTotal: 0,
      repairsTotal: 0,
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

  it("matches computeJobBalance on estimatedCost + discount + credit notes", () => {
    const receipt = computeReceiptMoney({
      creditNotes: [{ creditTotalCents: 2000, status: "issued" }],
      depositAmount: 20,
      estimatedCost: 200,
      invoiceDiscountCents: 1500,
      partsTotal: 0,
      paymentsTotal: 10,
      repairsTotal: 0,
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
      depositAmount: 0,
      estimatedCost: 999,
      invoiceDiscountCents: 0,
      partsTotal: 40,
      paymentsTotal: 10,
      repairsTotal: 60,
    });
    const job = computeJobBalance({
      creditNotes: [{ creditTotalCents: 500, status: "issued" }],
      depositAmount: null,
      estimatedCost: { toNumber: () => 999 },
      invoiceDiscountCents: 0,
      payments: [{ amount: { toNumber: () => 10 } }],
      partsUsed: [{ totalCost: { toNumber: () => 40 } }],
      repairs: [{ price: { toNumber: () => 60 } }],
    });
    // Lines win over estimatedCost: 100 − 5 − 10 = 85
    expect(receipt.displayCost).toBe(100);
    expect(receipt.balanceDue).toBe(85);
    expect(job.balanceDue).toBe(receipt.balanceDue);
  });
});
