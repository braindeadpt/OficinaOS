import { OutboxStatus } from "@generated/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createOutboxEntry: vi.fn(),
  findCustomerByPhone: vi.fn(),
  findManyOutboxEntries: vi.fn(),
  findShopSettingsUnique: vi.fn(),
  markOutboxFailureReconciled: vi.fn(),
  transitionOutboxEntry: vi.fn(),
  updateOutboxEntry: vi.fn(),
  recordOutboundMessage: vi.fn(),
  updateExistingOutboundFailure: vi.fn(),
  findConversationIdForOutboundFailure: vi.fn(),
  recordDeferredOutboundFailure: vi.fn(),
  sendWhatsApp: vi.fn(),
  sendWhatsAppTemplate: vi.fn(),
  decryptWhatsAppConfig: vi.fn(),
  sendSms: vi.fn(),
  decryptSmsConfig: vi.fn(),
  formatTemplateVars: vi.fn(
    (
      vars: Record<string, string | number>,
      _locale?: string,
      _timeZone?: string
    ) =>
      Object.fromEntries(
        Object.entries(vars).map(([k, v]) => [k, String(v ?? "")])
      )
  ),
  renderTemplate: vi.fn(
    (
      body: string,
      vars: Record<string, string | number>,
      _locale?: string,
      _timeZone?: string
    ) =>
      body.replace(/\{\{(\w+)\}\}/g, (_: string, k: string) =>
        String(vars[k] ?? "")
      )
  ),
}));

vi.mock("../services/notification-renderer.js", () => ({
  formatTemplateVars: mocks.formatTemplateVars,
  renderTemplate: mocks.renderTemplate,
}));

vi.mock("../services/notification-sender.js", () => ({
  sendWhatsApp: mocks.sendWhatsApp,
  sendWhatsAppTemplate: mocks.sendWhatsAppTemplate,
  decryptWhatsAppConfig: mocks.decryptWhatsAppConfig,
}));

vi.mock("../services/sms.service.js", () => ({
  sendSms: mocks.sendSms,
  decryptSmsConfig: mocks.decryptSmsConfig,
}));

vi.mock("../repositories/notification.repository.js", () => ({
  createOutboxEntry: mocks.createOutboxEntry,
  findManyOutboxEntries: mocks.findManyOutboxEntries,
  findOutboxEntryById: vi.fn(),
  markOutboxFailureReconciled: mocks.markOutboxFailureReconciled,
  transitionOutboxEntry: mocks.transitionOutboxEntry,
  updateOutboxEntry: mocks.updateOutboxEntry,
}));

vi.mock("../repositories/settings.repository.js", () => ({
  findShopSettingsUnique: mocks.findShopSettingsUnique,
}));

vi.mock("../services/inbox.service.js", () => ({
  INBOX_CHANNEL_EVOLUTION: "evolution",
  INBOX_CHANNEL_SMS: "sms",
  INBOX_CHANNEL_WHATSAPP: "whatsapp",
  INBOX_HANDLED_SYSTEM: "SYSTEM",
  findConversationIdForOutboundFailure:
    mocks.findConversationIdForOutboundFailure,
  recordDeferredOutboundFailure: mocks.recordDeferredOutboundFailure,
  recordOutboundMessage: mocks.recordOutboundMessage,
  updateExistingOutboundFailure: mocks.updateExistingOutboundFailure,
}));

vi.mock("../repositories/customer.repository.js", () => ({
  findCustomerByPhone: mocks.findCustomerByPhone,
}));

const tx = {};
const transaction = vi.fn(
  async (write: (client: typeof tx) => Promise<void>) => {
    await write(tx);
  }
);
const prisma = { $transaction: transaction } as any;

// Decisao 2026-11-23: todo o envio e Pro — os fixtures de envio
// precisam do entitlement "whatsapp-bot" com cache de sync fresco.
const WA_PRO = {
  cloudEntitlements: ["whatsapp-bot"],
  cloudSyncedAt: new Date(),
};

import {
  getOutboxLogs,
  processOutbox,
  queueNotification,
  reconcileFailedOutboxEntries,
  settlePendingInboxRecords,
} from "../services/notification-outbox.service.js";

describe("queueNotification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("não rebenta com um fuso inválido gravado nas definições", async () => {
    // «Lisboa» gravado antes da validação IANA: o queueNotification resolve
    // o fuso pela cadeia (país → TZ → UTC) e a entrada é criada na mesma —
    // o envio pelo modelo da Meta não pode rebentar por causa do fuso
    mocks.findShopSettingsUnique.mockResolvedValue({
      countryCode: "PT",
      timezone: "Lisboa",
      ...WA_PRO,
    });
    mocks.createOutboxEntry.mockResolvedValue({ id: "out-tz" });

    await queueNotification(prisma, {
      templateName: "job-ready",
      channel: "WHATSAPP",
      recipientPhone: "05551234567",
      templateVars: { entrega: "2026-07-15T23:30:00.000Z", name: "Ahmed" },
      templateBody: "Hello {{name}}.",
    });

    expect(mocks.createOutboxEntry).toHaveBeenCalled();
    // discriminating: o fuso entregue ao formatador do corpo e ao dos
    // parâmetros da Meta tem de ser o resolvido pela cadeia — se o
    // queueNotification passasse «Lisboa» cru (ou nada), falhava
    for (const call of mocks.renderTemplate.mock.calls) {
      expect(call[3]).toBe("Europe/Lisbon");
    }
    expect(mocks.renderTemplate).toHaveBeenCalled();
    for (const call of mocks.formatTemplateVars.mock.calls) {
      expect(call[2]).toBe("Europe/Lisbon");
    }
    expect(mocks.formatTemplateVars).toHaveBeenCalled();
  });

  it("creates an outbox entry with QUEUED status", async () => {
    mocks.createOutboxEntry.mockResolvedValue({ id: "out-1" });

    await queueNotification(prisma, {
      templateName: "job-ready",
      channel: "WHATSAPP",
      recipientPhone: "05551234567",
      templateVars: { name: "Ahmed", jobCode: "RPR-001" },
      templateBody: "Hello {{name}}, job {{jobCode}} is ready.",
    });

    expect(mocks.createOutboxEntry).toHaveBeenCalledWith(prisma, {
      channel: "WHATSAPP",
      deliverBy: null,
      job: undefined,
      recipientPhone: "05551234567",
      renderedBody: "Hello Ahmed, job RPR-001 is ready.",
      status: OutboxStatus.QUEUED,
      templateName: "job-ready",
      // Params posicionais {{1}}… na ordem dos {{var}} do corpo (o
      // template Meta aprovado consome esta ordem, §5.6) + os valores
      // por variável — uma edição aprovada entre o enqueue e o envio
      // reordena os params contra o corpo novo.
      templateParams: {
        params: ["Ahmed", "RPR-001"],
        vars: { jobCode: "RPR-001", name: "Ahmed" },
      },
    });
  });

  it("persists a delivery deadline when the payload carries one", async () => {
    mocks.createOutboxEntry.mockResolvedValue({ id: "out-3" });
    const deliverBy = new Date(Date.now() + 15 * 60_000);

    await queueNotification(prisma, {
      deliverBy,
      templateName: "signature_link",
      channel: "WHATSAPP",
      recipientPhone: "05551234567",
      templateVars: {},
      templateBody: "Sign here: {{signUrl}}",
    });

    expect(mocks.createOutboxEntry).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ deliverBy })
    );
  });

  it("passes jobId when provided", async () => {
    mocks.createOutboxEntry.mockResolvedValue({ id: "out-2" });

    await queueNotification(prisma, {
      jobId: "job-42",
      templateName: "job-ready",
      channel: "WHATSAPP",
      recipientPhone: "05551234567",
      templateVars: {},
      templateBody: "Your repair is done.",
    });

    expect(mocks.createOutboxEntry).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        job: { connect: { id: "job-42" } },
      })
    );
  });
});

