import { describe, expect, it } from "vitest";
import {
  computeCollectibleBalanceDueCents,
  computeReceiptMoney,
  confirmedCreditedCents,
} from "../balance.service.js";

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
});
