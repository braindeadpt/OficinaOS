import type {
  AiSettings,
  NotificationTemplate,
  ShopSettings,
} from "@shared/types";
import { create } from "zustand";
import i18n from "@/i18n";
import api, { getErrorMessage, isRequestTimeout } from "@/lib/api";
import { useShopModeStore } from "@/stores/shop-mode";

// Uma gravação WhatsApp pode esperar por outra na fila do servidor e cada
// validação externa (Cloud/Meta ou webhook Evolution) tem o seu próprio
// timeout de 10s. 15s chegava para uma operação, mas não para a segunda.
const WHATSAPP_MUTATION_TIMEOUT_MS = 60_000;

interface OutboxLog {
  channel: string;
  createdAt: string;
  error: string | null;
  id: string;
  jobId: string | null;
  recipientPhone: string;
  status: string;
  templateName: string;
}

interface InvoicingSettings {
  account: string | null;
  enabled: boolean;
  fiscalRegion?: "ACORES" | "CONTINENTE" | "MADEIRA";
  hasApiKey: boolean;
  module: boolean;
  normalRatePercent?: number;
  provider?: "invoicexpress" | "moloni";
  status?:
    | "connected"
    | "disconnected"
    | "needs_company"
    | "needs_reauth"
    | "revoked"
    | "unknown";
  taxExternalId?: string | null;
  taxName: string;
}

interface SmsSettings {
  enabled: boolean;
  gatewayUrl: string | null;
  gatewayUser: string | null;
  hasPassword: boolean;
  moduleEnabled: boolean;
}

export interface SmsCloudDevice {
  configured: boolean;
  device: null | {
    enabled: boolean;
    gatewayDeviceId: string;
    label: string;
    lastSeenAt: string | null;
    offline: boolean;
    phoneE164: string | null;
    webhookUrl: string;
  };
  entitled: boolean;
  reachable: boolean;
}

export interface WhatsAppMigrationEvent {
  createdAt: string;
  id: string;
  reason: string;
  type: "LOCAL_FALLBACK" | "LOCAL_TOKEN_PURGED";
}

interface WhatsAppSettings {
  botDailyCap: number;
  botDisclaimerAccepted: boolean;
  botSuspendedAt: string | null;
  businessId: string | null;
  cloudConsentAccepted: boolean;
  cloudMigrationNoticePending: boolean;
  credentialsAtCloud: boolean;
  disclaimerAccepted: boolean;
  enabled: boolean;
  evolutionInstance: string | null;
  evolutionUrl: string | null;
  hasApiToken: boolean;
  hasEvolutionApiKey: boolean;
  localDeprecationStartedAt: string | null;
  migrationEvents: WhatsAppMigrationEvent[];
  phoneNumberId: string | null;
  pickupReminderTemplate: string | null;
  remarketingCooldownDays: number;
  remarketingDays: number;
  remarketingEnabled: boolean;
  remarketingModule: boolean;
  remarketingTemplate: string | null;
  trackingBaseUrl: string | null;
  transport: "meta" | "evolution";
  whatsappModule: boolean;
}

interface EvolutionPairingResult {
  error?: string;
  ok: boolean;
  pairingCode?: string;
  qrBase64?: string;
}

type EvolutionStatus =
  | "open"
  | "connecting"
  | "close"
  | "unreachable"
  | "unconfigured";

export interface WaTemplateStatus {
  body?: string;
  category?: string;
  language?: string;
  name: string;
  reason?: string;
  status: "APPROVED" | "IN_REVIEW" | "REJECTED" | "PENDING" | "MISSING";
  syncedAt?: string;
}

interface SettingsState {
  aiSettings: AiSettings | null;
  cancelOutboxEntry: (
    id: string
  ) => Promise<{ success: boolean; message?: string }>;
  clearError: () => void;
  disconnectWhatsAppLocal: () => Promise<{ ok: boolean }>;
  dismissWhatsAppCloudMigrationNotice: () => Promise<void>;
  error: string | null;
  fetchAiSettings: () => Promise<void>;
  fetchInvoicingSettings: () => Promise<boolean>;
  fetchNotificationTemplates: () => Promise<void>;
  fetchOutboxLogs: () => Promise<void>;
  fetchSettings: () => Promise<void>;
  fetchShopSettings: () => Promise<void>;
  fetchSmsCloudDevice: () => Promise<void>;
  fetchSmsSettings: () => Promise<void>;
  fetchWaTemplates: () => Promise<void>;
  fetchWhatsAppLocalStatus: () => Promise<{ state: EvolutionStatus }>;
  fetchWhatsAppSettings: () => Promise<void>;
  invoicingSettings: InvoicingSettings | null;
  isLoading: boolean;
  notificationTemplates: NotificationTemplate[];
  outboxLogs: OutboxLog[];
  pairWhatsAppLocal: () => Promise<EvolutionPairingResult>;
  revokeWhatsAppCloudCredentials: () => Promise<void>;