describe("processOutbox", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.recordOutboundMessage.mockResolvedValue({
      conversationId: "conv-1",
      created: true,
      messageId: "actual-message",
    });
    mocks.findConversationIdForOutboundFailure.mockResolvedValue(null);
  });

  it("sends pending WHATSAPP entries and updates to SENT", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-1",
        channel: "WHATSAPP",
        recipientPhone: "05551234567",
        renderedBody: "Hello Ahmed, job RPR-001 is ready.",
        retryCount: 0,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      ...WA_PRO,
      countryCode: "PT",
      whatsappApiTokenEncrypted: "enc-token",
      whatsappBusinessId: "biz-1",
      whatsappEnabled: true,
      whatsappPhoneNumberId: "phone-1",
    });
    mocks.decryptWhatsAppConfig.mockReturnValue({
      apiToken: "decrypted-token",
      businessId: "biz-1",
      phoneNumberId: "phone-1",
    });
    mocks.sendWhatsApp.mockResolvedValue({ success: true });
    mocks.transitionOutboxEntry.mockResolvedValue(1);
    mocks.findCustomerByPhone.mockResolvedValue({
      phone: "05551234567",
      whatsappConsent: true,
    });

    await processOutbox(prisma);

    expect(mocks.findManyOutboxEntries).toHaveBeenCalledWith(
      prisma,
      {
        status: OutboxStatus.QUEUED,
        OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: expect.any(Date) } }],
      },
      { createdAt: "asc" },
      10
    );
    expect(mocks.sendWhatsApp).toHaveBeenCalledWith(
      {
        apiToken: "decrypted-token",
        businessId: "biz-1",
        phoneNumberId: "phone-1",
      },
      "05551234567",
      "Hello Ahmed, job RPR-001 is ready.",
      "PT"
    );
    expect(mocks.findCustomerByPhone).toHaveBeenCalledWith(
      prisma,
      "05551234567"
    );
    expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
      prisma,
      "out-1",
      OutboxStatus.QUEUED,
      {
        error: null,
        failureCategory: null,
        failureCode: null,
        failureConversationId: null,
        failureFbtraceId: null,
        failureInboxChannel: null,
        failureRetryable: null,
        failureSubcode: null,
        inboxFailureRecordedAt: null,
        inboxMessageId: null,
        inboxRecordNextAttemptAt: null,
        inboxRecordPendingAt: null,
        sentAt: expect.any(Date),
        status: OutboxStatus.SENT,
      }
    );
  });

  it("retries with backoff when send fails on first attempt", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-2",
        channel: "WHATSAPP",
        recipientPhone: "05551234567",
        renderedBody: "Hello",
        retryCount: 0,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      ...WA_PRO,
      countryCode: "PT",
      whatsappApiTokenEncrypted: "enc-token",
      whatsappBusinessId: "biz-1",
      whatsappEnabled: true,
      whatsappPhoneNumberId: "phone-1",
    });
    mocks.decryptWhatsAppConfig.mockReturnValue({
      apiToken: "decrypted-token",
      businessId: "biz-1",
      phoneNumberId: "phone-1",
    });
    mocks.sendWhatsApp.mockResolvedValue({
      success: false,
      error: "WhatsApp API 403: Invalid token",
    });
    mocks.findCustomerByPhone.mockResolvedValue({
      phone: "05551234567",
      whatsappConsent: true,
    });

    await processOutbox(prisma);

    expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
      prisma,
      "out-2",
      OutboxStatus.QUEUED,
      {
        error: "WhatsApp API 403: Invalid token",
        nextRetryAt: expect.any(Date),
        retryCount: 1,
        status: OutboxStatus.QUEUED,
      }
    );
  });

  it("falha terminal cancelada em concorrência não publica falha na inbox", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-terminal-cancelled",
        channel: "WHATSAPP",
        recipientPhone: "05551234567",
        renderedBody: "Hello",
        retryCount: 3,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      ...WA_PRO,
      cloudEntitlements: ["whatsapp-bot", "ai-inbox"],
      countryCode: "PT",
      whatsappApiTokenEncrypted: "enc-token",
      whatsappBusinessId: "biz-1",
      whatsappEnabled: true,
      whatsappPhoneNumberId: "phone-1",
    });
    mocks.decryptWhatsAppConfig.mockReturnValue({
      apiToken: "decrypted-token",
      businessId: "biz-1",
      phoneNumberId: "phone-1",
    });
    mocks.sendWhatsApp.mockResolvedValue({
      error: "meta down",
      success: false,
    });
    mocks.findCustomerByPhone.mockResolvedValue({
      phone: "05551234567",
      whatsappConsent: true,
    });
    mocks.transitionOutboxEntry.mockResolvedValue(0);

    await processOutbox(prisma);

    expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
      tx,
      "out-terminal-cancelled",
      OutboxStatus.QUEUED,
      expect.objectContaining({ status: OutboxStatus.FAILED })
    );
    expect(mocks.recordOutboundMessage).not.toHaveBeenCalled();
  });

  it.each([
    "recorded",
    "write rejected",
    "no message",
    "lookup rejected then write rejected",
    "inbox disabled",
  ] as const)("settles a terminal failure atomically when the inbox result is %s", async (inboxResult) => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-terminal-failed",
        channel: "WHATSAPP",
        recipientPhone: "05551234567",
        renderedBody: "Hello",
        retryCount: 3,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      ...WA_PRO,
      cloudEntitlements:
        inboxResult === "inbox disabled"
          ? ["whatsapp-bot"]
          : ["whatsapp-bot", "ai-inbox"],
      countryCode: "PT",
      whatsappApiTokenEncrypted: "enc-token",
      whatsappBusinessId: "biz-1",
      whatsappEnabled: true,
      whatsappPhoneNumberId: "phone-1",
    });
    mocks.decryptWhatsAppConfig.mockReturnValue({
      apiToken: "decrypted-token",
      businessId: "biz-1",
      phoneNumberId: "phone-1",
    });
    mocks.sendWhatsApp.mockResolvedValue({
      error: "meta down",
      metaError: { category: "meta_unavailable", fbtraceId: "trace-fake" },
      success: false,
    });
    mocks.findCustomerByPhone.mockResolvedValue({
      phone: "05551234567",
      whatsappConsent: true,
    });
    mocks.transitionOutboxEntry.mockResolvedValue(1);
    mocks.findConversationIdForOutboundFailure.mockResolvedValue("conv-frozen");
    mocks.recordOutboundMessage.mockResolvedValue({
      messageId: "actual-message",
    });

    if (inboxResult === "no message") {
      mocks.recordOutboundMessage.mockReset();
      mocks.recordOutboundMessage.mockResolvedValue(null);
    } else if (
      inboxResult === "write rejected" ||
      inboxResult === "lookup rejected then write rejected"
    ) {
      mocks.recordOutboundMessage.mockReset();
      mocks.recordOutboundMessage.mockRejectedValue(
        new Error("inbox write failed")
      );
    }

    if (inboxResult === "lookup rejected then write rejected") {
      mocks.findConversationIdForOutboundFailure.mockRejectedValueOnce(
        new Error("conversation lookup failed")
      );

      await processOutbox(prisma);

      expect(mocks.sendWhatsApp).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      expect(mocks.transitionOutboxEntry).toHaveBeenCalledExactlyOnceWith(
        prisma,
        "out-terminal-failed",
        OutboxStatus.QUEUED,
        expect.objectContaining({
          nextRetryAt: expect.any(Date),
          status: OutboxStatus.QUEUED,
        })
      );
      expect(
        mocks.transitionOutboxEntry.mock.calls[0]?.[3].nextRetryAt.getTime()
      ).toBeGreaterThan(Date.now());
      expect(mocks.transitionOutboxEntry.mock.calls[0]?.[3]).not.toHaveProperty(
        "retryCount"
      );
      mocks.transitionOutboxEntry.mockClear();
      mocks.findConversationIdForOutboundFailure.mockClear();
    }

    await processOutbox(prisma);

    expect(mocks.sendWhatsApp).toHaveBeenCalledTimes(1);
    if (inboxResult === "inbox disabled") {
      expect(mocks.transitionOutboxEntry).toHaveBeenCalledExactlyOnceWith(
        prisma,
        "out-terminal-failed",
        OutboxStatus.QUEUED,
        expect.objectContaining({
          failureCategory: "meta_unavailable",
          failureFbtraceId: "trace-fake",
          failureInboxChannel: "whatsapp",
          status: OutboxStatus.FAILED,
        })
      );
      expect(transaction).not.toHaveBeenCalled();
      expect(mocks.recordOutboundMessage).not.toHaveBeenCalled();
      expect(mocks.updateOutboxEntry).not.toHaveBeenCalled();
      expect(mocks.transitionOutboxEntry.mock.calls[0]?.[3]).not.toHaveProperty(
        "inboxMessageId"
      );
      expect(mocks.findConversationIdForOutboundFailure).not.toHaveBeenCalled();
      return;
    }

    // A liquidação adiada usa a conversa resolvida antes do envio (#330).
    expect(
      mocks.findConversationIdForOutboundFailure
    ).toHaveBeenCalledExactlyOnceWith(prisma, "whatsapp", "05551234567");
    expect(mocks.findConversationIdForOutboundFailure).toHaveBeenCalledBefore(
      mocks.sendWhatsApp
    );
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(mocks.recordOutboundMessage).toHaveBeenCalledWith(
      tx,
      expect.anything(),
      expect.objectContaining({
        businessMessageId: expect.any(String),
        deliveryStatus: "FAILED",
        externalId: "outbox:out-terminal-failed",
        inTransaction: true,
        waErrorCategory: "meta_unavailable",
        waErrorFbtraceId: "trace-fake",
      })
    );
    if (inboxResult === "recorded") {
      expect(mocks.transitionOutboxEntry).toHaveBeenCalledTimes(1);
      expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
        tx,
        "out-terminal-failed",
        OutboxStatus.QUEUED,
        expect.objectContaining({
          failureCategory: "meta_unavailable",
          failureFbtraceId: "trace-fake",
          failureInboxChannel: "whatsapp",
          status: OutboxStatus.FAILED,
        })
      );
      expect(mocks.updateOutboxEntry).toHaveBeenCalledWith(
        tx,
        { id: "out-terminal-failed" },
        { inboxMessageId: "actual-message" }
      );
      return;
    }

    // Inbox em baixo na recusa terminal (#335): a entrada passa MESMO a
    // FAILED numa escrita independente — nunca volta a QUEUED, nunca é
    // reenviada — e fica marcada para a via de liquidação adiada com a
    // conversa congelada e o id de mensagem pré-atribuído.
    expect(mocks.transitionOutboxEntry).toHaveBeenCalledTimes(2);
    const independent = mocks.transitionOutboxEntry.mock.calls[1];
    expect(independent?.[0]).toBe(prisma);
    expect(independent?.[1]).toBe("out-terminal-failed");
    expect(independent?.[2]).toBe(OutboxStatus.QUEUED);
    expect(independent?.[3]).toMatchObject({
      failureCategory: "meta_unavailable",
      failureConversationId: "conv-frozen",
      failureFbtraceId: "trace-fake",
      inboxMessageId: expect.any(String),
      inboxRecordNextAttemptAt: expect.any(Date),
      inboxRecordPendingAt: expect.any(Date),
      nextRetryAt: null,
      status: OutboxStatus.FAILED,
    });
    // A escrita inicial revertida não grava nada — updateOutboxEntry nunca
    // correu dentro da transação abortada.
    expect(mocks.updateOutboxEntry).not.toHaveBeenCalled();
  });

  it("recusa terminal sem conversa existente fica FAILED sem liquidação adiada", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-terminal-noconv",
        channel: "WHATSAPP",
        recipientPhone: "05551234567",
        renderedBody: "Hello",
        retryCount: 3,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      ...WA_PRO,
      cloudEntitlements: ["whatsapp-bot", "ai-inbox"],
      countryCode: "PT",
      whatsappApiTokenEncrypted: "enc-token",
      whatsappBusinessId: "biz-1",
      whatsappEnabled: true,
      whatsappPhoneNumberId: "phone-1",
    });
    mocks.decryptWhatsAppConfig.mockReturnValue({
      apiToken: "decrypted-token",
      businessId: "biz-1",
      phoneNumberId: "phone-1",
    });
    mocks.sendWhatsApp.mockResolvedValue({
      error: "meta down",
      metaError: { category: "meta_unavailable", fbtraceId: "trace-fake" },
      success: false,
    });
    mocks.findCustomerByPhone.mockResolvedValue({
      phone: "05551234567",
      whatsappConsent: true,
    });
    mocks.transitionOutboxEntry.mockResolvedValue(1);
    mocks.findConversationIdForOutboundFailure.mockResolvedValue(null);
    mocks.recordOutboundMessage.mockRejectedValue(
      new Error("inbox write failed")
    );

    await processOutbox(prisma);

    expect(mocks.sendWhatsApp).toHaveBeenCalledTimes(1);
    const independent = mocks.transitionOutboxEntry.mock.calls[1];
    expect(independent?.[0]).toBe(prisma);
    expect(independent?.[3]).toMatchObject({
      nextRetryAt: null,
      status: OutboxStatus.FAILED,
    });
    expect(independent?.[3]).not.toHaveProperty("inboxRecordPendingAt");
    expect(independent?.[3]).not.toHaveProperty("failureConversationId");
  });

  it("does nothing when no pending entries exist", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([]);

    await processOutbox(prisma);

    expect(mocks.findShopSettingsUnique).not.toHaveBeenCalled();
    expect(mocks.sendWhatsApp).not.toHaveBeenCalled();
    expect(mocks.transitionOutboxEntry).not.toHaveBeenCalled();
  });

  it("cancels WhatsApp entries when shop settings are missing", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-4",
        channel: "WHATSAPP",
        recipientPhone: "05551234567",
        renderedBody: "Hello",
        retryCount: 0,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue(null);

    await processOutbox(prisma);

    expect(mocks.sendWhatsApp).not.toHaveBeenCalled();
    // Sem canal resolvido o entry e cancelado — deixa-lo QUEUED
    // re-selecionava-o a cada poll de 5s para sempre.
    expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
      prisma,
      "out-4",
      OutboxStatus.QUEUED,
      expect.objectContaining({
        error: expect.stringContaining("unavailable"),
        status: OutboxStatus.CANCELLED,
      })
    );
  });

  it("cancels the entry when WhatsApp credentials fail to decrypt", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-5",
        channel: "WHATSAPP",
        recipientPhone: "05551234567",
        renderedBody: "Hello",
        retryCount: 0,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      ...WA_PRO,
      whatsappApiTokenEncrypted: "enc-token",
      whatsappBusinessId: "biz-1",
      whatsappEnabled: true,
      whatsappPhoneNumberId: "phone-1",
    });
    mocks.decryptWhatsAppConfig.mockReturnValue(null);

    await processOutbox(prisma);

    expect(mocks.sendWhatsApp).not.toHaveBeenCalled();
    expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
      prisma,
      "out-5",
      OutboxStatus.QUEUED,
      expect.objectContaining({
        error: expect.stringContaining("unavailable"),
        status: OutboxStatus.CANCELLED,
      })
    );
  });

  it("cancels the entry when WhatsApp is disabled even with credentials", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-6",
        channel: "WHATSAPP",
        recipientPhone: "05551234567",
        renderedBody: "Hello",
        retryCount: 0,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      ...WA_PRO,
      whatsappApiTokenEncrypted: "enc-token",
      whatsappBusinessId: "biz-1",
      whatsappEnabled: false,
      whatsappPhoneNumberId: "phone-1",
    });

    await processOutbox(prisma);

    expect(mocks.decryptWhatsAppConfig).not.toHaveBeenCalled();
    expect(mocks.sendWhatsApp).not.toHaveBeenCalled();
    expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
      prisma,
      "out-6",
      OutboxStatus.QUEUED,
      expect.objectContaining({
        error: expect.stringContaining("unavailable"),
        status: OutboxStatus.CANCELLED,
      })
    );
  });

  it("cancels a queued WHATSAPP entry when whatsapp-bot was revoked", async () => {
    // Credenciais validas e canal ligado, mas o entitlement expirou —
    // a entrada morre CANCELLED em vez de retentar ate a revogacao
    // voltar atras (comportamento definitivo, nao starvation).
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-revoked",
        channel: "WHATSAPP",
        createdAt: new Date(),
        recipientPhone: "05551234567",
        renderedBody: "Hello",
        retryCount: 0,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      cloudEntitlements: [],
      cloudSyncedAt: new Date(),
      countryCode: "PT",
      whatsappApiTokenEncrypted: "enc-token",
      whatsappBusinessId: "biz-1",
      whatsappEnabled: true,
      whatsappPhoneNumberId: "phone-1",
    });

    await processOutbox(prisma);

    expect(mocks.decryptWhatsAppConfig).not.toHaveBeenCalled();
    expect(mocks.sendWhatsApp).not.toHaveBeenCalled();
    expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
      prisma,
      "out-revoked",
      OutboxStatus.QUEUED,
      expect.objectContaining({
        error: expect.stringContaining("unavailable"),
        status: OutboxStatus.CANCELLED,
      })
    );
  });

  it("sends pending SMS entries through the gateway when entitled", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-sms",
        channel: "SMS",
        recipientPhone: "0912345678",
        renderedBody: "Reparação pronta",
        retryCount: 0,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      cloudEntitlements: ["sms"],
      cloudSyncedAt: new Date(),
      countryCode: "PT",
      smsEnabled: true,
      smsGatewayPasswordEncrypted: "v1:enc",
      smsGatewayUrl: "http://192.168.1.50:8080",
      smsGatewayUser: "sms",
    });
    mocks.decryptSmsConfig.mockReturnValue({
      password: "p",
      url: "http://192.168.1.50:8080",
      user: "sms",
    });
    mocks.sendSms.mockResolvedValue({ success: true });
    mocks.findCustomerByPhone.mockResolvedValue({
      phone: "0912345678",
      whatsappConsent: true,
    });

    await processOutbox(prisma);

    expect(mocks.sendSms).toHaveBeenCalledWith(
      { password: "p", url: "http://192.168.1.50:8080", user: "sms" },
      "0912345678",
      "Reparação pronta",
      "PT"
    );
    expect(mocks.sendWhatsApp).not.toHaveBeenCalled();
    expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
      prisma,
      "out-sms",
      OutboxStatus.QUEUED,
      expect.objectContaining({ status: OutboxStatus.SENT })
    );
  });

  it("after the Meta sunset without consent, no direct/local WhatsApp is sent and SMS remains the reserve channel", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-wa-sunset",
        channel: "WHATSAPP",
        createdAt: new Date(),
        recipientPhone: "0912345678",
        renderedBody: "Reparação pronta",
        retryCount: 0,
      },
      {
        id: "out-sms-reserve",
        channel: "SMS",
        createdAt: new Date(),
        recipientPhone: "0912345678",
        renderedBody: "Reparação pronta",
        retryCount: 0,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      cloudEntitlements: ["sms", "whatsapp-bot"],
      cloudSyncedAt: new Date(),
      countryCode: "PT",
      smsEnabled: true,
      smsGatewayPasswordEncrypted: "v1:enc",
      smsGatewayUrl: "http://192.168.1.50:8080",
      smsGatewayUser: "sms",
      whatsappApiTokenEncrypted: "enc-token",
      whatsappBusinessId: "biz-1",
      whatsappCloudConsentAt: null,
      whatsappEnabled: true,
      whatsappLocalDeprecationStartedAt: new Date(
        Date.now() - 31 * 24 * 60 * 60 * 1000
      ),
      whatsappPhoneNumberId: "phone-1",
    });
    mocks.decryptSmsConfig.mockReturnValue({
      password: "p",
      url: "http://192.168.1.50:8080",
      user: "sms",
    });
    mocks.sendSms.mockResolvedValue({ success: true });
    mocks.findCustomerByPhone.mockResolvedValue({
      phone: "0912345678",
      whatsappConsent: true,
    });

    await processOutbox(prisma);

    expect(mocks.decryptWhatsAppConfig).not.toHaveBeenCalled();
    expect(mocks.sendWhatsApp).not.toHaveBeenCalled();
    expect(mocks.sendWhatsAppTemplate).not.toHaveBeenCalled();
    expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
      prisma,
      "out-wa-sunset",
      OutboxStatus.QUEUED,
      expect.objectContaining({
        error: expect.stringContaining("unavailable"),
        status: OutboxStatus.CANCELLED,
      })
    );
    expect(mocks.sendSms).toHaveBeenCalledWith(
      { password: "p", url: "http://192.168.1.50:8080", user: "sms" },
      "0912345678",
      "Reparação pronta",
      "PT"
    );
    expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
      prisma,
      "out-sms-reserve",
      OutboxStatus.QUEUED,
      expect.objectContaining({ status: OutboxStatus.SENT })
    );
  });

  it("cancels SMS entries without the sms module (LAN is also Pro)", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-sms2",
        channel: "SMS",
        recipientPhone: "0912345678",
        renderedBody: "hi",
        retryCount: 0,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      cloudEntitlements: [],
      cloudSyncedAt: new Date(),
      smsEnabled: true,
      smsGatewayPasswordEncrypted: "v1:enc",
      smsGatewayUrl: "http://192.168.1.50:8080",
      smsGatewayUser: "sms",
    });
    mocks.decryptSmsConfig.mockReturnValue({
      password: "p",
      url: "http://192.168.1.50:8080",
      user: "sms",
    });
    mocks.sendSms.mockResolvedValue({ success: true });
    mocks.findCustomerByPhone.mockResolvedValue({
      phone: "0912345678",
      whatsappConsent: true,
    });

    await processOutbox(prisma);

    expect(mocks.decryptSmsConfig).not.toHaveBeenCalled();
    expect(mocks.sendSms).not.toHaveBeenCalled();
    expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
      prisma,
      "out-sms2",
      OutboxStatus.QUEUED,
      expect.objectContaining({
        error: expect.stringContaining("unavailable"),
        status: OutboxStatus.CANCELLED,
      })
    );
  });

  it("cancels SMS entries when the module cache is stale (>24h)", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-sms-stale",
        channel: "SMS",
        recipientPhone: "0912345678",
        renderedBody: "hi",
        retryCount: 0,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      cloudEntitlements: ["sms"],
      cloudSyncedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      smsEnabled: true,
      smsGatewayPasswordEncrypted: "v1:enc",
      smsGatewayUrl: "http://192.168.1.50:8080",
      smsGatewayUser: "sms",
    });

    await processOutbox(prisma);

    expect(mocks.decryptSmsConfig).not.toHaveBeenCalled();
    expect(mocks.sendSms).not.toHaveBeenCalled();
    expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
      prisma,
      "out-sms-stale",
      OutboxStatus.QUEUED,
      expect.objectContaining({
        error: expect.stringContaining("unavailable"),
        status: OutboxStatus.CANCELLED,
      })
    );
  });

  it("cancels entries older than 24h instead of sending them", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-7",
        channel: "WHATSAPP",
        createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
        recipientPhone: "05551234567",
        renderedBody: "Stale status update",
        retryCount: 0,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      ...WA_PRO,
      countryCode: "PT",
      whatsappApiTokenEncrypted: "enc-token",
      whatsappBusinessId: "biz-1",
      whatsappEnabled: true,
      whatsappPhoneNumberId: "phone-1",
    });
    mocks.decryptWhatsAppConfig.mockReturnValue({
      apiToken: "decrypted-token",
      businessId: "biz-1",
      phoneNumberId: "phone-1",
    });
    mocks.transitionOutboxEntry.mockResolvedValue(1);

    await processOutbox(prisma);

    expect(mocks.sendWhatsApp).not.toHaveBeenCalled();
    expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
      prisma,
      "out-7",
      OutboxStatus.QUEUED,
      expect.objectContaining({
        error: expect.stringContaining("Expired"),
        status: OutboxStatus.CANCELLED,
      })
    );
  });

  it("cancels a signing link whose session deadline already passed", async () => {
    // Fresh entry (<24h) but past its deliverBy — a signing session dies in
    // minutes, so the generic age cutoff alone would deliver a dead link.
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-8",
        channel: "WHATSAPP",
        createdAt: new Date(),
        deliverBy: new Date(Date.now() - 60_000),
        recipientPhone: "05551234567",
        renderedBody: "Sign: https://x/sign/abc",
        retryCount: 2,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      ...WA_PRO,
      countryCode: "PT",
      whatsappApiTokenEncrypted: "enc-token",
      whatsappBusinessId: "biz-1",
      whatsappEnabled: true,
      whatsappPhoneNumberId: "phone-1",
    });
    mocks.transitionOutboxEntry.mockResolvedValue(1);

    await processOutbox(prisma);

    expect(mocks.sendWhatsApp).not.toHaveBeenCalled();
    expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
      prisma,
      "out-8",
      OutboxStatus.QUEUED,
      expect.objectContaining({ status: OutboxStatus.CANCELLED })
    );
  });

  it("reordena os params pelos {{var}} do corpo atual após edição aprovada", async () => {
    // Regressão Devin r8: a mensagem foi enfileirada com o corpo
    // «Cliente {{customerName}}, oficina {{shopName}}»; a loja editou
    // para «Oficina {{shopName}}, cliente {{customerName}}» e a Meta
    // aprovou a nova versão. Enviar os params na ordem antiga trocava
    // os valores («Oficina Maria, cliente Oficina Central»).
    const tplFindFirst = vi.fn(async () => ({
      body: "Oficina {{shopName}}, cliente {{customerName}}.",
    }));
    const p = {
      notificationTemplate: { findFirst: tplFindFirst },
    } as never;
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-reorder",
        channel: "WHATSAPP",
        createdAt: new Date(),
        recipientPhone: "05551234567",
        renderedBody: "Oficina Oficina Central, cliente Maria.",
        retryCount: 0,
        status: OutboxStatus.QUEUED,
        templateName: "job_ready",
        templateParams: {
          params: ["Maria", "Oficina Central"], // ordem antiga
          vars: { customerName: "Maria", shopName: "Oficina Central" },
        },
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      ...WA_PRO,
      countryCode: "PT",
      whatsappApiTokenEncrypted: "enc-token",
      whatsappBusinessId: "biz-1",
      whatsappEnabled: true,
      whatsappPhoneNumberId: "phone-1",
      whatsappTemplatesJson: { job_ready: { status: "APPROVED" } },
    });
    mocks.decryptWhatsAppConfig.mockReturnValue({
      apiToken: "decrypted-token",
      businessId: "biz-1",
      phoneNumberId: "phone-1",
    });
    mocks.sendWhatsAppTemplate.mockResolvedValue({ success: true });
    mocks.findCustomerByPhone.mockResolvedValue({
      phone: "05551234567",
      whatsappConsent: true,
    });
    mocks.transitionOutboxEntry.mockResolvedValue(1);

    await processOutbox(p);

    // Params reordenados para a versão aprovada — shopName primeiro.
    expect(mocks.sendWhatsAppTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ phoneNumberId: "phone-1" }),
      "05551234567",
      "job_ready",
      "pt_PT",
      ["Oficina Central", "Maria"],
      "PT"
    );
  });

  it("params posicionais em formato antigo enviam-se tal como gravados", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-legacy",
        channel: "WHATSAPP",
        createdAt: new Date(),
        recipientPhone: "05551234567",
        renderedBody: "Hello",
        retryCount: 0,
        status: OutboxStatus.QUEUED,
        templateName: "job_ready",
        templateParams: ["A", "B"],
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      ...WA_PRO,
      countryCode: "PT",
      whatsappApiTokenEncrypted: "enc-token",
      whatsappBusinessId: "biz-1",
      whatsappEnabled: true,
      whatsappPhoneNumberId: "phone-1",
      whatsappTemplatesJson: { job_ready: { status: "APPROVED" } },
    });
    mocks.decryptWhatsAppConfig.mockReturnValue({
      apiToken: "decrypted-token",
      businessId: "biz-1",
      phoneNumberId: "phone-1",
    });
    mocks.sendWhatsAppTemplate.mockResolvedValue({ success: true });
    mocks.findCustomerByPhone.mockResolvedValue({
      phone: "05551234567",
      whatsappConsent: true,
    });
    mocks.transitionOutboxEntry.mockResolvedValue(1);

    await processOutbox(prisma);

    expect(mocks.sendWhatsAppTemplate).toHaveBeenCalledWith(
      expect.anything(),
      "05551234567",
      "job_ready",
      "pt_PT",
      ["A", "B"],
      "PT"
    );
  });

  it("modo local envia o template pelo nome sem exigir APPROVED (Pro local)", async () => {
    // Sem sync local, o estado persistido não existe — a app manda o
    // template na mesma e a Meta rejeita o que faltar como erro normal.
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-local-tpl",
        channel: "WHATSAPP",
        createdAt: new Date(),
        recipientPhone: "05551234567",
        renderedBody: "Hello",
        retryCount: 0,
        status: OutboxStatus.QUEUED,
        templateName: "job_ready",
        templateParams: ["A"],
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      ...WA_PRO,
      countryCode: "PT",
      whatsappApiTokenEncrypted: "enc-token",
      whatsappBusinessId: "biz-1",
      whatsappEnabled: true,
      whatsappPhoneNumberId: "phone-1",
      // Estado PENDING persistido — ignorado em modo local.
      whatsappTemplatesJson: { job_ready: { status: "PENDING" } },
    });
    mocks.decryptWhatsAppConfig.mockReturnValue({
      apiToken: "decrypted-token",
      businessId: "biz-1",
      phoneNumberId: "phone-1",
    });
    mocks.sendWhatsAppTemplate.mockResolvedValue({ success: true });
    mocks.findCustomerByPhone.mockResolvedValue({
      phone: "05551234567",
      whatsappConsent: true,
    });
    mocks.transitionOutboxEntry.mockResolvedValue(1);

    await processOutbox(prisma);

    // Envia pelo nome — não adia por causa do estado persistido.
    expect(mocks.sendWhatsAppTemplate).toHaveBeenCalledWith(
      expect.anything(),
      "05551234567",
      "job_ready",
      "pt_PT",
      ["A"],
      "PT"
    );
    expect(mocks.transitionOutboxEntry).toHaveBeenCalledWith(
      prisma,
      "out-local-tpl",
      OutboxStatus.QUEUED,
      expect.objectContaining({ status: OutboxStatus.SENT })
    );
  });

  it("still sends an entry whose deliverBy is in the future", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        id: "out-9",
        channel: "WHATSAPP",
        createdAt: new Date(),
        deliverBy: new Date(Date.now() + 10 * 60_000),
        recipientPhone: "05551234567",
        renderedBody: "Sign: https://x/sign/abc",
        retryCount: 0,
      },
    ]);
    mocks.findShopSettingsUnique.mockResolvedValue({
      ...WA_PRO,
      countryCode: "PT",
      whatsappApiTokenEncrypted: "enc-token",
      whatsappBusinessId: "biz-1",
      whatsappEnabled: true,
      whatsappPhoneNumberId: "phone-1",
    });
    mocks.decryptWhatsAppConfig.mockReturnValue({
      apiToken: "decrypted-token",
      businessId: "biz-1",
      phoneNumberId: "phone-1",
    });
    mocks.sendWhatsApp.mockResolvedValue({ success: true });
    mocks.transitionOutboxEntry.mockResolvedValue(1);
    mocks.findCustomerByPhone.mockResolvedValue({
      phone: "05551234567",
      whatsappConsent: true,
    });

    await processOutbox(prisma);

    expect(mocks.sendWhatsApp).toHaveBeenCalledOnce();
  });
});

