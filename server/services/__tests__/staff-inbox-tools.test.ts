import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  decryptSmsConfig: vi.fn(),
  evolutionConfigFor: vi.fn(),
  evolutionReplyAccount: vi.fn(
    (config: { baseUrl: string; instance: string }) =>
      `evo:${config.baseUrl}:${config.instance}`
  ),
  resolveWhatsAppChannel: vi.fn(),
  sendSms: vi.fn(async () => ({ success: true })),
  sendSmsViaCloud: vi.fn(),
  sendViaEvolutionAntiBan: vi.fn(async () => ({ success: true })),
  suspendEvolutionBotIfSessionClosed: vi.fn(async () => true),
  sendWhatsAppText: vi.fn(async () => ({ success: true })),
  smsLanReplyAccount: vi.fn(
    (config: { url: string; user: string }) =>
      `sms:${config.url}:${config.user}`
  ),
}));

vi.mock("../../lib/crypto.js", () => ({
  decryptSecret: (value: string) => value,
}));
vi.mock("../sms.service.js", () => ({
  decryptSmsConfig: mocks.decryptSmsConfig,
  sendSms: mocks.sendSms,
  smsLanReplyAccount: mocks.smsLanReplyAccount,
}));
vi.mock("../sms-cloud.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sms-cloud.service.js")>()),
  sendSmsViaCloud: mocks.sendSmsViaCloud,
}));
vi.mock("../evolution-bot.service.js", () => ({
  evolutionConfigFor: mocks.evolutionConfigFor,
  evolutionReplyAccount: mocks.evolutionReplyAccount,
  sendViaEvolutionAntiBan: mocks.sendViaEvolutionAntiBan,
  suspendEvolutionBotIfSessionClosed: mocks.suspendEvolutionBotIfSessionClosed,
}));
vi.mock("../whatsapp-channel.js", () => ({
  resolveWhatsAppChannel: mocks.resolveWhatsAppChannel,
  sendWhatsAppText: mocks.sendWhatsAppText,
}));

import { botAiReplyAccountKey } from "../bot-ai-sequences.js";
import { smsCloudReplyAccount } from "../sms-cloud.service.js";
import { sendConversationText } from "../staff-inbox-tools.js";

const settings = {
  cloudApiUrl: "https://cloud.example",
  cloudEntitlements: ["sms", "whatsapp-bot"],
  cloudShopId: "shop-1",
  cloudShopTokenEncrypted: "token",
  cloudSyncedAt: new Date(),
  countryCode: "PT",
  smsEnabled: true,
  smsGatewayPasswordEncrypted: "pass",
  smsGatewayUrl: "http://sms.local",
  smsGatewayUser: "user",
  whatsappBotDailyCap: 200,
  whatsappEnabled: true,
  whatsappPhoneNumberId: "phone-1",
} as never;

const baseArgs = (): Parameters<typeof sendConversationText> => [
  {} as never,
  { warn: vi.fn() } as never,
  settings,
  "sms",
  "351900000000",
  new Date(),
  "texto",
  "draft-1",
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.decryptSmsConfig.mockReturnValue({
    password: "pass",
    url: "http://sms.local",
    user: "user",
  });
  mocks.sendSmsViaCloud.mockResolvedValue({
    error: "DEVICE_MISSING",
    success: false,
  });
  mocks.sendSms.mockResolvedValue({ success: true });
  mocks.evolutionConfigFor.mockReturnValue({
    apiKey: "key",
    baseUrl: "http://evo.local",
    instance: "shop",
  });
  mocks.sendViaEvolutionAntiBan.mockResolvedValue({ success: true });
  mocks.suspendEvolutionBotIfSessionClosed.mockResolvedValue(true);
  mocks.sendWhatsAppText.mockResolvedValue({ success: true });
});

it("rechecks beforeSend immediately before the SMS LAN fallback", async () => {
  let calls = 0;
  const args = baseArgs();
  args[8] = undefined;
  args[9] = async () => ++calls === 1;
  const result = await sendConversationText(...args);
  expect(result).toMatchObject({ error: "cancelado", success: false });
  expect(calls).toBe(2);
  expect(mocks.sendSmsViaCloud).toHaveBeenCalledTimes(1);
  expect(mocks.sendSms).not.toHaveBeenCalled();
});

it("keeps the SMS LAN fallback available while the sequence remains valid", async () => {
  const args = baseArgs();
  args[8] = undefined;
  args[9] = async () => true;
  const result = await sendConversationText(...args);
  expect(result.success).toBe(true);
  expect(mocks.sendSms).toHaveBeenCalledTimes(1);
});

it("pinned SMS replies use the original LAN gateway instead of Cloud SMS", async () => {
  const args = baseArgs();
  args[10] = {
    account: "sms:http://sms.local:user",
    transport: "sms_lan",
  };
  const result = await sendConversationText(...args);
  expect(result.success).toBe(true);
  expect(mocks.sendSmsViaCloud).not.toHaveBeenCalled();
  expect(mocks.sendSms).toHaveBeenCalledTimes(1);
});

it("pinned SMS replies fail closed when the LAN gateway account changed", async () => {
  const args = baseArgs();
  args[10] = {
    account: "sms:http://other.local:user",
    transport: "sms_lan",
  };
  const result = await sendConversationText(...args);
  expect(result).toMatchObject({
    error: "conta SMS de origem indisponível",
    preSendFailure: true,
    success: false,
  });
  expect(mocks.sendSmsViaCloud).not.toHaveBeenCalled();
  expect(mocks.sendSms).not.toHaveBeenCalled();
});

