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

import { smsCloudReplyAccount, syncSmsInbound } from "../sms-cloud.service.js";

describe("syncSmsInbound", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getOrCreateShopSettings.mockResolvedValue({
      botAiEnabled: true,
      cloudEntitlements: ["sms", "ai-inbox"],
      cloudSyncedAt: new Date(),
      countryCode: "PT",
      currency: "EUR",
    });
    mocks.handleInboundMessage.mockResolvedValue({ sent: true });
  });

  it("pinning deferred replies to the originating Cloud SMS transport", async () => {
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
      { error: vi.fn(), info: vi.fn(), warn: vi.fn() } as never,
      undefined,
      ["sms"]
    );

    expect(mocks.handleInboundMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: "sms-in-1" }),
      expect.objectContaining({
        replyRoute: {
          account: smsCloudReplyAccount("https://cloud.example"),
          transport: "sms_cloud",
        },
      })
    );
  });
});
