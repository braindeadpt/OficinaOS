import { describe, expect, it } from "vitest";
import { createTradeInSchema, updateTradeInSchema } from "../trade-in.schema";

describe("trade-in resale price schema", () => {
  it("accepts only a positive resale price or an empty value", () => {
    expect(updateTradeInSchema.safeParse({ resalePrice: 0 }).success).toBe(
      false
    );
    expect(updateTradeInSchema.safeParse({ resalePrice: null }).success).toBe(
      true
    );
    expect(updateTradeInSchema.safeParse({ resalePrice: 220 }).success).toBe(
      true
    );

    const createInput = {
      color: "preto",
      condition: "GOOD",
      customerId: "customer-1",
      deviceBrand: "Apple",
      deviceModel: "iPhone 12",
      paymentMethod: "CASH",
      purchasePrice: 100,
      resalePrice: 0,
      sellerAddress: "Rua A, 1",
      sellerIdNumber: "12345678",
      sellerIdType: "CC",
    } as const;
    expect(createTradeInSchema.safeParse(createInput).success).toBe(false);
    expect(
      createTradeInSchema.safeParse({ ...createInput, resalePrice: 220 })
        .success
    ).toBe(true);
  });
});