describe("reconcileFailedOutboxEntries", () => {
  const failedEntry = {
    channel: "WHATSAPP",
    createdAt: new Date("2026-12-01T10:00:00.000Z"),
    failureCategory: "recipient_not_on_whatsapp",
    failureCode: 131_030,
    failureFbtraceId: "trace-fake",
    failureInboxChannel: "whatsapp",
    failureRetryable: false,
    failureSubcode: null,
    id: "out-crash",
    inboxFailureRecordedAt: null,
    inboxMessageId: "msg-crash",
    recipientPhone: "05551234567",
    renderedBody: "Hello",
    retryCount: 3,
    status: OutboxStatus.FAILED,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findShopSettingsUnique.mockResolvedValue({
      cloudEntitlements: ["ai-inbox"],
      cloudSyncedAt: new Date(),
      whatsappTransport: "meta",
    });
    mocks.markOutboxFailureReconciled.mockResolvedValue(1);
    mocks.updateExistingOutboundFailure.mockResolvedValue(1);
  });

  it("atualiza uma mensagem existente para FAILED com os metadados da falha", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([failedEntry]);

    await reconcileFailedOutboxEntries(prisma);

    expect(mocks.findManyOutboxEntries).toHaveBeenCalledWith(
      prisma,
      {
        channel: "WHATSAPP",
        inboxFailureRecordedAt: null,
        inboxMessageId: { not: null },
        inboxRecordPendingAt: null,
        status: OutboxStatus.FAILED,
      },
      { createdAt: "asc" },
      10
    );
    expect(mocks.updateExistingOutboundFailure).toHaveBeenCalledWith(prisma, {
      businessMessageId: "msg-crash",
      waErrorCategory: "recipient_not_on_whatsapp",
      waErrorCode: 131_030,
      waErrorFbtraceId: "trace-fake",
      waErrorRetryable: false,
      waErrorSubcode: null,
    });
    expect(mocks.recordOutboundMessage).not.toHaveBeenCalled();
    expect(mocks.markOutboxFailureReconciled).toHaveBeenCalledWith(
      prisma,
      "out-crash",
      "msg-crash",
      expect.any(Date)
    );
  });

  it("mensagem apagada: não recria nada e marca a entrada como tratada", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([failedEntry]);
    mocks.updateExistingOutboundFailure.mockResolvedValue(0);

    await reconcileFailedOutboxEntries(prisma);

    expect(mocks.recordOutboundMessage).not.toHaveBeenCalled();
    expect(mocks.markOutboxFailureReconciled).toHaveBeenCalledWith(
      prisma,
      "out-crash",
      "msg-crash",
      expect.any(Date)
    );
  });

  it("não reconcilia uma falha sem inboxMessageId pré-atribuído", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      { ...failedEntry, inboxMessageId: null },
    ]);

    await reconcileFailedOutboxEntries(prisma);

    expect(mocks.updateExistingOutboundFailure).not.toHaveBeenCalled();
    expect(mocks.recordOutboundMessage).not.toHaveBeenCalled();
    expect(mocks.markOutboxFailureReconciled).not.toHaveBeenCalled();
  });

  it("uma segunda passagem já reconciliada não volta a gravar a conversa", async () => {
    mocks.findManyOutboxEntries
      .mockResolvedValueOnce([failedEntry])
      .mockResolvedValueOnce([]);

    await reconcileFailedOutboxEntries(prisma);
    await reconcileFailedOutboxEntries(prisma);

    expect(mocks.updateExistingOutboundFailure).toHaveBeenCalledTimes(1);
    expect(mocks.recordOutboundMessage).not.toHaveBeenCalled();
    expect(mocks.markOutboxFailureReconciled).toHaveBeenCalledTimes(1);
  });

  it("não volta a escrever quando a atualização encontra uma mensagem já resolvida", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([failedEntry]);
    mocks.updateExistingOutboundFailure.mockResolvedValue(0);

    await reconcileFailedOutboxEntries(prisma);

    expect(mocks.updateExistingOutboundFailure).toHaveBeenCalledTimes(1);
    expect(mocks.recordOutboundMessage).not.toHaveBeenCalled();
    expect(mocks.markOutboxFailureReconciled).toHaveBeenCalledWith(
      prisma,
      "out-crash",
      "msg-crash",
      expect.any(Date)
    );
  });
});

