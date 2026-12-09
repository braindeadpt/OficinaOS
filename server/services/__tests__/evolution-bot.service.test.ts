import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  decryptSecret: vi.fn((v: string) => (v.startsWith("enc:") ? v.slice(4) : v)),
  escalateToStaff: vi.fn(() => Promise.resolve()),
  findCustomersByPhone: vi.fn(
    async (): Promise<{ id: string; name: string }[]> => [
      { id: "c1", name: "Cliente" },
    ]
  ),
  getEvolutionState: vi.fn(async () => "open"),
  getOrCreateShopSettings: vi.fn(),
  handleInboundMessage: vi.fn(async (_ctx, _msg, t) => {
    await t.send("resposta");
    return { reply: { text: "resposta" }, sent: true };
  }),
  sendEvolutionPresence: vi.fn(() => Promise.resolve()),
  sendEvolutionText: vi.fn(
    async (): Promise<{
      error?: string;
      success: boolean;
      uncertain?: boolean;
    }> => ({
      success: true,
    })
  ),
  updateSettings: vi.fn(async () => ({})),
  updateManySettings: vi.fn(async () => ({ count: 1 })),
}));

vi.mock("../../lib/crypto.js", () => ({
  decryptSecret: mocks.decryptSecret,
}));

vi.mock("../../repositories/settings.repository.js", () => ({
  getOrCreateShopSettings: mocks.getOrCreateShopSettings,
}));

vi.mock("../bot-intents.js", async (importOriginal) => ({
  ...(await importOriginal()),
  escalateToStaff: mocks.escalateToStaff,
  findCustomersByPhone: mocks.findCustomersByPhone,
  handleInboundMessage: mocks.handleInboundMessage,
}));

vi.mock("../evolution.service.js", () => ({
  getEvolutionState: mocks.getEvolutionState,
  sendEvolutionPresence: mocks.sendEvolutionPresence,
  sendEvolutionText: mocks.sendEvolutionText,
}));

import {
  handleEvolutionInbound,
  sendViaEvolutionAntiBan,
  suspendEvolutionBotIfSessionClosed,
} from "../evolution-bot.service.js";

const prisma = {
  botInboundReceipt: { findUnique: vi.fn(async () => null) },
  shopSettings: {
    update: mocks.updateSettings,
    updateMany: mocks.updateManySettings,
  },
} as never;
const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as never;

const SETTINGS = {
  cloudEntitlements: ["whatsapp-bot"],
  // isModuleEnabled exige cache fresco (<24 h) — sem isto o gate fecha.
  cloudSyncedAt: new Date(),
  cloudShopTokenEncrypted: "enc:shop-token",
  evolutionApiKeyEncrypted: "enc:evo-key",
  evolutionInstance: "oficinaos",
  evolutionUrl: "http://evo:8080",
  whatsappBotDailyCap: 200,
  whatsappBotDisclaimerAt: new Date(),
  whatsappEnabled: true,
  whatsappTransport: "evolution",
};

function envelope(over: Record<string, unknown> = {}) {
  return {
    data: {
      key: {
        fromMe: false,
        id: `msg-${Math.random().toString(36).slice(2)}`,
        remoteJid: "351912345678@s.whatsapp.net",
      },
      message: { conversation: "Olá, como está a reparação?" },
      messageTimestamp: Math.floor(Date.now() / 1000),
      messageType: "conversation",
      ...over,
    },
    event: "messages.upsert",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // O send do bot espera 3–8 s (presença "a escrever…") — timers falsos
  // avançam o relógio sem atrasar a suite.
  vi.useFakeTimers();
  mocks.getOrCreateShopSettings.mockResolvedValue({ ...SETTINGS });
  // mockResolvedValue persiste entre testes — repõe os defaults.
  mocks.findCustomersByPhone.mockResolvedValue([{ id: "c1", name: "Cliente" }]);
  mocks.sendEvolutionText.mockResolvedValue({ success: true });
  mocks.getEvolutionState.mockResolvedValue("open");
});

