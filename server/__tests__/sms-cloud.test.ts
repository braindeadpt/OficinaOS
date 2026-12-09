import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getSmsDeviceStatus,
  isDefinitiveCloudError,
  sendSmsViaCloud,
  syncSmsInbound,
} from "../services/sms-cloud.service.js";

const mocks = vi.hoisted(() => ({
  cloudFetch: vi.fn(),
  getOrCreateShopSettings: vi.fn(
    async (): Promise<Record<string, unknown>> => ({
      botAiEnabled: false,
      botAvgRepairDaysAfterPart: 1,
      botInfoText: null,
      cloudApiUrl: "https://c",
      cloudShopId: "shop-1",
      currency: "EUR",
      phone: "210000000",
      shopName: "Loja X",
    })
  ),
  handleInboundMessage: vi.fn(),
}));

vi.mock("../services/cloud.service.js", () => ({
  cloudFetch: mocks.cloudFetch,
}));

vi.mock("../services/bot-intents.js", () => ({
  handleInboundMessage: mocks.handleInboundMessage,
}));

vi.mock("../repositories/settings.repository.js", () => ({
  getOrCreateShopSettings: mocks.getOrCreateShopSettings,
}));

vi.mock("../lib/crypto.js", () => ({
  decryptSecret: vi.fn((v: string) => `dec:${v}`),
}));

vi.mock("../lib/demo.js", () => ({ assertNotDemoMode: vi.fn() }));

const log = {
  error: vi.fn(),
  warn: vi.fn(),
} as never;

function fakePrisma() {
  const outbox = {
    findUnique: vi.fn(({ where }: { where: { id: string } }) => {
      if (where.id === "ob-1") {
        return Promise.resolve({ id: "ob-1", status: "QUEUED" });
      }
      if (where.id === "ob-sent") {
        return Promise.resolve({ id: "ob-sent", status: "SENT" });
      }
      return Promise.resolve(null);
    }),
    update: vi.fn(async () => ({})),
  };
  return { notificationOutbox: outbox, outbox } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handleInboundMessage.mockResolvedValue({ sent: true });
});

describe("sendSmsViaCloud", () => {
  it("posts /sms/send with dedupeId + jobCode and maps HTTP errors", async () => {
    mocks.cloudFetch.mockResolvedValueOnce({ ok: true, status: 200 });
    const ok = await sendSmsViaCloud(
      { apiUrl: "https://c", token: "t" },
      { dedupeId: "d1", jobCode: "REP-9", text: "ola", to: "+3519" }
    );
    expect(ok.success).toBe(true);
    expect(mocks.cloudFetch).toHaveBeenCalledWith(
      "https://c",
      "/sms/send",
      expect.objectContaining({
        body: { dedupeId: "d1", jobCode: "REP-9", text: "ola", to: "+3519" },
        method: "POST",
        token: "t",
      })
    );

    mocks.cloudFetch.mockResolvedValueOnce({
      body: { code: "DEVICE_MISSING" },
      ok: false,
      status: 409,
    });
    const fail = await sendSmsViaCloud(
      { apiUrl: "https://c", token: "t" },
      { dedupeId: "d2", text: "x", to: "+3519" }
    );
    // O código é o que a Cloud devolve (409 DEVICE_MISSING) — e tem de
    // ser definitivo para o envio cair no gateway LAN.
    expect(fail).toEqual({ error: "DEVICE_MISSING", success: false });
    expect(isDefinitiveCloudError(fail.error)).toBe(true);
  });
});

