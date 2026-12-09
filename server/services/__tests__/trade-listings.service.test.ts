import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadEnv } from "../../config/env.js";
import { encryptSecret } from "../../lib/crypto.js";
import {
  createTradeListing,
  getTradeListingPrefill,
  getTradeListingState,
  renderJobPhotoForTrade,
} from "../trade-listings.service.js";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

async function jpegWithMetadata(text: string): Promise<Buffer> {
  return await sharp({
    create: { width: 2, height: 2, channels: 3, background: "#334455" },
  })
    .jpeg()
    .withExif({ IFD0: { ImageDescription: text } })
    .toBuffer();
}
function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(Response.json(body, { status }));
}

function makePrisma({ tradeInStatus = "PURCHASED" } = {}) {
  const settings = {
    id: "default",
    shopLocality: "Lisboa",
    tradeClientId: "client-1",
    tradeTokenEncrypted: encryptSecret("mc_test_token"),
  };
  const job = {
    id: "job-1",
    color: "Preto",
    imei: "123456789012345",
    reportedProblem: "Cliente diz que o ecrã partiu",
    conditionNotes: "Notas internas do cliente",
    customer: {
      address: "Rua Privada 1",
      email: "maria@example.com",
      name: "Maria Cliente",
      notes: "notas privadas",
      phone: "912345678",
      taxId: "123456789",
    },
    device: {
      category: "phone",
      model: "iPhone 13 128GB",
      brand: { name: "Apple" },
    },
    photos: [
      {
        id: "photo-1",
        path: "job-photos/job-1/front.jpg",
        stage: "INTAKE",
        createdAt: new Date(1),
      },
      {
        id: "photo-2",
        path: "job-photos/job-1/back.jpg",
        stage: "INTAKE",
        createdAt: new Date(2),
      },
    ],
  };
  const tradeIn = {
    id: "ti-1",
    color: "Azul",
    condition: "GOOD",
    deviceBrand: "Samsung",
    deviceModel: "Galaxy S22",
    imei: "999999999999999",
    notes: "notas privadas",
    sellerAddress: "Rua Privada 1",
    sellerIdNumber: "123456789",
    status: tradeInStatus,
    storage: "256GB",
    customer: { name: "Maria Cliente", phone: "912345678" },
  };
  const links = new Map<string, Record<string, unknown>>();
  return {
    links,
    jobPhoto: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        job.photos.filter((photo) => where.id.in.includes(photo.id))
      ),
      findFirst: vi.fn(
        async ({ where }: { where: { id: string; jobId: string } }) =>
          job.photos.find(
            (photo) => photo.id === where.id && where.jobId === job.id
          ) ?? null
      ),
    },
    job: {
      findUnique: vi.fn(async () => job),
    },
    tradeIn: {
      findUnique: vi.fn(async () => tradeIn),
    },
    shopSettings: {
      findUnique: vi.fn(async () => settings),
      upsert: vi.fn(async () => settings),
    },
    tradeListingLink: {
      findUnique: vi.fn(({ where }: { where: Record<string, unknown> }) => {
        if (where.externalRef) {
          return links.get(String(where.externalRef)) ?? null;
        }
        const compound = where.sourceType_sourceId as { sourceId: string };
        return (
          Array.from(links.values()).find(
            (link) => link.sourceId === compound.sourceId
          ) ?? null
        );
      }),
      upsert: vi.fn(
        ({
          create,
          update,
          where,
        }: {
          create: Record<string, unknown>;
          update: Record<string, unknown>;
          where: { externalRef: string };
        }) => {
          const existing = links.get(where.externalRef);
          const next = existing
            ? { ...existing, ...update }
            : {
                id: `link-${links.size + 1}`,
                createdAt: new Date(),
                updatedAt: new Date(),
                lastSyncedAt: null,
                ...create,
              };
          links.set(where.externalRef, next);
          return next;
        }
      ),
      update: vi.fn(
        ({
          data,
          where,
        }: {
          data: Record<string, unknown>;
          where: { id: string };
        }) => {
          const key = Array.from(links.keys()).find(
            (candidate) => links.get(candidate)?.id === where.id
          );
          if (!key) {
            throw new Error("missing link");
          }
          const next = { ...links.get(key), ...data };
          links.set(key, next);
          return next;
        }
      ),
    },
  } as never;
}

function mockMe(autoPublish = false) {
  fetchMock.mockImplementationOnce(() =>
    jsonResponse({
      autoPublish,
      city: "Lisboa",
      id: "seller-1",
      name: "Loja Trade",
    })
  );
}

function mockReference() {
  fetchMock.mockImplementationOnce(() =>
    jsonResponse({
      avgCents: 22_000,
      condition: "B",
      maxCents: 30_000,
      medianCents: 21_000,
      minCents: 15_000,
      modelKey: "apple iphone 13",
      samples: 8,
      sellers: 4,
    })
  );
}