afterEach(() => {
  vi.useRealTimers();
});

it.each([
  true,
  false,
])("checks the claim after presence and delay (valid=%s)", async (valid) => {
  let authorized = true;
  const result = sendViaEvolutionAntiBan(
    prisma,
    log,
    { apiKey: "test", baseUrl: "http://evo", instance: "test" },
    "351912345000",
    "reply",
    200,
    undefined,
    async () => authorized
  ).then((result) => result.success);
  expect(mocks.sendEvolutionPresence).toHaveBeenCalledOnce();
  expect(mocks.sendEvolutionText).not.toHaveBeenCalled();
  authorized = valid;
  await vi.runAllTimersAsync();
  expect(await result).toBe(valid);
  expect(mocks.sendEvolutionText).toHaveBeenCalledTimes(valid ? 1 : 0);
});

it("PARAR antes da presença não envia «a escrever…» nem mensagem", async () => {
  const beforePresence = vi.fn(async () => false);
  const beforeSend = vi.fn(async () => true);
  const result = await sendViaEvolutionAntiBan(
    prisma,
    log,
    { apiKey: "test", baseUrl: "http://evo", instance: "test" },
    "351912345000",
    "reply",
    200,
    undefined,
    beforeSend,
    "bot",
    beforePresence
  );
  expect(result).toMatchObject({
    error: "cancelado",
    preSendFailure: true,
    success: false,
  });
  expect(beforePresence).toHaveBeenCalledOnce();
  expect(beforeSend).not.toHaveBeenCalled();
  expect(mocks.sendEvolutionPresence).not.toHaveBeenCalled();
  expect(mocks.sendEvolutionText).not.toHaveBeenCalled();
});

it("usa baldes horários separados para staff e respostas automáticas", async () => {
  const phone = `351${Math.floor(Math.random() * 1_000_000_000)
    .toString()
    .padStart(9, "0")}`;
  const sendOnce = async (bucket: "bot" | "staff") => {
    const pending = sendViaEvolutionAntiBan(
      prisma,
      log,
      { apiKey: "test", baseUrl: "http://evo", instance: "test" },
      phone,
      "reply",
      200,
      undefined,
      async () => true,
      bucket
    );
    await vi.runAllTimersAsync();
    return pending;
  };
  for (let index = 0; index < 10; index++) {
    await expect(sendOnce("staff")).resolves.toMatchObject({
      success: true,
    });
  }
  await expect(sendOnce("staff")).resolves.toMatchObject({
    error: "limite_horario_evolution",
    success: false,
  });
  await expect(sendOnce("bot")).resolves.toMatchObject({ success: true });
});

it("propaga uma falta de resposta da Evolution como entrega incerta", async () => {
  mocks.sendEvolutionText.mockResolvedValueOnce({
    error: "Evolution API inacessível",
    success: false,
    uncertain: true,
  });
  const pending = sendViaEvolutionAntiBan(
    prisma,
    log,
    { apiKey: "test", baseUrl: "http://evo", instance: "test" },
    "351912345001",
    "reply",
    200,
    undefined,
    async () => true
  );
  await vi.runAllTimersAsync();
  await expect(pending).resolves.toMatchObject({
    success: false,
    uncertain: true,
  });
});

it("falha do transporte também consome a vaga diária anti-ban", async () => {
  vi.resetModules();
  const fresh = await import("../evolution-bot.service.js");
  mocks.getOrCreateShopSettings.mockResolvedValue({ ...SETTINGS });
  mocks.sendEvolutionText.mockResolvedValue({
    error: "rejeitado",
    success: false,
  });
  const config = { apiKey: "test", baseUrl: "http://evo", instance: "test" };
  const first = fresh.sendViaEvolutionAntiBan(
    prisma,
    log,
    config,
    "351912345009",
    "reply",
    1,
    undefined,
    async () => true
  );
  await vi.runAllTimersAsync();
  await expect(first).resolves.toMatchObject({ success: false });

  const second = fresh.sendViaEvolutionAntiBan(
    prisma,
    log,
    config,
    "351912345009",
    "reply",
    1,
    undefined,
    async () => true
  );
  await vi.runAllTimersAsync();
  await expect(second).resolves.toMatchObject({
    error: "teto_diario_evolution",
    success: false,
  });
  expect(mocks.sendEvolutionText).toHaveBeenCalledTimes(1);
});