  saveAiSettings: (data: {
    endpointUrl?: string;
    apiKey?: string;
    model?: string;
    temperature?: number;
    enabled?: boolean;
  }) => Promise<AiSettings>;
  saveInvoicingSettings: (data: {
    account?: string;
    apiKey?: string;
    enabled?: boolean;
    taxExternalId?: string;
    taxName?: string;
  }) => Promise<void>;
  saveShopSettings: (data: {
    shopName?: string;
    shopMode?: "repair_shop" | "ponto_only";
    address?: string;
    phone?: string;
    countryCode?: string;
    currency?: string;
    receiptFooter?: string;
    intakeTerms?: string;
    receiptPaper?: "58mm" | "80mm" | "a4";
    receiptShowImei?: boolean;
    receiptShowProblem?: boolean;
    receiptShowSignature?: boolean;
    receiptShowQr?: boolean;
    receiptShowWarranty?: boolean;
    labelSize?: "40x20" | "57x32" | "62x29";
    printerMode?: "browser" | "escpos";
    printerHost?: string | null;
    printerPort?: number;
    printerHighContrast?: boolean;
    monthlyRevenueGoal?: number | null;
    reviewUrl?: string;
    embedAllowedOrigins?: string | null;
    botAiEnabled?: boolean;
    botAiMaxRepliesPerConv?: number;
    botAiReplyDebounceSeconds?: number;
    botInfoText?: string | null;
    botAvgRepairDaysAfterPart?: number;
    botClosedFallbackText?: string | null;
    botWhatsAppTypingEnabled?: boolean;
    pontoGeoLat?: number | null;
    pontoGeoLng?: number | null;
    pontoRadiusM?: number;
    pontoExternalAutoApprove?: boolean;
    pontoExternalPhotoRequired?: boolean;
    pontoExitReminderTime?: string | null;
    pontoPauseReminderMinutes?: number;
    pontoInfoText?: string | null;
    pontoWaNumber?: string | null;
    pontoSmsNumber?: string | null;
  }) => Promise<ShopSettings>;
  saveSmsSettings: (data: {
    enabled?: boolean;
    gatewayPassword?: string;
    gatewayUrl?: string;
    gatewayUser?: string;
  }) => Promise<void>;
  saveWhatsAppSettings: (data: {
    apiToken?: string;
    cloudConsent?: boolean;
    businessId?: string;
    phoneNumberId?: string;
    enabled?: boolean;
    trackingBaseUrl?: string;
    remarketingEnabled?: boolean;
    remarketingDays?: number;
    remarketingCooldownDays?: number;
    remarketingTemplate?: string;
    pickupReminderTemplate?: string;
    transport?: "meta" | "evolution";
    evolutionUrl?: string;
    evolutionInstance?: string;
    evolutionApiKey?: string;
    disclaimerAccepted?: boolean;
    botDisclaimerAccepted?: boolean;
    botDailyCap?: number;
  }) => Promise<void>;
  sendSmsTest: (phone?: string) => Promise<{ ok: boolean; message?: string }>;
  sendTestNotification: (templateId: string) => Promise<{
    message: string;
    success: boolean;
  }>;
  shopSettings: ShopSettings | null;
  smsCloudDevice: SmsCloudDevice | null;
  smsSettings: SmsSettings | null;
  syncWaTemplates: () => Promise<{
    error?: string;
    ready: number;
    total: number;
  }>;
  testAiConnection: () => Promise<{ success: boolean; message: string }>;
  updateNotificationTemplate: (
    id: string,
    data: {
      name: string;
      channel: "WHATSAPP" | "IN_APP" | "SMS";
      body: string;
      isDefault?: boolean;
    }
  ) => Promise<NotificationTemplate>;
  waTemplates: WaTemplateStatus[];
  whatsAppCloudMigrationNoticeDismissed: boolean;
  whatsAppSettings: WhatsAppSettings | null;
}

let invoicingSettingsRequestId = 0;

