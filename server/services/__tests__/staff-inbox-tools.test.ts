import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  decryptSmsConfig: vi.fn(),
  sendSms: vi.fn(async () => ({ success: true })),
  sendSmsViaCloud: vi.fn(),
}));

vi.mock("../../lib/crypto.js", () => ({
  decryptSecret: (value: string) => value,
}));
vi.mock("../sms.service.js", () => ({
  decryptSmsConfig: mocks.decryptSmsConfig,
  sendSms: mocks.sendSms,
}));
vi.mock("../sms-cloud.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sms-cloud.service.js")>()),
  sendSmsViaCloud: mocks.sendSmsViaCloud,
}));

import { sendConversationText } from "../staff-inbox-tools.js";

const settings = {
  cloudApiUrl: "https://cloud.example",
  cloudEntitlements: ["sms"],
  cloudShopTokenEncrypted: "token",
  cloudSyncedAt: new Date(),
  countryCode: "PT",
  smsEnabled: true,
  smsGatewayPasswordEncrypted: "pass",
  smsGatewayUrl: "http://sms.local",
  smsGatewayUser: "user",
} as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.decryptSmsConfig.mockReturnValue({
    gatewayPassword: "pass",
    gatewayUrl: "http://sms.local",
    gatewayUser: "user",
  });
  mocks.sendSmsViaCloud.mockResolvedValue({
    error: "DEVICE_MISSING",
    success: false,
  });
  mocks.sendSms.mockResolvedValue({ success: true });
});

it("rechecks beforeSend immediately before the SMS LAN fallback", async () => {
  let calls = 0;
  const result = await sendConversationText(
    {} as never,
    { warn: vi.fn() } as never,
    settings,
    "sms",
    "351900000000",
    new Date(),
    "texto",
    "draft-1",
    undefined,
    async () => ++calls === 1
  );
  expect(result).toMatchObject({ error: "cancelado", success: false });
  expect(calls).toBe(2);
  expect(mocks.sendSmsViaCloud).toHaveBeenCalledTimes(1);
  expect(mocks.sendSms).not.toHaveBeenCalled();
});

it("keeps the SMS LAN fallback available while the sequence remains valid", async () => {
  const result = await sendConversationText(
    {} as never,
    { warn: vi.fn() } as never,
    settings,
    "sms",
    "351900000000",
    new Date(),
    "texto",
    "draft-1",
    undefined,
    async () => true
  );
  expect(result.success).toBe(true);
  expect(mocks.sendSms).toHaveBeenCalledTimes(1);
});
