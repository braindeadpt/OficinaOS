import { describe, expect, it, vi } from "vitest";
import type { DbClient } from "../../repositories/types.js";
import { applyWhatsAppDeliveryStatus } from "../inbox.service.js";

const log = { info: vi.fn(), warn: vi.fn() };

function prismaFor(message: {
  id: string;
  waDeliveryStatus: string | null;
  waMessageId: string;
}) {
  const update = vi.fn(async () => ({}));
  const prisma = {
    businessMessage: {
      findUnique: vi.fn(
        async ({ where }: { where: { waMessageId: string } }) =>
          where.waMessageId === message.waMessageId
            ? {
                id: message.id,
                waDeliveryStatus: message.waDeliveryStatus,
              }
            : null
      ),
      update,
    },
  } as unknown as DbClient;
  return { prisma, update };
}

describe("applyWhatsAppDeliveryStatus", () => {
  it("um estado delivered atualiza a mensagem ligada pelo wamid", async () => {
    const { prisma, update } = prismaFor({
      id: "bm-1",
      waDeliveryStatus: "SENT",
      waMessageId: "wamid.fake.sent",
    });

    const applied = await applyWhatsAppDeliveryStatus(prisma, log, {
      status: "delivered",
      statusAt: "2026-01-01T10:00:00.000Z",
      waMessageId: "wamid.fake.sent",
    });

    expect(applied).toBe(true);
    expect(update).toHaveBeenCalledWith({
      data: expect.objectContaining({
        waDeliveryAt: new Date("2026-01-01T10:00:00.000Z"),
        waDeliveryStatus: "DELIVERED",
        waErrorCategory: null,
        waErrorFbtraceId: null,
      }),
      where: { id: "bm-1" },
    });
  });

  it("um estado failed guarda categoria e fbtraceId para suporte", async () => {
    const { prisma, update } = prismaFor({
      id: "bm-1",
      waDeliveryStatus: "DELIVERED",
      waMessageId: "wamid.fake.failed",
    });

    const applied = await applyWhatsAppDeliveryStatus(prisma, log, {
      errorCategory: "outside_24h_window",
      errorCode: 131_047,
      errorRetryable: false,
      fbtraceId: "fake-trace-id",
      status: "failed",
      waMessageId: "wamid.fake.failed",
    });

    expect(applied).toBe(true);
    expect(update).toHaveBeenCalledWith({
      data: expect.objectContaining({
        waDeliveryStatus: "FAILED",
        waErrorCategory: "outside_24h_window",
        waErrorCode: 131_047,
        waErrorFbtraceId: "fake-trace-id",
        waErrorRetryable: false,
      }),
      where: { id: "bm-1" },
    });
  });

  it("um failed assíncrono reconcilia lastOutboundAt com envios não falhados", async () => {
    const previousSuccessAt = new Date("2026-01-01T09:00:00.000Z");
    const conversationUpdateMany = vi.fn(async () => ({ count: 1 }));
    const findFirst = vi.fn(async () => ({ receivedAt: previousSuccessAt }));
    const prisma = {
      businessMessage: {
        findFirst,
        findUnique: vi.fn(async () => ({
          conversationId: "conv-1",
          id: "bm-1",
          receivedAt: new Date("2026-01-01T10:00:00.000Z"),
          waDeliveryStatus: "SENT",
        })),
        update: vi.fn(async () => ({})),
      },
      inboxConversation: { updateMany: conversationUpdateMany },
    } as unknown as DbClient;

    const applied = await applyWhatsAppDeliveryStatus(prisma, log, {
      status: "failed",
      waMessageId: "wamid.fake.failed",
    });

    expect(applied).toBe(true);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          conversationId: "conv-1",
          deliveryStatus: "SENT",
          direction: "OUTBOUND",
        }),
      })
    );
    expect(conversationUpdateMany).toHaveBeenCalledWith({
      data: { lastOutboundAt: previousSuccessAt },
      where: expect.objectContaining({ id: "conv-1" }),
    });
  });

  it("reentrega de um failed já gravado completa a reconciliação pendente", async () => {
    const failedAt = new Date("2026-01-01T10:00:00.000Z");
    const messageUpdate = vi.fn(async () => ({}));
    const conversationUpdateMany = vi.fn(async () => ({ count: 1 }));
    const findFirst = vi.fn(async () => null);
    const prisma = {
      businessMessage: {
        findFirst,
        findUnique: vi.fn(async () => ({
          conversationId: "conv-1",
          id: "bm-1",
          receivedAt: failedAt,
          waDeliveryStatus: "FAILED",
        })),
        update: messageUpdate,
      },
      inboxConversation: { updateMany: conversationUpdateMany },
    } as unknown as DbClient;

    const applied = await applyWhatsAppDeliveryStatus(prisma, log, {
      status: "failed",
      waMessageId: "wamid.fake.failed",
    });

    expect(applied).toBe(true);
    expect(messageUpdate).not.toHaveBeenCalled();
    expect(findFirst).toHaveBeenCalled();
    expect(conversationUpdateMany).toHaveBeenCalledWith({
      data: { lastOutboundAt: null },
      where: {
        id: "conv-1",
        OR: [
          { lastOutboundAt: { equals: null } },
          { lastOutboundAt: { lte: failedAt } },
        ],
      },
    });
  });

  it("estado recente sem mensagem local fica para retry; antigo é consumido", async () => {
    const { prisma } = prismaFor({
      id: "bm-1",
      waDeliveryStatus: "SENT",
      waMessageId: "wamid.fake.known",
    });

    const recent = await applyWhatsAppDeliveryStatus(prisma, log, {
      createdAt: new Date().toISOString(),
      status: "read",
      waMessageId: "wamid.fake.missing",
    });
    const old = await applyWhatsAppDeliveryStatus(prisma, log, {
      createdAt: "2020-01-01T10:00:00.000Z",
      status: "read",
      waMessageId: "wamid.fake.legacy",
    });

    expect(recent).toBe(false);
    expect(old).toBe(true);
  });

  it("estado sem timestamp também expira ao fim da janela de retry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T10:00:00.000Z"));
    const { prisma } = prismaFor({
      id: "bm-1",
      waDeliveryStatus: "SENT",
      waMessageId: "wamid.fake.known",
    });
    const update = { status: "read", waMessageId: "wamid.fake.no-time" };

    expect(await applyWhatsAppDeliveryStatus(prisma, log, update)).toBe(false);
    vi.setSystemTime(new Date("2026-12-01T10:06:00.000Z"));
    expect(await applyWhatsAppDeliveryStatus(prisma, log, update)).toBe(true);
    vi.useRealTimers();
  });

  it("delivered depois de read não faz o estado andar para trás", async () => {
    const { prisma, update } = prismaFor({
      id: "bm-1",
      waDeliveryStatus: "READ",
      waMessageId: "wamid.fake.read",
    });

    const applied = await applyWhatsAppDeliveryStatus(prisma, log, {
      status: "delivered",
      waMessageId: "wamid.fake.read",
    });

    expect(applied).toBe(true);
    expect(update).not.toHaveBeenCalled();
  });
});