describe("syncSmsInbound", () => {
  it("RECEIVED → pipeline do bot com envio pela Cloud + ack", async () => {
    let sent: ((text: string) => Promise<boolean>) | undefined;
    mocks.handleInboundMessage.mockImplementationOnce(
      async (
        _ctx: unknown,
        _msg: unknown,
        t: { send: (text: string) => Promise<boolean> }
      ) => {
        sent = t.send;
        return { sent: await t.send("resposta") };
      }
    );
    mocks.cloudFetch
      .mockResolvedValueOnce({
        body: {
          messages: [
            {
              createdAt: "2026-01-01",
              fromPhone: "351912345678",
              id: "in-1",
              text: "REP-1234",
              kind: "RECEIVED",
            },
          ],
        },
        ok: true,
      })
      .mockResolvedValueOnce({ ok: true, status: 200 }) // reply send
      .mockResolvedValueOnce({ ok: true, status: 200 }); // ack
    await syncSmsInbound(
      fakePrisma(),
      "https://c",
      "tok",
      "shop-1",
      log,
      undefined,
      ["sms"]
    );
    const replyCall = mocks.cloudFetch.mock.calls[1];
    expect(replyCall[1]).toBe("/sms/send");
    expect(
      (replyCall[2] as { body: { dedupeId: string; to: string } }).body.dedupeId
    ).toBe("bot-in-1");
    expect(sent).toBeDefined();
    const ackCall = mocks.cloudFetch.mock.calls[2];
    expect(ackCall[1]).toBe("/sms/inbound/ack");
    expect((ackCall[2] as { body: { ids: string[] } }).body.ids).toEqual([
      "in-1",
    ]);
  });

  it("contexto resolve o fuso com settings.timezone → env TZ → UTC", async () => {
    // O dia da previsão é convertido na vistaCliente com este fuso — a
    // precedência errada trocava o dia que a Cloud lê ao cliente.
    const runOnce = async () => {
      mocks.handleInboundMessage.mockClear();
      mocks.cloudFetch
        .mockResolvedValueOnce({
          body: {
            messages: [
              {
                createdAt: "2026-01-01",
                fromPhone: "351912345678",
                id: "in-tz",
                kind: "RECEIVED",
                text: "olá",
              },
            ],
          },
          ok: true,
        })
        .mockResolvedValueOnce({ ok: true, status: 200 });
      await syncSmsInbound(
        fakePrisma(),
        "https://c",
        "tok",
        "shop-1",
        log,
        undefined,
        ["sms"]
      );
      return mocks.handleInboundMessage.mock.calls[0]?.[0] as {
        timezone?: string;
      };
    };
    const original = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      expect((await runOnce()).timezone).toBe("America/New_York");

      delete process.env.TZ;
      expect((await runOnce()).timezone).toBe("UTC");

      process.env.TZ = "America/New_York";
      mocks.getOrCreateShopSettings.mockResolvedValueOnce({
        cloudApiUrl: "https://c",
        cloudShopId: "shop-1",
        timezone: "Africa/Algiers",
      });
      expect((await runOnce()).timezone).toBe("Africa/Algiers");
    } finally {
      if (original === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = original;
      }
    }
  });

  it("REPORT DELIVERED/SENT marca o outbox SENT; FAILED marca FAILED", async () => {
    const prisma = fakePrisma();
    mocks.cloudFetch
      .mockResolvedValueOnce({
        body: {
          messages: [
            {
              createdAt: "t",
              fromPhone: "",
              id: "r1",
              refId: "ob-1",
              statusType: "DELIVERED",
              kind: "REPORT",
            },
            {
              createdAt: "t",
              fromPhone: "",
              id: "r2",
              refId: "ob-1",
              statusType: "FAILED",
              kind: "REPORT",
            },
            {
              createdAt: "t",
              fromPhone: "",
              id: "r3",
              refId: "nope",
              statusType: "SENT",
              kind: "REPORT",
            },
          ],
        },
        ok: true,
      })
      .mockResolvedValueOnce({ ok: true }); // ack
    await syncSmsInbound(prisma, "https://c", "tok", "shop-1", log, undefined, [
      "sms",
    ]);
    const updates = (prisma as { outbox: { update: ReturnType<typeof vi.fn> } })
      .outbox.update.mock.calls;
    expect(updates[0][0].data.status).toBe("SENT");
    expect(updates[1][0].data.status).toBe("FAILED");
    expect(updates[1][0].data.error).toContain("failed");
    const ack = mocks.cloudFetch.mock.calls.at(-1);
    expect((ack?.[2] as { body: { ids: string[] } }).body.ids).toEqual([
      "r1",
      "r2",
      "r3",
    ]);
  });

  it("fila indisponível → sai sem ack nem erro", async () => {
    mocks.cloudFetch.mockResolvedValueOnce({ ok: false, status: 503 });
    await syncSmsInbound(
      fakePrisma(),
      "https://c",
      "tok",
      "shop-1",
      log,
      undefined,
      ["sms"]
    );
    expect(mocks.cloudFetch).toHaveBeenCalledTimes(1);
    expect(mocks.handleInboundMessage).not.toHaveBeenCalled();
  });
});

describe("getSmsDeviceStatus", () => {
  it("sem entitlement devolve entitled:false sem chamar a Cloud", async () => {
    const prisma = {
      shopSettings: { findUnique: vi.fn(async () => null) },
    } as never;
    const status = await getSmsDeviceStatus(prisma);
    expect(status).toEqual({
      configured: false,
      device: null,
      entitled: false,
      reachable: false,
      sendable: false,
    });
    expect(mocks.cloudFetch).not.toHaveBeenCalled();
  });

  it("sendable vem da Cloud; sem o campo cai em configured+enabled", async () => {
    // O entitled local exige o módulo "sms" com cache fresco
    // (isModuleEnabled <24h — decisão 2026-11-23).
    mocks.getOrCreateShopSettings.mockResolvedValueOnce({
      cloudApiUrl: "https://c",
      cloudEntitlements: ["sms"],
      cloudShopTokenEncrypted: "enc:tok",
      cloudSyncedAt: new Date(),
    });
    mocks.cloudFetch.mockResolvedValueOnce({
      body: { configured: true, device: { enabled: true }, sendable: true },
      ok: true,
    });
    const prisma = {} as never;
    const fresh = await getSmsDeviceStatus(prisma);
    expect(fresh.sendable).toBe(true); // campo novo da Cloud

    mocks.getOrCreateShopSettings.mockResolvedValueOnce({
      cloudApiUrl: "https://c",
      cloudEntitlements: ["sms"],
      cloudShopTokenEncrypted: "enc:tok",
      cloudSyncedAt: new Date(),
    });
    // Cloud antiga (antes do campo): aproximação pelo device default.
    mocks.cloudFetch.mockResolvedValueOnce({
      body: { configured: true, device: { enabled: true } },
      ok: true,
    });
    const legacy = await getSmsDeviceStatus(prisma);
    expect(legacy.sendable).toBe(true);

    mocks.getOrCreateShopSettings.mockResolvedValueOnce({
      cloudApiUrl: "https://c",
      cloudEntitlements: ["sms"],
      cloudShopTokenEncrypted: "enc:tok",
      cloudSyncedAt: new Date(),
    });
    mocks.cloudFetch.mockResolvedValueOnce({
      body: { configured: true, device: { enabled: false } },
      ok: true,
    });
    const disabled = await getSmsDeviceStatus(prisma);
    expect(disabled.sendable).toBe(false); // default disabled não serve
  });
});
