import { isAppError } from "@shared/errors/app-error.js";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { receiptRoutes } from "../routes/receipts.js";
import { saleRoutes } from "../routes/sales.js";
import { tradeInsRoutes } from "../routes/trade-ins.js";

const mocks = vi.hoisted(() => ({
  buildJobReceiptEscPos: vi.fn(),
  buildSaleReceiptEscPos: vi.fn(),
  getJobById: vi.fn(),
  getSaleById: vi.fn(),
  getTradeIn: vi.fn(),
  renderLabelHtml: vi.fn(),
  renderLoanerAgreementHtml: vi.fn(),
  renderReceiptHtml: vi.fn(),
  renderSaleReceiptHtml: vi.fn(),
  renderTradeInReceiptHtml: vi.fn(),
  sendEscPos: vi.fn(),
}));

vi.mock("../config/env.js", () => ({
  resolveUrls: () => ({ appUrl: "http://localhost:4000" }),
}));
vi.mock("../services/job.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/job.service.js")>()),
  getById: mocks.getJobById,
}));
vi.mock("../services/sale.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/sale.service.js")>()),
  getById: mocks.getSaleById,
}));
vi.mock("../services/trade-in.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/trade-in.service.js")>()),
  getTradeIn: mocks.getTradeIn,
}));
vi.mock("../services/receipt.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/receipt.service.js")>()),
  renderLabelHtml: mocks.renderLabelHtml,
  renderLoanerAgreementHtml: mocks.renderLoanerAgreementHtml,
  renderReceiptHtml: mocks.renderReceiptHtml,
  renderSaleReceiptHtml: mocks.renderSaleReceiptHtml,
  renderTradeInReceiptHtml: mocks.renderTradeInReceiptHtml,
}));
vi.mock("../services/escpos.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/escpos.service.js")>()),
  buildJobReceiptEscPos: mocks.buildJobReceiptEscPos,
  buildSaleReceiptEscPos: mocks.buildSaleReceiptEscPos,
  sendEscPos: mocks.sendEscPos,
}));

function build() {
  const app = Fastify();
  app.decorate("auth", {
    api: {
      userHasPermission: () => Promise.resolve({ success: true }),
    },
  } as never);
  app.decorate("prisma", {
    auditLog: { findFirst: vi.fn(async () => null) },
    shopSettings: {
      findUnique: vi.fn(async () => ({ countryCode: "PT" })),
    },
  } as never);
  app.addHook("onRequest", (req, _reply, done) => {
    req.user = { id: "u1", role: "OWNER" } as never;
    done();
  });
  app.setErrorHandler((error, _req, reply) => {
    const fastifyError = error as {
      statusCode?: number;
      validation?: unknown;
    };
    const status = isAppError(error)
      ? error.status
      : (fastifyError.statusCode ?? 500);
    let code = "INTERNAL_ERROR";
    if (isAppError(error)) {
      code = error.code;
    } else if (fastifyError.validation) {
      code = "VALIDATION_ERROR";
    }
    return reply.status(status).send({ code });
  });
  app.register(receiptRoutes, { prefix: "/api/receipts" });
  app.register(saleRoutes, { prefix: "/api/sales" });
  app.register(tradeInsRoutes, { prefix: "/api/trade-ins" });
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getJobById.mockResolvedValue({ hasLoanerDevice: true, id: "job1" });
  mocks.getSaleById.mockResolvedValue({ id: "sale1" });
  mocks.getTradeIn.mockResolvedValue({ id: "trade1" });
  for (const mock of [
    mocks.renderLabelHtml,
    mocks.renderLoanerAgreementHtml,
    mocks.renderReceiptHtml,
    mocks.renderSaleReceiptHtml,
    mocks.renderTradeInReceiptHtml,
  ]) {
    mock.mockResolvedValue("<html></html>");
  }
  mocks.buildJobReceiptEscPos.mockReturnValue(new Uint8Array([1]));
  mocks.buildSaleReceiptEscPos.mockReturnValue(new Uint8Array([1]));
  mocks.sendEscPos.mockResolvedValue(undefined);
});

describe("língua explícita opcional nas rotas de impressão/documentos", () => {
  it("encaminha locale=fr para talão, etiqueta e termo de empréstimo", async () => {
    const app = build();
    for (const path of ["receipt", "label", "loaner-agreement"]) {
      const res = await app.inject({
        method: "GET",
        url: `/api/receipts/job1/${path}?locale=fr`,
      });
      expect(res.statusCode).toBe(200);
    }
    expect(mocks.renderReceiptHtml.mock.calls[0]?.[3]).toMatchObject({
      locale: "fr",
    });
    expect(mocks.renderLabelHtml.mock.calls[0]?.[3]).toMatchObject({
      locale: "fr",
    });
    expect(mocks.renderLoanerAgreementHtml.mock.calls[0]?.[2]).toMatchObject({
      locale: "fr",
    });
    await app.close();
  });

  it("encaminha locale=fr para impressões ESC/POS e documentos POS/trade-in", async () => {
    const app = build();
    const responses = await Promise.all([
      app.inject({ method: "POST", url: "/api/receipts/job1/print?locale=fr" }),
      app.inject({ method: "GET", url: "/api/sales/sale1/receipt?locale=fr" }),
      app.inject({
        method: "POST",
        url: "/api/sales/sale1/print-receipt?locale=fr",
      }),
      app.inject({
        method: "GET",
        url: "/api/trade-ins/trade1/receipt?locale=fr",
      }),
    ]);
    expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200, 200]);
    expect(mocks.buildJobReceiptEscPos.mock.calls[0]?.[3]).toMatchObject({
      locale: "fr",
    });
    expect(mocks.renderSaleReceiptHtml.mock.calls[0]?.[3]).toMatchObject({
      locale: "fr",
    });
    expect(mocks.buildSaleReceiptEscPos.mock.calls[0]?.[2]).toMatchObject({
      locale: "fr",
    });
    expect(mocks.renderTradeInReceiptHtml.mock.calls[0]?.[2]).toMatchObject({
      locale: "fr",
    });
    await app.close();
  });

  it("locale inválido é validação explícita, não fallback silencioso", async () => {
    const app = build();
    const res = await app.inject({
      method: "GET",
      url: "/api/receipts/job1/receipt?locale=de",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("VALIDATION_ERROR");
    await app.close();
  });
});