describe("settlePendingInboxRecords", () => {
  const pendingAt = new Date(Date.now() - 30 * 60 * 1000);
  const pendingEntry = {
    channel: "WHATSAPP",
    createdAt: new Date(Date.now() - 40 * 60 * 1000),
    failureCategory: "recipient_not_on_whatsapp",
    failureCode: 131_030,
    failureConversationId: "conv-frozen",
    failureFbtraceId: "trace-fake",
    failureInboxChannel: "whatsapp",
    failureRetryable: false,
    failureSubcode: null,
    id: "out-pending",
    inboxFailureRecordedAt: null,
    inboxMessageId: "msg-preassigned",
    inboxRecordNextAttemptAt: new Date(Date.now() - 60 * 1000),
    inboxRecordPendingAt: pendingAt,
    recipientPhone: "05551234567",
    renderedBody: "Hello",
    retryCount: 3,
    status: OutboxStatus.FAILED,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findShopSettingsUnique.mockResolvedValue({
      cloudEntitlements: ["ai-inbox"],
      cloudSyncedAt: new Date(),
      whatsappTransport: "meta",
    });
    mocks.recordDeferredOutboundFailure.mockResolvedValue("inserted");
    mocks.updateOutboxEntry.mockResolvedValue({});
  });

  it("inbox recuperada: insere na conversa congelada com o id pré-atribuído e liberta a entrada", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([pendingEntry]);

    await settlePendingInboxRecords(prisma);

    expect(mocks.findManyOutboxEntries).toHaveBeenCalledWith(
      prisma,
      {
        channel: "WHATSAPP",
        inboxRecordNextAttemptAt: { lte: expect.any(Date) },
        inboxRecordPendingAt: { not: null },
        status: OutboxStatus.FAILED,
      },
      { createdAt: "asc" },
      10
    );
    // A liquidação usa a identidade congelada no momento da falha (#330):
    // conversa por id, mensagem pelo id pré-atribuído, data da falha —
    // nunca o telefone/configuração atuais.
    expect(mocks.recordDeferredOutboundFailure).toHaveBeenCalledWith(prisma, {
      at: pendingAt,
      businessMessageId: "msg-preassigned",
      channel: "whatsapp",
      conversationId: "conv-frozen",
      externalId: "outbox:out-pending",
      text: "Hello",
      waErrorCategory: "recipient_not_on_whatsapp",
      waErrorCode: 131_030,
      waErrorFbtraceId: "trace-fake",
      waErrorRetryable: false,
      waErrorSubcode: null,
    });
    expect(mocks.updateOutboxEntry).toHaveBeenCalledWith(
      prisma,
      { id: "out-pending" },
      { inboxRecordNextAttemptAt: null, inboxRecordPendingAt: null }
    );
  });

  it("conversa apagada entretanto: desiste sem criar nada", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([pendingEntry]);
    mocks.recordDeferredOutboundFailure.mockResolvedValue(
      "missing-conversation"
    );

    await settlePendingInboxRecords(prisma);

    expect(mocks.recordDeferredOutboundFailure).toHaveBeenCalledTimes(1);
    expect(mocks.updateOutboxEntry).toHaveBeenCalledWith(
      prisma,
      { id: "out-pending" },
      { inboxRecordNextAttemptAt: null, inboxRecordPendingAt: null }
    );
  });

  it("mensagem já registada numa passagem anterior: não duplica e liberta", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([pendingEntry]);
    mocks.recordDeferredOutboundFailure.mockResolvedValue("already-recorded");

    await settlePendingInboxRecords(prisma);

    expect(mocks.recordDeferredOutboundFailure).toHaveBeenCalledTimes(1);
    expect(mocks.updateOutboxEntry).toHaveBeenCalledWith(
      prisma,
      { id: "out-pending" },
      { inboxRecordNextAttemptAt: null, inboxRecordPendingAt: null }
    );
  });

  it("24h decorridas: a entrada fica tratada sem tentar inserir", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        ...pendingEntry,
        inboxRecordPendingAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      },
    ]);

    await settlePendingInboxRecords(prisma);

    expect(mocks.recordDeferredOutboundFailure).not.toHaveBeenCalled();
    expect(mocks.updateOutboxEntry).toHaveBeenCalledWith(
      prisma,
      { id: "out-pending" },
      { inboxRecordNextAttemptAt: null, inboxRecordPendingAt: null }
    );
  });

  it("falha na liquidação: reagenda com backoff crescente sem libertar", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([pendingEntry]);
    mocks.recordDeferredOutboundFailure.mockRejectedValue(
      new Error("inbox still down")
    );

    await settlePendingInboxRecords(prisma);

    const reschedule = mocks.updateOutboxEntry.mock.calls.find(
      (call) =>
        call[2] &&
        typeof call[2] === "object" &&
        (call[2] as { inboxRecordNextAttemptAt?: unknown })
          .inboxRecordNextAttemptAt instanceof Date
    );
    expect(reschedule).toBeDefined();
    const nextAttempt = (reschedule?.[2] as { inboxRecordNextAttemptAt: Date })
      .inboxRecordNextAttemptAt;
    // 30min decorridos → backoff de 30min (cresce geometricamente até 4h).
    expect(nextAttempt.getTime()).toBeGreaterThan(Date.now() + 25 * 60 * 1000);
    expect(nextAttempt.getTime()).toBeLessThan(Date.now() + 35 * 60 * 1000);
    expect(reschedule?.[2]).not.toHaveProperty("inboxRecordPendingAt");
  });

  it("módulo ai-inbox desligado: não liquida nada", async () => {
    mocks.findShopSettingsUnique.mockResolvedValue({
      cloudEntitlements: [],
      cloudSyncedAt: new Date(),
    });

    await settlePendingInboxRecords(prisma);

    expect(mocks.findManyOutboxEntries).not.toHaveBeenCalled();
    expect(mocks.recordDeferredOutboundFailure).not.toHaveBeenCalled();
  });
});

