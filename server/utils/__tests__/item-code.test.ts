import { afterEach, describe, expect, it, vi } from "vitest";
import {
  generateUniquePartCode,
  generateUniqueServiceCode,
  retryGeneratedCodeCollision,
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

  it("retries with a new generated code when the insert loses the unique race", async () => {
    vi.spyOn(Math, "random").mockReturnValueOnce(0.1).mockReturnValueOnce(0.2);
    const prisma = prismaMock(0);
    const codes: string[] = [];

    await expect(
      retryGeneratedCodeCollision(async () => {
        const code = await generateUniquePartCode(prisma);
        codes.push(code);
        if (codes.length === 1) {
          throw Object.assign(new Error("unique race"), {
            code: "P2002",
            meta: { target: ["code"] },
          });
        }
        return code;
      })
    ).resolves.toBe("P-200000000");
    expect(codes).toEqual(["P-100000000", "P-200000000"]);
  });

  it("recognizes the driver-adapter constraint index shape", async () => {
    let attempts = 0;

    await expect(
      retryGeneratedCodeCollision(() => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(
            Object.assign(new Error("unique race"), {
              code: "P2002",
              meta: {
                driverAdapterError: {
                  cause: {
                    constraint: { index: "parts_catalog_code_key" },
                  },
                },
              },
            })
          );
        }
        return Promise.resolve("retried");
      })
    ).resolves.toBe("retried");
    expect(attempts).toBe(2);
  });

  it("does not retry unique violations outside the generated code", async () => {
    let attempts = 0;

    await expect(
      retryGeneratedCodeCollision(() => {
        attempts += 1;
        return Promise.reject(
          Object.assign(new Error("duplicate document"), {
            code: "P2002",
            meta: { target: ["documentNumber"] },
          })
        );
      })
    ).rejects.toMatchObject({ code: "P2002" });
    expect(attempts).toBe(1);
  });
});
