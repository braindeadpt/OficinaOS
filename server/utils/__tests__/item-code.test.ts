import { afterEach, describe, expect, it, vi } from "vitest";
import {
  generateUniquePartCode,
  generateUniqueServiceCode,
} from "../item-code.js";

function prismaMock(collisionCount: number) {
  let lookups = 0;
  const findUnique = vi.fn(() => {
    lookups += 1;
    return Promise.resolve(
      lookups <= collisionCount ? { id: `hit-${lookups}` } : null
    );
  });
  return {
    partsCatalog: { findUnique },
    repairCatalog: { findUnique },
  } as never;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("generated item codes", () => {
  it("retries a colliding generated part code and uses the next free one", async () => {
    vi.spyOn(Math, "random").mockReturnValueOnce(0.1).mockReturnValueOnce(0.2);
    const prisma = prismaMock(1);

    await expect(generateUniquePartCode(prisma)).resolves.toBe("P-200000000");
  });

  it("stops after three generated service-code collisions", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.1);
    const prisma = prismaMock(3);

    await expect(generateUniqueServiceCode(prisma)).rejects.toMatchObject({
      code: "DUPLICATE_PRODUCT_CODE",
    });
  });
});