describe("getOutboxLogs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns outbox entries ordered by createdAt desc", async () => {
    const now = new Date();
    const earlier = new Date(now.getTime() - 60_000);
    mocks.findManyOutboxEntries.mockResolvedValue([
      {
        channel: "WHATSAPP",
        createdAt: now,
        error: null,
        id: "out-2",
        jobId: "job-2",
        nextRetryAt: null,
        recipientPhone: "05551111111",
        renderedBody: "Recent",
        retryCount: 0,
        status: OutboxStatus.SENT,
        templateName: "job-ready",
      },
      {
        channel: "WHATSAPP",
        createdAt: earlier,
        error: "Send failed: rate limited",
        id: "out-1",
        jobId: null,
        nextRetryAt: null,
        recipientPhone: "05550000000",
        renderedBody: "Older",
        retryCount: 3,
        status: OutboxStatus.FAILED,
        templateName: "job-delayed",
      },
    ]);

    const logs = await getOutboxLogs(prisma);

    expect(mocks.findManyOutboxEntries).toHaveBeenCalledWith(
      prisma,
      {},
      { createdAt: "desc" },
      50
    );
    expect(logs).toHaveLength(2);
    expect(logs[0]).toEqual({
      channel: "WHATSAPP",
      createdAt: now,
      error: null,
      id: "out-2",
      jobId: "job-2",
      nextRetryAt: null,
      renderedBody: "Recent",
      recipientPhone: "05551111111",
      retryCount: 0,
      status: OutboxStatus.SENT,
      templateName: "job-ready",
    });
    expect(logs[1]).toEqual({
      channel: "WHATSAPP",
      createdAt: earlier,
      error: "Send failed: rate limited",
      id: "out-1",
      jobId: null,
      nextRetryAt: null,
      renderedBody: "Older",
      recipientPhone: "05550000000",
      retryCount: 3,
      status: OutboxStatus.FAILED,
      templateName: "job-delayed",
    });
  });

  it("respects custom limit", async () => {
    mocks.findManyOutboxEntries.mockResolvedValue([]);

    await getOutboxLogs(prisma, 10);

    expect(mocks.findManyOutboxEntries).toHaveBeenCalledWith(
      prisma,
      {},
      { createdAt: "desc" },
      10
    );
  });
});