export const useSettingsStore = create<SettingsState>((set) => ({
  aiSettings: null,
  shopSettings: null,
  notificationTemplates: [],
  invoicingSettings: null,
  outboxLogs: [],
  smsCloudDevice: null,
  smsSettings: null,
  waTemplates: [],
  whatsAppCloudMigrationNoticeDismissed: false,
  whatsAppSettings: null,
  isLoading: false,
  error: null,

  fetchSettings: async () => {
    set({ isLoading: true, error: null });
    try {
      const res = await api.get("/settings");
      set({
        aiSettings: res.data.ai,
        shopSettings: res.data.shop,
        isLoading: false,
      });
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.fetch_settings"));
      set({ isLoading: false, error: message });
    }
  },

  fetchAiSettings: async () => {
    set({ isLoading: true, error: null });
    try {
      const res = await api.get("/settings/ai");
      set({ aiSettings: res.data, isLoading: false });
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.fetch_ai_settings"));
      set({ isLoading: false, error: message });
    }
  },

  saveAiSettings: async (data) => {
    set({ error: null });
    try {
      const res = await api.put("/settings/ai", data);
      const updated = res.data as AiSettings;
      set({ aiSettings: updated });
      return updated;
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.save_ai_settings"));
      set({ error: message });
      throw new Error(message);
    }
  },

  testAiConnection: async () => {
    set({ error: null });
    try {
      const res = await api.post("/settings/ai/test");
      return res.data as { success: boolean; message: string };
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.test_ai_connection"));
      set({ error: message });
      return { success: false, message };
    }
  },

  fetchShopSettings: async () => {
    set({ isLoading: true, error: null });
    try {
      const res = await api.get("/settings/shop");
      set({ shopSettings: res.data, isLoading: false });
    } catch (err: unknown) {
      const message = getErrorMessage(
        err,
        i18n.t("errors.fetch_shop_settings")
      );
      set({ isLoading: false, error: message });
    }
  },

  saveShopSettings: async (data) => {
    set({ error: null });
    try {
      const res = await api.put("/settings/shop", data);
      const updated = res.data as ShopSettings;
      set({ shopSettings: updated });
      useShopModeStore.setState({
        shopMode:
          updated.shopMode === "ponto_only" ? "ponto_only" : "repair_shop",
      });
      return updated;
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.save_shop_settings"));
      set({ error: message });
      throw new Error(message);
    }
  },

  fetchNotificationTemplates: async () => {
    set({ isLoading: true, error: null });
    try {
      const res = await api.get("/notifications/templates");
      set({ notificationTemplates: res.data, isLoading: false });
    } catch (err: unknown) {
      const message = getErrorMessage(
        err,
        i18n.t("errors.fetch_notifications")
      );
      set({ isLoading: false, error: message });
    }
  },

  updateNotificationTemplate: async (id, data) => {
    set({ error: null });
    try {
      const res = await api.put(`/notifications/templates/${id}`, data);
      const updated = res.data as NotificationTemplate;
      set((state) => ({
        notificationTemplates: state.notificationTemplates.map((t) =>
          t.id === id ? updated : t
        ),
      }));
      return updated;
    } catch (err: unknown) {
      const message = getErrorMessage(
        err,
        i18n.t("errors.update_notification_template")
      );
      set({ error: message });
      throw new Error(message);
    }
  },

  fetchInvoicingSettings: async () => {
    // Aberturas seguidas do dialog «Faturar» disparam pedidos sobrepostos:
    // só a resposta do pedido mais recente pode escrever na store, senão
    // uma resposta antiga a chegar por último repunha a taxa obsoleta.
    const requestId = ++invoicingSettingsRequestId;
    set({ isLoading: true, error: null });
    try {
      const res = await api.get("/settings/invoicing");
      if (requestId !== invoicingSettingsRequestId) {
        return false;
      }
      set({ invoicingSettings: res.data, isLoading: false });
      return true;
    } catch (err: unknown) {
      if (requestId !== invoicingSettingsRequestId) {
        return false;
      }
      const message = getErrorMessage(err, i18n.t("errors.fetch_settings"));
      set({ isLoading: false, error: message });
      return false;
    }
  },

  saveInvoicingSettings: async (data) => {
    set({ error: null });
    try {
      await api.put("/settings/invoicing", data);
      await useSettingsStore.getState().fetchInvoicingSettings();
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.save_shop_settings"));
      set({ error: message });
      throw new Error(message);
    }
  },

  fetchWhatsAppSettings: async () => {
    set({ isLoading: true, error: null });
    try {
      const res = await api.get("/settings/whatsapp");
      set({ whatsAppSettings: res.data, isLoading: false });
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.fetch_settings"));
      set({ isLoading: false, error: message });
    }
  },

  fetchSmsSettings: async () => {
    set({ error: null });
    try {
      const res = await api.get("/settings/sms");
      set({ smsSettings: res.data });
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.fetch_settings"));
      set({ error: message });
    }
  },

  fetchSmsCloudDevice: async () => {
    try {
      const res = await api.get("/settings/sms-cloud-device");
      set({ smsCloudDevice: res.data });
    } catch {
      // Sem ruído — a loja pode nem estar emparelhada.
      set({ smsCloudDevice: null });
    }
  },

  fetchWaTemplates: async () => {
    try {
      const res = await api.get("/settings/whatsapp/templates");
      set({ waTemplates: res.data.templates ?? [] });
    } catch {
      set({ waTemplates: [] });
    }
  },

  syncWaTemplates: async () => {
    try {
      const res = await api.post("/settings/whatsapp/templates/sync");
      const data = res.data as {
        error?: string;
        ready: number;
        templates?: WaTemplateStatus[];
        total: number;
      };
      set({ waTemplates: data.templates ?? [] });
      return data;
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.save_shop_settings"));
      return { error: message, ready: 0, total: 0 };
    }
  },

  saveSmsSettings: async (data) => {
    set({ error: null });
    try {
      const res = await api.put("/settings/sms", data);
      set({ smsSettings: res.data });
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.save_shop_settings"));
      set({ error: message });
      throw new Error(message);
    }
  },

  sendSmsTest: async (phone) => {
    set({ error: null });
    try {
      await api.post("/settings/sms/test", phone ? { phone } : {});
      return { ok: true };
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.sms_test_failed"));
      set({ error: message });
      return { message, ok: false };
    }
  },

  saveWhatsAppSettings: async (data) => {
    set({ error: null });
    try {
      await api.put("/settings/whatsapp", data, {
        timeout: WHATSAPP_MUTATION_TIMEOUT_MS,
      });
      await useSettingsStore.getState().fetchWhatsAppSettings();
    } catch (err: unknown) {
      const message = isRequestTimeout(err)
        ? i18n.t("errors.whatsapp_mutation_timeout")
        : getErrorMessage(err, i18n.t("errors.save_shop_settings"));
      set({ error: message });
      throw new Error(message);
    }
  },

  revokeWhatsAppCloudCredentials: async () => {
    set({ error: null });
    try {
      await api.post("/settings/whatsapp/cloud/revoke", undefined, {
        timeout: WHATSAPP_MUTATION_TIMEOUT_MS,
      });
      await useSettingsStore.getState().fetchWhatsAppSettings();
    } catch (err: unknown) {
      const message = isRequestTimeout(err)
        ? i18n.t("errors.whatsapp_mutation_timeout")
        : getErrorMessage(err, i18n.t("whatsapp_cloud_action_failed"));
      set({ error: message });
      throw new Error(message);
    }
  },

  dismissWhatsAppCloudMigrationNotice: async () => {
    set({ error: null });
    try {
      await api.post("/settings/whatsapp/migration-notice/seen");
      set({ whatsAppCloudMigrationNoticeDismissed: true });
    } catch (err: unknown) {
      const message = getErrorMessage(
        err,
        i18n.t("whatsapp_cloud_action_failed")
      );
      set({ error: message });
      throw new Error(message);
    }
  },

  pairWhatsAppLocal: async () => {
    try {
      const res = await api.post("/settings/whatsapp/evolution/pair");
      return res.data as EvolutionPairingResult;
    } catch (err: unknown) {
      return {
        error: getErrorMessage(err, i18n.t("errors.save_shop_settings")),
        ok: false,
      };
    }
  },

  disconnectWhatsAppLocal: async () => {
    try {
      const res = await api.post("/settings/whatsapp/evolution/disconnect");
      return res.data as { ok: boolean };
    } catch {
      return { ok: false };
    }
  },

  fetchWhatsAppLocalStatus: async () => {
    try {
      const res = await api.get("/settings/whatsapp/evolution/status");
      return res.data as { state: EvolutionStatus };
    } catch {
      return { state: "unreachable" };
    }
  },

  sendTestNotification: async (templateId) => {
    try {
      const res = await api.post(`/notifications/test/${templateId}`);
      return res.data as { message: string; success: boolean };
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.fetch_settings"));
      return { success: false, message };
    }
  },

  fetchOutboxLogs: async () => {
    try {
      const res = await api.get("/notifications/outbox");
      set({ outboxLogs: res.data });
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.fetch_settings"));
      set({ error: message });
    }
  },

  cancelOutboxEntry: async (id) => {
    try {
      await api.delete(`/notifications/outbox/${id}`);
      return { success: true };
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.fetch_settings"));
      return { success: false, message };
    }
  },

  clearError: () => set({ error: null }),
}));