it("pinned Cloud SMS replies use Cloud SMS without the LAN fallback", async () => {
  const args = baseArgs();
  args[10] = {
    account: smsCloudReplyAccount("https://cloud.example", "shop-1"),
    transport: "sms_cloud",
  };
  const result = await sendConversationText(...args);
  expect(result).toMatchObject({ error: "DEVICE_MISSING", success: false });
  expect(mocks.sendSmsViaCloud).toHaveBeenCalledTimes(1);
  expect(mocks.sendSms).not.toHaveBeenCalled();
});

it("pinned Cloud SMS replies fail closed when the Cloud account changed", async () => {
  const args = baseArgs();
  args[10] = {
    account: smsCloudReplyAccount("https://other-cloud.example", "shop-1"),
    transport: "sms_cloud",
  };
  const result = await sendConversationText(...args);
  expect(result).toMatchObject({
    error: "conta SMS Cloud de origem indisponível",
    preSendFailure: true,
    success: false,
  });
  expect(mocks.sendSmsViaCloud).not.toHaveBeenCalled();
  expect(mocks.sendSms).not.toHaveBeenCalled();
});

it("pinned Meta replies use the same phone number account", async () => {
  mocks.resolveWhatsAppChannel.mockReturnValue({
    apiUrl: "https://cloud.example",
    mode: "cloud",
    shopToken: "token",
  });
  const args = baseArgs();
  args[3] = "whatsapp";
  args[5] = new Date();
  args[10] = {
    account: botAiReplyAccountKey("phone-1"),
    transport: "whatsapp_meta",
  };
  const result = await sendConversationText(...args);
  expect(result.success).toBe(true);
  expect(mocks.sendWhatsAppText).toHaveBeenCalledTimes(1);
  expect(mocks.sendViaEvolutionAntiBan).not.toHaveBeenCalled();
});

it("pinned Meta replies do not switch to Evolution", async () => {
  mocks.resolveWhatsAppChannel.mockReturnValue({
    config: {
      apiKey: "key",
      baseUrl: "http://evo.local",
      instance: "shop",
    },
    mode: "evolution",
  });
  const args = baseArgs();
  args[3] = "whatsapp";
  args[10] = {
    account: botAiReplyAccountKey("phone-1"),
    transport: "whatsapp_meta",
  };
  const result = await sendConversationText(...args);
  expect(result).toMatchObject({
    error: "canal Meta de origem indisponível",
    preSendFailure: true,
    success: false,
  });
  expect(mocks.sendWhatsAppText).not.toHaveBeenCalled();
  expect(mocks.sendViaEvolutionAntiBan).not.toHaveBeenCalled();
});

it("pinned Evolution replies use the same instance", async () => {
  mocks.resolveWhatsAppChannel.mockReturnValue({
    config: {
      apiKey: "key",
      baseUrl: "http://evo.local",
      instance: "shop",
    },
    mode: "evolution",
  });
  const args = baseArgs();
  args[3] = "evolution";
  args[10] = {
    account: "evo:http://evo.local:shop",
    transport: "evolution",
  };
  const result = await sendConversationText(...args);
  expect(result.success).toBe(true);
  expect(mocks.sendViaEvolutionAntiBan).toHaveBeenCalledTimes(1);
  expect(mocks.sendWhatsAppText).not.toHaveBeenCalled();
});

it("pinned Evolution replies fail closed when the instance changed", async () => {
  mocks.resolveWhatsAppChannel.mockReturnValue({
    config: {
      apiKey: "key",
      baseUrl: "http://evo.local",
      instance: "shop",
    },
    mode: "evolution",
  });
  const args = baseArgs();
  args[3] = "evolution";
  args[10] = {
    account: "evo:http://evo.local:other",
    transport: "evolution",
  };
  const result = await sendConversationText(...args);
  expect(result).toMatchObject({
    error: "conta Evolution de origem indisponível",
    success: false,
  });
  expect(mocks.sendViaEvolutionAntiBan).not.toHaveBeenCalled();
});

it("pinned deferred Evolution bot replies check and suspend a closed session", async () => {
  mocks.resolveWhatsAppChannel.mockReturnValue({
    config: {
      apiKey: "key",
      baseUrl: "http://evo.local",
      instance: "shop",
    },
    mode: "evolution",
  });
  mocks.sendViaEvolutionAntiBan.mockResolvedValue({
    error: "session closed",
    success: false,
  } as never);
  const args = baseArgs();
  args[3] = "evolution";
  args[7] = "bot-ai-sequence:seq-1:1";
  args[10] = {
    account: "evo:http://evo.local:shop",
    transport: "evolution",
  };
  const result = await sendConversationText(...args);
  expect(result.success).toBe(false);
  expect(mocks.suspendEvolutionBotIfSessionClosed).toHaveBeenCalledTimes(1);
});

it("manual Evolution sends keep the existing policy without bot suspension", async () => {
  mocks.resolveWhatsAppChannel.mockReturnValue({
    config: {
      apiKey: "key",
      baseUrl: "http://evo.local",
      instance: "shop",
    },
    mode: "evolution",
  });
  mocks.sendViaEvolutionAntiBan.mockResolvedValue({
    error: "session closed",
    success: false,
  } as never);
  const args = baseArgs();
  args[3] = "evolution";
  args[10] = {
    account: "evo:http://evo.local:shop",
    transport: "evolution",
  };
  const result = await sendConversationText(...args);
  expect(result.success).toBe(false);
  expect(mocks.suspendEvolutionBotIfSessionClosed).not.toHaveBeenCalled();
});
