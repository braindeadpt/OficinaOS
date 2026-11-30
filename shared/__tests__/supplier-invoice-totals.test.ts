import { describe, expect, it } from "vitest";
import {
  calculateSupplierInvoiceLine,
  reconcileSupplierInvoice,
} from "../supplier-invoice-totals";

const expected23 = [{ base: 20, rate: 23, region: "PT", tax: 4.6 }];

describe("supplier invoice totals", () => {
  it("calcula desconto, base, IVA e custo unitário efetivo", () => {
    expect(
      calculateSupplierInvoiceLine({
        discountPercent: 10,
        isShipping: false,
        quantity: 2,
        unitCost: 10,
        vatRate: 23,
      })
    ).toMatchObject({
      effectiveUnitCost: 9,
      lineGross: 22.14,
      lineNet: 18,
      lineTax: 4.14,
    });
  });

  it("confere dentro da tolerância de 1 cêntimo por taxa", () => {
    const result = reconcileSupplierInvoice(
      [
        {
          discountPercent: 0,
          isShipping: false,
          quantity: 2,
          unitCost: 10.005,
          vatRate: 23,
        },
      ],
      [{ base: 20.02, rate: 23, region: "PT", tax: 4.6 }],
      24.62
    );
    expect(result.matches).toBe(true);
  });

  it("não confirma quando a soma difere do QR e expõe a diferença por taxa", () => {
    const result = reconcileSupplierInvoice(
      [
        {
          discountPercent: 0,
          isShipping: false,
          quantity: 2,
          unitCost: 9,
          vatRate: 23,
        },
      ],
      expected23,
      24.6
    );
    expect(result.matches).toBe(false);
    expect(result.differences[0]).toMatchObject({
      baseDifference: -2,
      expectedBase: 20,
      expectedTax: 4.6,
      rate: 23,
      taxDifference: -0.46,
    });
  });

  it("portes entram no total conferido mas ficam identificados fora do custo das peças", () => {
    const result = reconcileSupplierInvoice(
      [
        {
          discountPercent: 0,
          isShipping: false,
          quantity: 1,
          unitCost: 10,
          vatRate: 23,
        },
        {
          discountPercent: 0,
          isShipping: true,
          quantity: 1,
          unitCost: 5,
          vatRate: 23,
        },
      ],
      [{ base: 15, rate: 23, region: "PT", tax: 3.45 }],
      18.45
    );
    expect(result.matches).toBe(true);
  });

  it("separa bases e IVA por taxa", () => {
    const result = reconcileSupplierInvoice(
      [
        {
          discountPercent: 0,
          isShipping: false,
          quantity: 1,
          unitCost: 10,
          vatRate: 6,
        },
        {
          discountPercent: 0,
          isShipping: false,
          quantity: 1,
          unitCost: 20,
          vatRate: 23,
        },
      ],
      [
        { base: 10, rate: 6, region: "PT", tax: 0.6 },
        { base: 20, rate: 23, region: "PT", tax: 4.6 },
      ],
      35.2
    );
    expect(result.matches).toBe(true);
    expect(result.differences.map((difference) => difference.rate)).toEqual([
      6, 23,
    ]);
  });
  it("inclui não sujeito (L) na taxa zero e imposto do selo (M) no total", () => {
    const lines = [
      {
        discountPercent: 0,
        isShipping: false,
        quantity: 1,
        unitCost: 10,
        vatRate: 23,
      },
      {
        discountPercent: 0,
        isShipping: false,
        quantity: 1,
        unitCost: 100,
        vatRate: 0,
      },
    ];
    const expected = [{ base: 10, rate: 23, region: "PT", tax: 2.3 }];
    const result = reconcileSupplierInvoice(lines, expected, 137.3, {
      notSubjectAmount: 100,
      stampTax: 25,
    });
    expect(result.matches).toBe(true);
    expect(reconcileSupplierInvoice(lines, expected, 137.3).matches).toBe(
      false
    );
  });
});