function mockCreate() {
  fetchMock.mockImplementationOnce(() =>
    jsonResponse({ id: "lst-1", status: "DRAFT" }, 201)
  );
}

const writeInput = {
  brand: "Apple",
  color: "Preto",
  condition: "B" as const,
  model: "iPhone 13",
  photoIds: [],
  priceCents: 19_000,
  region: "Lisboa",
  tradeSellerId: "seller-1",
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(async () => {
  await fs.rm(path.resolve(loadEnv().UPLOAD_DIR, "job-photos/job-1"), {
    force: true,
    recursive: true,
  });
});

describe("Trade listings — privacy and idempotency", () => {
  it("prefills equipment data, photos and the reference price without customer data", async () => {
    const prisma = makePrisma();
    mockMe();
    mockReference();

    const prefill = await getTradeListingPrefill(prisma, "job", "job-1");

    expect(prefill.account.sellerId).toBe("seller-1");
    expect(prefill.draft).toMatchObject({
      brand: "Apple",
      capacity: "128GB",
      color: "Preto",
      condition: "B",
      model: "iPhone 13",
      region: "Lisboa",
    });
    expect(prefill.photos).toHaveLength(2);
    expect(prefill.reference?.medianCents).toBe(21_000);
    expect(JSON.stringify(prefill)).not.toContain("Maria Cliente");
    expect(JSON.stringify(prefill)).not.toContain("123456789012345");
  });

  it("creates with job:<id> and never sends customer, notes or full IMEI fields", async () => {
    const prisma = makePrisma();
    mockMe();
    mockCreate();

    const result = await createTradeListing(prisma, "job", "job-1", writeInput);

    expect(result.link).toMatchObject({
      externalRef: "job:job-1",
      listingId: "lst-1",
      status: "DRAFT",
    });
    const createCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith("/api/v1/listings")
    );
    expect(createCall).toBeTruthy();
    const payload = JSON.parse(String(createCall?.[1]?.body));
    expect(payload).toMatchObject({
      brand: "Apple",
      condition: "B",
      deviceType: "PHONE",
      externalRef: "job:job-1",
      kind: "DEVICE",
      model: "iPhone 13",
      priceCents: 19_000,
      quantity: 1,
    });
    expect(payload).not.toHaveProperty("description");
    expect(payload).not.toHaveProperty("imeiOrSerial");
    const serializedRequests = JSON.stringify(
      fetchMock.mock.calls.map(
        ([, init]) => (init as RequestInit | undefined)?.body ?? null
      )
    );
    for (const secret of [
      "Maria Cliente",
      "912345678",
      "maria@example.com",
      "123456789",
      "Rua Privada",
      "Notas internas",
      "123456789012345",
      "ecrã partiu",
    ]) {
      expect(serializedRequests).not.toContain(secret);
    }
  });

  it("repeats with the same externalRef so the Trade upsert cannot duplicate the listing", async () => {
    const prisma = makePrisma();
    mockMe();
    mockCreate();
    mockMe();
    mockCreate();

    const first = await createTradeListing(prisma, "job", "job-1", writeInput);
    const second = await createTradeListing(prisma, "job", "job-1", writeInput);

    expect(first.link.listingId).toBe("lst-1");
    expect(second.link.listingId).toBe("lst-1");
    const createCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).endsWith("/api/v1/listings")
    );
    expect(createCalls).toHaveLength(2);
    for (const call of createCalls) {
      expect(JSON.parse(String(call[1]?.body)).externalRef).toBe("job:job-1");
    }
  });

  it("uses tradein:<id> and maps the trade-in condition", async () => {
    const prisma = makePrisma();
    mockMe();
    mockCreate();

    await createTradeListing(prisma, "tradein", "ti-1", {
      ...writeInput,
      brand: "Samsung",
      capacity: "256GB",
      model: "Galaxy S22",
    });

    const createCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith("/api/v1/listings")
    );
    const payload = JSON.parse(String(createCall?.[1]?.body));
    expect(payload.externalRef).toBe("tradein:ti-1");
    expect(payload.condition).toBe("B");
  });

  it("fails clearly when the Trade is down and the retry remains safe", async () => {
    const prisma = makePrisma();
    fetchMock.mockRejectedValueOnce(new Error("down"));

    await expect(
      createTradeListing(prisma, "job", "job-1", writeInput)
    ).rejects.toMatchObject({ code: "TRADE_UNREACHABLE" });

    mockMe();
    mockCreate();
    const retry = await createTradeListing(prisma, "job", "job-1", writeInput);
    expect(retry.link.externalRef).toBe("job:job-1");
  });

  it("refuses writes with extra potentially-personal fields before any Trade call", async () => {
    const { tradeListingWriteSchema } = await import(
      "../trade-listings.service.js"
    );

    const parsed = tradeListingWriteSchema.safeParse({
      ...writeInput,
      customerName: "Maria Cliente",
      imei: "123456789012345",
    });

    expect(parsed.success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uploads only the explicitly selected job photo", async () => {
    const prisma = makePrisma();
    const uploadDir = path.resolve(loadEnv().UPLOAD_DIR);
    const photoPath = path.join(uploadDir, "job-photos/job-1");
    await fs.mkdir(photoPath, { recursive: true });
    await fs.writeFile(
      path.join(photoPath, "front.jpg"),
      await jpegWithMetadata("GPS Rua Privada 1")
    );

    mockMe();
    mockCreate();
    fetchMock.mockImplementationOnce((url) => {
      expect(String(url)).toContain("/photos/sign");
      return jsonResponse({
        headers: { "content-type": "image/webp" },
        photoKey: "pending/lst-1/instance1",
        uploadUrl: "/api/v1/dev-upload/instance1",
      });
    });
    fetchMock.mockImplementationOnce((url, init) => {
      expect(String(url)).toBe(
        "https://trade.oficinaos.app/api/v1/dev-upload/instance1"
      );
      expect(init?.method).toBe("PUT");
      const uploaded = Buffer.from(init?.body as Uint8Array);
      expect(uploaded.includes(Buffer.from("GPS Rua Privada 1"))).toBe(false);
      expect(uploaded.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(uploaded.subarray(8, 12).toString("ascii")).toBe("WEBP");
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    fetchMock.mockImplementationOnce((url) => {
      expect(String(url)).toContain("/photos/instance1/complete");
      return jsonResponse({ id: "photo-remote-1", key: "listings/lst-1/x" });
    });

    await createTradeListing(prisma, "job", "job-1", {
      ...writeInput,
      photoIds: ["photo-1"],
    });

    const signCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes("/photos/sign")
    );
    expect(signCalls).toHaveLength(1);
    const signBody = JSON.parse(String(signCalls[0][1]?.body));
    expect(signBody.contentType).toBe("image/webp");
    expect(signBody.uploadKey).toContain("photo-1");
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("back.jpg");
  });

  it("refuses the write when the linked Trade seller account changed", async () => {
    const prisma = makePrisma();
    fetchMock.mockImplementationOnce(() =>
      jsonResponse({
        autoPublish: false,
        city: "Lisboa",
        id: "seller-2",
        name: "Outra Loja",
      })
    );

    await expect(
      createTradeListing(prisma, "job", "job-1", writeInput)
    ).rejects.toMatchObject({ code: "TRADE_ACCOUNT_CHANGED" });
    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).endsWith("/api/v1/listings")
      )
    ).toBe(false);
  });

  it("renders the exact selected photo preview through the static WebP pipeline", async () => {
    const prisma = makePrisma();
    const uploadDir = path.resolve(loadEnv().UPLOAD_DIR);
    const photoPath = path.join(uploadDir, "job-photos/job-1");
    await fs.mkdir(photoPath, { recursive: true });
    await fs.writeFile(
      path.join(photoPath, "front.jpg"),
      await jpegWithMetadata("PIXELNEEDLE_PRIVADO_123")
    );

    const rendered = await renderJobPhotoForTrade(prisma, "job-1", "photo-1");

    expect(rendered.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(rendered.subarray(8, 12).toString("ascii")).toBe("WEBP");
    expect(rendered.includes(Buffer.from("PIXELNEEDLE_PRIVADO_123"))).toBe(
      false
    );
    expect(rendered.includes(Buffer.from([0xff, 0xd8, 0xff]))).toBe(false);
  });

  it("rejects a sold trade-in before creating a remote listing", async () => {
    const prisma = makePrisma({ tradeInStatus: "SOLD" });
    mockMe();

    await expect(
      createTradeListing(prisma, "tradein", "ti-1", writeInput)
    ).rejects.toMatchObject({ code: "TRADE_IN_NOT_SELLABLE" });
    expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === "POST")
    ).toBe(false);
  });

  it("validates selected photos before creating the remote listing", async () => {
    const prisma = makePrisma();
    mockMe();

    await expect(
      createTradeListing(prisma, "job", "job-1", {
        ...writeInput,
        photoIds: ["missing-photo"],
      })
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(
      fetchMock.mock.calls.some(([, init]) => init?.method === "POST")
    ).toBe(false);
  });

  it("refreshes the listing state from the simulated Trade", async () => {
    const prisma = makePrisma();
    mockMe();
    mockCreate();
    await createTradeListing(prisma, "job", "job-1", writeInput);
    fetchMock.mockImplementationOnce(() =>
      jsonResponse({ items: [{ id: "lst-1", status: "ACTIVE" }] })
    );

    const state = await getTradeListingState(prisma, "job", "job-1");

    expect(state.synced).toBe(true);
    expect(state.link?.status).toBe("ACTIVE");
  });
});
