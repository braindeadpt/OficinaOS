import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cloudFetch: vi.fn(),
  getOrCreateShopSettings: vi.fn(),
  handleInboundMessage: vi.fn(),
}));

vi.mock("../cloud.service.js", () => ({ cloudFetch: mocks.cloudFetch }));
vi.mock("../bot-intents.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bot-intents.js")>()),
  handleInboundMessage: mocks.handleInboundMessage,
}));
vi.mock("../../repositories/settings.repository.js", () => ({
  getOrCreateShopSettings: mocks.getOrCreateShopSettings,
}));

import {
  sendSmsViaCloud,
  smsCloudReplyAccount,
  syncSmsInbound,
} from "../sms-cloud.service.js";

describe("syncSmsInbound", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getOrCreateShopSettings.mockResolvedValue({
      botAiEnabled: true,
      cloudApiUrl: "https://cloud.example",
      cloudEntitlements: ["sms", "ai-inbox"],
      cloudShopId: "shop-1",
      cloudShopTokenEncrypted: "enc:token-novo",
      cloudSyncedAt: new Date(),
      countryCode: "PT",
      currency: "EUR",
    });
    mocks.handleInboundMessage.mockResolvedValue({ sent: true });
  });

  it("pins deferred replies to the originating Cloud SMS transport", async () => {
    mocks.cloudFetch
      .mockResolvedValueOnce({
        body: {
          messages: [
            {
              createdAt: "2026-01-01T10:00:00.000Z",
              fromPhone: "351900000000",
              id: "sms-in-1",
              kind: "RECEIVED",
              text: "está pronto?",
            },
          ],
        },
        ok: true,
      })
      .mockResolvedValueOnce({ body: {}, ok: true });

    await syncSmsInbound(
      {} as never,
      "https://cloud.example",
      "tok",
      "shop-1",
      { error: vi.fn(), info: vi.fn(), warn: vi.fn() } as never,
      undefined,
      ["sms"]
    );

    expect(mocks.handleInboundMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: "sms-in-1" }),
      expect.objectContaining({
        replyRoute: {
          account: smsCloudReplyAccount("https://cloud.example", "shop-1"),
          transport: "sms_cloud",
        },
      })
    );
  });

  it("descarta uma batch lida pela loja antiga quando o pairing mudou a meio do poll", async () => {
    mocks.getOrCreateShopSettings.mockResolvedValue({
      cloudApiUrl: "https://cloud.example",
      cloudEntitlements: ["sms"],
      cloudShopId: "shop-2",
      cloudSyncedAt: new Date(),
    });
    mocks.cloudFetch.mockResolvedValueOnce({
      body: {
        messages: [
          {
            createdAt: "2026-01-01T10:00:00.000Z",
            fromPhone: "351900000000",
            id: "sms-in-shop-change",
            kind: "RECEIVED",
            text: "olá",
          },
        ],
      },
      ok: true,
    });

    await syncSmsInbound(
      {} as never,
      "https://cloud.example",
      "tok-loja-1",
      "shop-1",
      { error: vi.fn(), info: vi.fn(), warn: vi.fn() } as never,
      undefined,
      ["sms"]
    );

    expect(mocks.handleInboundMessage).not.toHaveBeenCalled();
    // Sem ack: a fila da loja antiga não é confirmada com a identidade nova.
    expect(mocks.cloudFetch).toHaveBeenCalledTimes(1);
  });
});

describe("sendSmsViaCloud", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("falha não definitiva preserva a submissão como incerta", async () => {
    mocks.cloudFetch.mockResolvedValue({ body: {}, ok: false, status: 500 });
    await expect(
      sendSmsViaCloud(
        { apiUrl: "https://cloud.example", token: "tok" },
        { dedupeId: "d1", text: "texto", to: "351900000000" }
      )
    ).resolves.toMatchObject({ success: false, uncertain: true });
  });

  it("erro lançado depois do pedido também é incerto", async () => {
    mocks.cloudFetch.mockRejectedValue(new Error("socket reset"));
    await expect(
      sendSmsViaCloud(
        { apiUrl: "https://cloud.example", token: "tok" },
        { dedupeId: "d1", text: "texto", to: "351900000000" }
      )
    ).resolves.toMatchObject({
      error: "CLOUD_UNREACHABLE",
      success: false,
      uncertain: true,
    });
  });

  it("rejeição definitiva continua elegível para nova tentativa", async () => {
    mocks.cloudFetch.mockResolvedValue({
      body: { code: "DEVICE_MISSING" },
      ok: false,
      status: 400,
    });
    const result = await sendSmsViaCloud(
      { apiUrl: "https://cloud.example", token: "tok" },
      { dedupeId: "d1", text: "texto", to: "351900000000" }
    );
    expect(result).toMatchObject({ error: "DEVICE_MISSING", success: false });
    expect(result).not.toHaveProperty("uncertain");
  });
});
