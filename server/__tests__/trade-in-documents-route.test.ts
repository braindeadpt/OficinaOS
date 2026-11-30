import multipart from "@fastify/multipart";
import { AppError } from "@shared/errors/app-error.js";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { tradeInsRoutes } from "../routes/trade-ins.js";

const mocks = vi.hoisted(() => ({
  readTradeInDocument: vi.fn(),
  saveTradeInDocument: vi.fn(),
}));

vi.mock(
  "../services/trade-in-documents.service.js",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../services/trade-in-documents.service.js")
    >()),
    readTradeInDocument: mocks.readTradeInDocument,
    saveTradeInDocument: mocks.saveTradeInDocument,
  })
);

function build() {
  const app = Fastify();
  app.decorate("auth", {
    api: {
      userHasPermission: () => Promise.resolve({ success: true }),
    },
  } as never);
  app.decorate("prisma", {} as never);
  app.addHook("onRequest", (req, _reply, done) => {
    req.user = { id: "u1", role: "OWNER" } as never;
    done();
  });
  app.register(multipart);
  app.register(tradeInsRoutes, { prefix: "/api/trade-ins" });
  return app;
}

function multipartPayload(fileFirst: boolean) {
  const boundary = "----tradeInBoundary";
  const filePart = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="fatura.pdf"\r\nContent-Type: application/pdf\r\n\r\n`
    ),
    Buffer.from("%PDF-1.4\nconteúdo"),
    Buffer.from("\r\n"),
  ]);
  const kindPart = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\nORIGINAL_INVOICE\r\n`
  );
  return {
    boundary,
    payload: Buffer.concat(
      fileFirst
        ? [filePart, kindPart, Buffer.from(`--${boundary}--\r\n`)]
        : [kindPart, filePart, Buffer.from(`--${boundary}--\r\n`)]
    ),
  };
}

describe("upload de documentos da retoma", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.saveTradeInDocument.mockResolvedValue({ id: "doc-1" });
  });

  it.each([
    true,
    false,
  ])("lê kind mesmo quando o campo vem depois do ficheiro (fileFirst=%s)", async (fileFirst) => {
    const app = build();
    const { boundary, payload } = multipartPayload(fileFirst);
    const res = await app.inject({
      method: "POST",
      url: "/api/trade-ins/ti-1/documents",
      headers: {
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload,
    });
    expect(res.statusCode).toBe(201);
    expect(mocks.saveTradeInDocument).toHaveBeenCalledWith(
      expect.anything(),
      "ti-1",
      expect.objectContaining({ kind: "ORIGINAL_INVOICE" }),
      "u1"
    );
  });

  it("serve anexo com assinatura inválida como attachment octet-stream", async () => {
    mocks.readTradeInDocument.mockResolvedValue({
      buffer: Buffer.from("<html></html>"),
      fileName: "cc.pdf",
      mimeType: "application/octet-stream",
      safeInline: false,
    });
    const app = build();
    const res = await app.inject({
      method: "GET",
      url: "/api/trade-ins/ti-1/documents/doc-1/content",
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("application/octet-stream");
    expect(res.headers["content-disposition"]).toContain("attachment;");
  });

  it("responde com erro claro quando o anexo cifrado está corrompido", async () => {
    mocks.readTradeInDocument.mockRejectedValue(
      new AppError("TRADE_IN_DOCUMENT_UNREADABLE")
    );
    const app = build();
    const res = await app.inject({
      method: "GET",
      url: "/api/trade-ins/ti-1/documents/doc-1/content",
    });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({
      code: "TRADE_IN_DOCUMENT_UNREADABLE",
      message: "Anexo ilegível ou corrompido",
    });
  });
});