describe("handleEvolutionInbound — gates", () => {
  it("sem termo do bot aceite → não processa", async () => {
    mocks.getOrCreateShopSettings.mockResolvedValue({
      ...SETTINGS,
      whatsappBotDisclaimerAt: null,
    });
    await handleEvolutionInbound(prisma, log, undefined, envelope());
    expect(mocks.handleInboundMessage).not.toHaveBeenCalled();
  });

  it("sem entitlement whatsapp-bot → não processa (grátis)", async () => {
    mocks.getOrCreateShopSettings.mockResolvedValue({
      ...SETTINGS,
      cloudEntitlements: [],
    });
    await handleEvolutionInbound(prisma, log, undefined, envelope());
    expect(mocks.handleInboundMessage).not.toHaveBeenCalled();
  });

  it("entitlement em cache expirado (>24 h) → não processa", async () => {
    mocks.getOrCreateShopSettings.mockResolvedValue({
      ...SETTINGS,
      cloudSyncedAt: new Date(Date.now() - 25 * 3600 * 1000),
    });
    await handleEvolutionInbound(prisma, log, undefined, envelope());
    expect(mocks.handleInboundMessage).not.toHaveBeenCalled();
  });

  it("suspenso por erro de sessão → não processa", async () => {
    mocks.getOrCreateShopSettings.mockResolvedValue({
      ...SETTINGS,
      whatsappBotSuspendedAt: new Date(),
    });
    await handleEvolutionInbound(prisma, log, undefined, envelope());
    expect(mocks.handleInboundMessage).not.toHaveBeenCalled();
  });
});

it("devolve retry quando um PARAR fica com cancelamento incompleto e aceita a reentrega", async () => {
  const env = envelope({
    key: {
      fromMe: false,
      id: "stop-cancel-retry",
      remoteJid: "351912345678@s.whatsapp.net",
    },
  });
  mocks.handleInboundMessage.mockImplementationOnce(
    async () =>
      ({
        receiptIncomplete: true,
        reply: { text: "" },
        sent: false,
      }) as never
  );
  await expect(
    handleEvolutionInbound(prisma, log, undefined, env)
  ).resolves.toBe(true);
  const redelivery = handleEvolutionInbound(prisma, log, undefined, env);
  await vi.runAllTimersAsync();
  await expect(redelivery).resolves.toBe(false);
  expect(mocks.handleInboundMessage).toHaveBeenCalledTimes(2);
});

