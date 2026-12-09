import { isAppError } from "@shared/errors/app-error.js";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { tradeListingsRoutes } from "../routes/trade-listings.js";

const mocks = vi.hoisted(() => ({
  createTradeListing: vi.fn(),
  getTradeListingPrefill: vi.fn(),
  getTradeListingState: vi.fn(),
  renderJobPhotoForTrade: vi.fn(),
}));

vi.mock("../services/trade-listings.service.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../services/trade-listings.service.js")
    >();
  return {
    ...actual,
    createTradeListing: mocks.createTradeListing,
    getTradeListingPrefill: mocks.getTradeListingPrefill,
    getTradeListingState: mocks.getTradeListingState,
    renderJobPhotoForTrade: mocks.renderJobPhotoForTrade,
  };
});

function buildApp() {
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (isAppError(error)) {
      reply.status(error.status).send({
        code: error.code,
        details: error.details,
        message: error.message,
      });
    } else {
      reply
        .status((error as { statusCode?: number }).statusCode ?? 500)
        .send({ code: "INTERNAL_ERROR" });
    }
  });
  app.decorate("auth", {
    api: {
      userHasPermission: () => Promise.resolve({ error: null, success: true }),
    },
  } as never);
  app.decorate("prisma", {} as never);
  app.addHook("onRequest", (req, _reply, done) => {
    (req as { user: unknown }).user = { id: "owner-1", role: "OWNER" };
    (req as { locale: string }).locale = "en";
    done();
  });
  app.register(tradeListingsRoutes, { prefix: "/api/trade/listings" });
  return app;
}

const validPayload = {
  brand: "Apple",
  condition: "B",
  model: "iPhone 13",
  photoIds: [],
  priceCents: 19_000,
  region: "Lisboa",
  tradeSellerId: "seller-1",
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Trade listing routes", () => {
  it("accepts an equipment-only write and delegates it idempotently", async () => {
    mocks.createTradeListing.mockResolvedValue({
      link: {
        externalRef: "job:job-1",
        listingId: "lst-1",
        status: "DRAFT",
        url: "https://trade.test/mercado/lst-1",
      },
      photoFailures: 0,
      publishWarning: false,
      warnings: [],
    });
    const app = buildApp();

    const res = await app.inject({
      method: "POST",
      payload: validPayload,
      url: "/api/trade/listings/job/job-1",
    });

    expect(res.statusCode).toBe(200);
    expect(mocks.createTradeListing).toHaveBeenCalledWith(
      expect.anything(),
      "job",
      "job-1",
      validPayload
    );
  });

  it("serves the rendered WebP preview with view permission", async () => {
    const webp = Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.alloc(4),
      Buffer.from("WEBP"),
    ]);
    mocks.renderJobPhotoForTrade.mockResolvedValue(webp);
    const app = buildApp();

    const res = await app.inject({
      method: "GET",
      url: "/api/trade/listings/job/job-1/photos/photo-1/rendered",
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("image/webp");
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.rawPayload.equals(webp)).toBe(true);
    expect(mocks.renderJobPhotoForTrade).toHaveBeenCalledWith(
      expect.anything(),
      "job-1",
      "photo-1"
    );
  });

  it("rejects extra customer or IMEI fields before touching the service", async () => {
    const app = buildApp();

    const res = await app.inject({
      method: "POST",
      payload: {
        ...validPayload,
        customerName: "Maria Cliente",
        imei: "123456789012345",
      },
      url: "/api/trade/listings/job/job-1",
    });

    expect(res.statusCode).toBe(400);
    expect(mocks.createTradeListing).not.toHaveBeenCalled();
  });

  it("rejects an unknown source without calling the service", async () => {
    const app = buildApp();

    const res = await app.inject({
      method: "POST",
      payload: validPayload,
      url: "/api/trade/listings/customer/customer-1",
    });

    expect(res.statusCode).toBe(400);
    expect(mocks.createTradeListing).not.toHaveBeenCalled();
  });
});