describe("handleEvolutionInbound — proteções anti-ban", () => {
  it("ignora fromMe, grupos, broadcast e newsletter", async () => {
    for (const key of [
      { fromMe: true, id: "a", remoteJid: "351912345678@s.whatsapp.net" },
      { fromMe: false, id: "b", remoteJid: "120@g.us" },
      { fromMe: false, id: "c", remoteJid: "status@broadcast" },
      { fromMe: false, id: "d", remoteJid: "123@newsletter" },
    ]) {
      await handleEvolutionInbound(prisma, log, undefined, envelope({ key }));
    }
    expect(mocks.handleInboundMessage).not.toHaveBeenCalled();
    expect(mocks.escalateToStaff).not.toHaveBeenCalled();
  });

  it("deduplica pelo id da mensagem", async () => {
    const env = envelope({
      key: { id: "same-id", remoteJid: "351912345678@s.whatsapp.net" },
    });
    const p1 = handleEvolutionInbound(prisma, log, undefined, env);
    await vi.runAllTimersAsync();
    await p1;
    await handleEvolutionInbound(prisma, log, undefined, env);
    expect(mocks.handleInboundMessage).toHaveBeenCalledTimes(1);
  });

  it("DM por LID usa o telefone real de remoteJidAlt — não os dígitos do LID", async () => {
    // WhatsApp LID: o remoteJid vem «<lid>@lid» e os seus dígitos não
    // são o telefone — sem a troca o trabalhador nunca correspondia ao
    // staff e a resposta ia para um número inexistente.
    const env = envelope({
      key: {
        fromMe: false,
        id: `lid-${Math.random().toString(36).slice(2)}`,
        remoteJid: "100000000000000@lid",
        remoteJidAlt: "351912345678@s.whatsapp.net",
      },
    });
    const p = handleEvolutionInbound(prisma, log, undefined, env);
    await vi.runAllTimersAsync();
    await p;
    expect(mocks.handleInboundMessage).toHaveBeenCalledTimes(1);
    const msg = mocks.handleInboundMessage.mock.calls[0]?.[1] as {
      fromPhone: string;
    };
    expect(msg.fromPhone).toBe("+351912345678");
  });

  it("LID sem remoteJidAlt cai nos dígitos do LID — degradação documentada", async () => {
    // Sem o alt não há telefone real disponível — o lookup de staff
    // falha e a mensagem segue o caminho de número desconhecido.
    // Melhor isso do que nunca processar a DM.
    const env = envelope({
      key: {
        fromMe: false,
        id: `lid-noalt-${Math.random().toString(36).slice(2)}`,
        remoteJid: "100000000000000@lid",
      },
    });
    const p = handleEvolutionInbound(prisma, log, undefined, env);
    await vi.runAllTimersAsync();
    await p;
    expect(mocks.handleInboundMessage).toHaveBeenCalledTimes(1);
    const msg = mocks.handleInboundMessage.mock.calls[0]?.[1] as {
      fromPhone: string;
    };
    expect(msg.fromPhone).toBe("+100000000000000");
  });

  it("número desconhecido → notifica staff, sem resposta", async () => {
    mocks.findCustomersByPhone.mockResolvedValue([]);
    await handleEvolutionInbound(prisma, log, undefined, envelope());
    expect(mocks.handleInboundMessage).not.toHaveBeenCalled();
    expect(mocks.sendEvolutionText).not.toHaveBeenCalled();
    expect(mocks.escalateToStaff).toHaveBeenCalledTimes(1);
  });

  it("mensagem não-texto → escala ao staff sem resposta", async () => {
    await handleEvolutionInbound(
      prisma,
      log,
      undefined,
      envelope({ message: { imageMessage: {} }, messageType: "imageMessage" })
    );
    expect(mocks.handleInboundMessage).not.toHaveBeenCalled();
    expect(mocks.escalateToStaff).toHaveBeenCalledTimes(1);
  });

  it("responde com presença + atraso e limite de 10/h por número", async () => {
    const p = handleEvolutionInbound(prisma, log, undefined, envelope());
    // O send espera 3–8 s (presença "a escrever…") — esgota os timers.
    await vi.runAllTimersAsync();
    await p;
    const t = mocks.handleInboundMessage.mock.calls[0]?.[2] as {
      rateLimitPerHour?: number;
    };
    expect(t.rateLimitPerHour).toBe(10);
    expect(mocks.sendEvolutionPresence).toHaveBeenCalled();
    expect(mocks.sendEvolutionText).toHaveBeenCalled();
  });

  it("PARAR sem confirmação (acima do limite horário) devolve a vaga diária", async () => {
    // Módulo fresco — o dayCount de testes anteriores não interfere
    // num teto de 1 mensagem.
    vi.resetModules();
    const fresh = await import("../evolution-bot.service.js");
    mocks.getOrCreateShopSettings.mockResolvedValue({
      ...SETTINGS,
      whatsappBotDailyCap: 1,
    });
    // O pipeline gravou o opt-out mas suprimiu a confirmação —
    // texto vazio = nenhum envio ao cliente, vaga devolvida.
    mocks.handleInboundMessage.mockResolvedValueOnce({
      reply: { text: "" },
      sent: true,
    });
    const p1 = fresh.handleEvolutionInbound(prisma, log, undefined, envelope());
    await vi.runAllTimersAsync();
    await p1;
    // Com cap=1, uma segunda mensagem só processa se a vaga da
    // primeira tiver sido devolvida.
    const p2 = fresh.handleEvolutionInbound(prisma, log, undefined, envelope());
    await vi.runAllTimersAsync();
    await p2;
    expect(mocks.handleInboundMessage).toHaveBeenCalledTimes(2);
  });

  it("falha local antes do transporte devolve a vaga diária para a reentrega", async () => {
    vi.resetModules();
    const fresh = await import("../evolution-bot.service.js");
    mocks.getOrCreateShopSettings.mockResolvedValue({
      ...SETTINGS,
      whatsappBotDailyCap: 1,
    });
    mocks.handleInboundMessage.mockResolvedValueOnce({
      preSendFailure: true,
      receiptIncomplete: true,
      reply: { text: "resposta" },
      sent: false,
    } as never);
    const first = fresh.handleEvolutionInbound(
      prisma,
      log,
      undefined,
      envelope()
    );
    await vi.runAllTimersAsync();
    await first;

    const second = fresh.handleEvolutionInbound(
      prisma,
      log,
      undefined,
      envelope()
    );
    await vi.runAllTimersAsync();
    await second;
    expect(mocks.handleInboundMessage).toHaveBeenCalledTimes(2);
  });

  it("falha depois do transporte não devolve a vaga diária", async () => {
    vi.resetModules();
    const fresh = await import("../evolution-bot.service.js");
    mocks.getOrCreateShopSettings.mockResolvedValue({
      ...SETTINGS,
      whatsappBotDailyCap: 1,
    });
    mocks.handleInboundMessage.mockResolvedValueOnce({
      receiptIncomplete: true,
      reply: { text: "resposta" },
      sent: false,
    } as never);
    const first = fresh.handleEvolutionInbound(
      prisma,
      log,
      undefined,
      envelope()
    );
    await vi.runAllTimersAsync();
    await first;

    const second = fresh.handleEvolutionInbound(
      prisma,
      log,
      undefined,
      envelope()
    );
    await vi.runAllTimersAsync();
    await second;
    expect(mocks.handleInboundMessage).toHaveBeenCalledTimes(1);
  });

  it("marca dígitos internacionais da Evolution antes da normalização", async () => {
    const env = envelope({
      key: {
        fromMe: false,
        id: `intl-${Math.random().toString(36).slice(2)}`,
        remoteJid: "447911123456@s.whatsapp.net",
      },
    });
    const p = handleEvolutionInbound(prisma, log, undefined, env);
    await vi.runAllTimersAsync();
    await p;
    const msg = mocks.handleInboundMessage.mock.calls[0]?.[1] as {
      fromPhone: string;
    };
    expect(msg.fromPhone).toBe("+447911123456");
  });

  it("PARAR acima do teto diário revoga na mesma — envio suprimido", async () => {
    // Módulo fresco — dayCount/seenMessageIds limpos; cap=0 → teto já
    // excedido na primeira mensagem.
    vi.resetModules();
    const fresh = await import("../evolution-bot.service.js");
    mocks.getOrCreateShopSettings.mockResolvedValue({
      ...SETTINGS,
      whatsappBotDailyCap: 0,
    });
    await fresh.handleEvolutionInbound(
      prisma,
      log,
      undefined,
      envelope({ message: { conversation: "PARAR" } })
    );
    // O pipeline correu (a revogação é gravada dentro dele)…
    expect(mocks.handleInboundMessage).toHaveBeenCalledTimes(1);
    // …mas a confirmação não sai pela Evolution — send suprimido.
    expect(mocks.sendEvolutionText).not.toHaveBeenCalled();
    // Uma mensagem normal acima do teto nem chega ao pipeline.
    await fresh.handleEvolutionInbound(
      prisma,
      log,
      undefined,
      envelope({ message: { conversation: "estado" } })
    );
    expect(mocks.handleInboundMessage).toHaveBeenCalledTimes(1);
  });

  it("falha a ler o recibo de recuperação pede nova entrega sem correr o pipeline", async () => {
    mocks.getOrCreateShopSettings.mockResolvedValue({ ...SETTINGS });
    const lookup = (
      prisma as unknown as {
        botInboundReceipt: { findUnique: ReturnType<typeof vi.fn> };
      }
    ).botInboundReceipt.findUnique;
    lookup.mockRejectedValueOnce(new Error("db down"));

    await expect(
      handleEvolutionInbound(prisma, log, undefined, envelope())
    ).resolves.toBe(true);
    expect(mocks.handleInboundMessage).not.toHaveBeenCalled();
  });

  it("reentrega com submissão incerta recupera o recibo antes do teto diário", async () => {
    vi.resetModules();
    const fresh = await import("../evolution-bot.service.js");
    mocks.getOrCreateShopSettings.mockResolvedValue({
      ...SETTINGS,
      whatsappBotDailyCap: 0,
    });
    const lookup = (
      prisma as unknown as {
        botInboundReceipt: { findUnique: ReturnType<typeof vi.fn> };
      }
    ).botInboundReceipt.findUnique;
    lookup.mockResolvedValueOnce({
      handoffPendingAt: null,
      replyDoneAt: null,
      replyStartedAt: new Date(),
    });
    mocks.handleInboundMessage.mockImplementationOnce(
      async () =>
        ({
          reply: { text: "" },
          sent: true,
        }) as never
    );

    await expect(
      fresh.handleEvolutionInbound(prisma, log, undefined, envelope())
    ).resolves.toBe(false);

    // Mesmo com cap=0 a reparação do recibo correu; não houve nova vaga
    // nem nova tentativa no transporte.
    expect(mocks.handleInboundMessage).toHaveBeenCalledTimes(1);
    expect(mocks.sendEvolutionText).not.toHaveBeenCalled();
  });

  it("handoff incompleto na recuperação continua a pedir reentrega", async () => {
    const lookup = (
      prisma as unknown as {
        botInboundReceipt: { findUnique: ReturnType<typeof vi.fn> };
      }
    ).botInboundReceipt.findUnique;
    lookup.mockResolvedValueOnce({
      handoffPendingAt: new Date(),
      replyDoneAt: new Date(),
      replyStartedAt: null,
    });
    mocks.handleInboundMessage.mockImplementationOnce(
      async () =>
        ({
          handoffIncomplete: true,
          reply: { text: "" },
          sent: false,
        }) as never
    );

    await expect(
      handleEvolutionInbound(prisma, log, undefined, envelope())
    ).resolves.toBe(true);
  });

  it("PARAR de número dual-role (staff ponto + cliente) → ponto responde E consentimento revoga", async () => {
    // O ponto corre antes do pipeline de clientes: sem a revogação
    // transversal o PARAR morria como "comando desconhecido" e os
    // avisos automáticos continuavam autorizados.
    const staff = {
      externalWork: false,
      id: "u-staff",
      name: "Rui",
      phoneE164: "+351912345678",
      pontoSmsAllowed: false,
      username: "rui",
    };
    const customerUpdate = vi.fn(() => Promise.resolve({}));
    const queryRaw = vi.fn(async () => [
      { id: "cust-1", name: "Rui", phone: "+351912345678" },
    ]);
    const customer = {
      findMany: vi.fn(async () => [
        { id: "cust-1", name: "Rui", phone: "+351912345678" },
      ]),
      update: customerUpdate,
    };
    const shopSettings = {
      findUnique: vi.fn(async () => ({ countryCode: "PT" })),
      update: mocks.updateSettings,
    };
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: queryRaw,
      botAiReplySequence: {
        create: vi.fn(async () => ({ id: "seq" })),
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      botAiReplySequenceMessage: { deleteMany: vi.fn(async () => ({})) },
      botInboundReceipt: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(async () => ({})),
      },
      customer,
      shopSettings,
    };
    const prismaFull = {
      $queryRaw: queryRaw,
      $transaction: vi.fn(async (fn) => fn(tx)),
      customer,
      shopSettings,
      user: { findMany: vi.fn(async () => [staff]) },
    } as never;
    mocks.getOrCreateShopSettings.mockResolvedValue({
      ...SETTINGS,
      cloudEntitlements: ["ponto", "whatsapp-bot"],
    });
    const p = handleEvolutionInbound(
      prismaFull,
      log,
      undefined,
      envelope({ message: { conversation: "PARAR" } })
    );
    // O send do ponto espera 3–8 s (presença "a escrever…").
    await vi.runAllTimersAsync();
    await p;
    // O ponto consumiu a mensagem — a resposta é a lista de comandos,
    // não a do pipeline de clientes ("resposta" do mock).
    expect(mocks.sendEvolutionText).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.stringContaining("Comandos"),
      expect.anything()
    );
    // …e o consentimento do cliente foi revogado na mesma.
    expect(customerUpdate).toHaveBeenCalledWith({
      data: { whatsappConsent: false, whatsappConsentAt: null },
      where: { id: "cust-1" },
    });
    // Nunca chegou ao pipeline de clientes.
    expect(mocks.handleInboundMessage).not.toHaveBeenCalled();
  });

  it("sessão fechada da conta antiga não suspende a conta Evolution substituta", async () => {
    mocks.getEvolutionState.mockResolvedValue("close");
    mocks.getOrCreateShopSettings.mockResolvedValue({
      ...SETTINGS,
      evolutionInstance: "instancia-nova",
    });

    const applied = await suspendEvolutionBotIfSessionClosed({
      config: {
        apiKey: "evo-key",
        baseUrl: "http://evo:8080",
        instance: "oficinaos",
      },
      log,
      phone: "351912345678",
      prisma,
      text: "texto",
    });

    expect(applied).toBe(false);
    expect(mocks.updateManySettings).not.toHaveBeenCalled();
    expect(mocks.updateSettings).not.toHaveBeenCalled();
    expect(mocks.escalateToStaff).not.toHaveBeenCalled();
  });

  it("sessão fechada no envio → suspende o bot e avisa o staff", async () => {
    mocks.sendEvolutionText.mockResolvedValue({
      error: "Connection Closed",
      success: false,
    });
    mocks.getEvolutionState.mockResolvedValue("close");
    const p = handleEvolutionInbound(prisma, log, undefined, envelope());
    await vi.runAllTimersAsync();
    await p;
    expect(mocks.updateManySettings).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          whatsappBotSuspendedAt: expect.any(Date),
        }),
      })
    );
    expect(mocks.escalateToStaff).toHaveBeenCalled();
  });
});

describe("handleEvolutionInbound — fuso do contexto", () => {
  it("passa ao bot o fuso com a precedência settings → env TZ → UTC", async () => {
    // O dia das previsões é convertido na vistaCliente com este fuso —
    // uma loja fora de Lisboa sem fuso gravado tinha as datas trocadas.
    const runOnce = async () => {
      mocks.handleInboundMessage.mockClear();
      const p = handleEvolutionInbound(prisma, log, undefined, envelope());
      await vi.runAllTimersAsync();
      await p;
      return mocks.handleInboundMessage.mock.calls[0]?.[0] as {
        timezone?: string;
      };
    };
    const original = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      mocks.getOrCreateShopSettings.mockResolvedValue({
        ...SETTINGS,
        timezone: "Africa/Algiers",
      });
      expect((await runOnce()).timezone).toBe("Africa/Algiers");

      mocks.getOrCreateShopSettings.mockResolvedValue({ ...SETTINGS });
      expect((await runOnce()).timezone).toBe("America/New_York");

      delete process.env.TZ;
      expect((await runOnce()).timezone).toBe("UTC");
    } finally {
      if (original === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = original;
      }
    }
  });
});
