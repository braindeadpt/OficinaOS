const TRAILING_SLASH = /\/$/;

import { OutboxStatus, type PrismaClient } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import {
  expectedInvoicingTaxName,
  normalVatRatePercent,
} from "@shared/fiscal.js";
import type {
  UpdateAiSettingsInput,
  UpdateInvoicingSettingsInput,
  UpdateNotificationTemplateInput,
  UpdateShopSettingsInput,
  UpdateSmsSettingsInput,
  UpdateWhatsAppSettingsInput,
} from "@shared/schemas/settings.schema";
import { decryptSecret, encryptSecret, isEncrypted } from "../lib/crypto.js";
import { assertNotDemoMode } from "../lib/demo.js";
import { findNotificationTemplateUnique } from "../repositories/notification.repository.js";
import {
  findAiSettingsUnique,
  findManyNotificationTemplates,
  findShopSettingsUnique,
  getOrCreateShopSettings,
  updateNotificationTemplate as updateNotificationTemplateRepo,
  upsertAiSettings as upsertAiSettingsRepo,
  upsertShopSettings as upsertShopSettingsRepo,
} from "../repositories/settings.repository.js";
import type { DbClient } from "../repositories/types.js";
import { withInvoicingConfigLock } from "../utils/invoicing-config-lock.js";
import { isModuleEnabled } from "../utils/modules.js";
import { cloudFetch } from "./cloud.service.js";
import { STAFF_INITIATED_TEMPLATES } from "./notification-outbox.service.js";
import { generateSmsWebhookToken } from "./sms.service.js";
import { listWhatsAppMigrationEvents } from "./whatsapp-local-sunset.service.js";
import { templateStatusOf } from "./whatsapp-templates.service.js";

// Variáveis sem as quais o modelo staff-initiated sai inútil —
// o pedido de assinatura sem {{signUrl}} não tem ligação para abrir.
const REQUIRED_TEMPLATE_VARS: Record<string, string> = {
  signature_link: "signUrl",
};

function endpointOrigin(endpoint: string) {
  try {
    return new URL(endpoint).origin;
  } catch {
    return endpoint;
  }
}

function assertCloudPhoneRotationPossible(
  current: {
    whatsappApiTokenEncrypted: string | null;
    whatsappCredentialsAtCloud: boolean;
    whatsappPhoneNumberId: string | null;
  } | null,
  input: UpdateWhatsAppSettingsInput
) {
  const needsToken = Boolean(
    input.phoneNumberId !== undefined &&
      current?.whatsappPhoneNumberId !== input.phoneNumberId &&
      current?.whatsappCredentialsAtCloud &&
      !current.whatsappApiTokenEncrypted &&
      !input.apiToken
  );
  if (!needsToken) {
    return;
  }
  throw new AppError("VALIDATION_ERROR", {
    errors: { apiToken: ["required_for_phone_number_rotation"] },
  });
}

function publicAiSettings<
  T extends { apiKeyEncrypted: string } | null | undefined,
>(row: T) {
  if (!row) {
    return null;
  }
  const { apiKeyEncrypted, ...rest } = row;
  return { ...rest, hasApiKey: Boolean(apiKeyEncrypted) };
}

export async function getAiSettings(prisma: PrismaClient) {
  const row = await findAiSettingsUnique(prisma);
  return publicAiSettings(row);
}

export async function getRawAiSettings(prisma: PrismaClient) {
  return await findAiSettingsUnique(prisma);
}

export async function upsertAiSettings(
  prisma: PrismaClient,
  input: UpdateAiSettingsInput
) {
  const data: Record<string, unknown> = {};
  const previous =
    input.endpointUrl === undefined ? null : await findAiSettingsUnique(prisma);
  const providerChanged = Boolean(
    previous?.endpointUrl &&
      input.endpointUrl !== undefined &&
      endpointOrigin(previous.endpointUrl) !== endpointOrigin(input.endpointUrl)
  );
  if (input.endpointUrl !== undefined) {
    data.endpointUrl = input.endpointUrl;
  }
  if (input.apiKey !== undefined && input.apiKey !== "") {
    data.apiKeyEncrypted = encryptSecret(input.apiKey);
  }
  if (input.model !== undefined) {
    data.model = input.model;
  }
  if (input.temperature !== undefined) {
    data.temperature = input.temperature;
  }

  const shouldAutoEnable =
    input.endpointUrl && input.apiKey && input.enabled === undefined;

  if (input.enabled !== undefined || shouldAutoEnable) {
    data.enabled = input.enabled ?? true;
  }

  if (providerChanged && !input.apiKey) {
    data.apiKeyEncrypted = "";
    data.enabled = false;
  }
  const row = await upsertAiSettingsRepo(prisma, {
    create: {
      apiKeyEncrypted: (data.apiKeyEncrypted as string) ?? "",
      enabled: (data.enabled as boolean) ?? false,
      endpointUrl: (data.endpointUrl as string) ?? "",
      id: "default",
      model: (data.model as string | null) ?? null,
      temperature: (data.temperature as number) ?? 0.7,
    },
    update: data,
    where: { id: "default" },
  });
  return publicAiSettings(row);
}

function publicShopSettings<
  T extends { cloudShopTokenEncrypted: unknown; tradeTokenEncrypted?: unknown },
>(row: T) {
  // Never expose encrypted integration tokens through the settings API.
  // invoicingProvider é configuração interna do adaptador, não uma definição
  // editável nem um campo novo da API pública.
  const {
    cloudShopTokenEncrypted: _cloudToken,
    invoicingProvider: _invoicingProvider,
    tradeTokenEncrypted: _tradeToken,
    ...rest
  } = row as T & { invoicingProvider?: unknown };
  return rest;
}

export async function getShopSettings(prisma: PrismaClient) {
  const row = await findShopSettingsUnique(prisma);
  return row ? publicShopSettings(row) : row;
}

const ORIGIN_LIST_SPLIT = /[\s,]+/;

/** One canonical origin per line; empty/whitespace clears the setting. */
function normalizeOriginList(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const origins = value
    .split(ORIGIN_LIST_SPLIT)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      try {
        return new URL(s).origin;
      } catch {
        return null;
      }
    })
    .filter((o): o is string => o !== null);
  return origins.length > 0 ? Array.from(new Set(origins)).join("\n") : null;
}

const botCreate = (input: UpdateShopSettingsInput) => ({
  botAiEnabled: input.botAiEnabled ?? false,
  botAiMaxRepliesPerConv: input.botAiMaxRepliesPerConv ?? 15,
  botAiReplyDebounceSeconds: input.botAiReplyDebounceSeconds ?? 8,
  botAvgRepairDaysAfterPart: input.botAvgRepairDaysAfterPart ?? 1,
  botClosedFallbackText: input.botClosedFallbackText?.trim() || null,
  botInfoText: input.botInfoText?.trim() || null,
  botWhatsAppTypingEnabled: input.botWhatsAppTypingEnabled ?? false,
});

const botUpdate = (input: UpdateShopSettingsInput) => ({
  botAiEnabled: input.botAiEnabled,
  botAiMaxRepliesPerConv: input.botAiMaxRepliesPerConv,
  botAiReplyDebounceSeconds: input.botAiReplyDebounceSeconds,
  botAvgRepairDaysAfterPart: input.botAvgRepairDaysAfterPart,
  botWhatsAppTypingEnabled: input.botWhatsAppTypingEnabled,
  botClosedFallbackText:
    input.botClosedFallbackText === undefined
      ? undefined
      : input.botClosedFallbackText?.trim() || null,
  botInfoText:
    input.botInfoText === undefined
      ? undefined
      : input.botInfoText?.trim() || null,
});

// Livro de ponto (Pro "ponto") — geolocalização da loja, raio do registo e
// opções de externos/lembretes. Tal como botCreate/botUpdate, mantido
// fora do shopCreate/shopUpdate para não disparar a complexidade.
const pontoCreate = (input: UpdateShopSettingsInput) => ({
  pontoAlwaysAskLocation: input.pontoAlwaysAskLocation ?? false,
  pontoRemoteAutoApprove: input.pontoRemoteAutoApprove ?? false,
  pontoGeoLat: input.pontoGeoLat ?? null,
  pontoGeoLng: input.pontoGeoLng ?? null,
  pontoRadiusM: input.pontoRadiusM ?? 100,
  pontoExternalAutoApprove: input.pontoExternalAutoApprove ?? true,
  pontoExternalPhotoRequired: input.pontoExternalPhotoRequired ?? false,
  pontoExitReminderTime: input.pontoExitReminderTime?.trim() || null,
  pontoPauseReminderMinutes: input.pontoPauseReminderMinutes ?? 20,
  pontoInfoText: input.pontoInfoText?.trim() || null,
  pontoWaNumber: input.pontoWaNumber?.trim() || null,
  pontoSmsNumber: input.pontoSmsNumber?.trim() || null,
});

const pontoUpdate = (input: UpdateShopSettingsInput) => ({
  pontoAlwaysAskLocation: input.pontoAlwaysAskLocation,
  pontoRemoteAutoApprove: input.pontoRemoteAutoApprove,
  pontoGeoLat: input.pontoGeoLat,
  pontoGeoLng: input.pontoGeoLng,
  pontoRadiusM: input.pontoRadiusM,
  pontoExternalAutoApprove: input.pontoExternalAutoApprove,
  pontoExternalPhotoRequired: input.pontoExternalPhotoRequired,
  pontoExitReminderTime:
    input.pontoExitReminderTime === undefined
      ? undefined
      : input.pontoExitReminderTime?.trim() || null,
  pontoPauseReminderMinutes: input.pontoPauseReminderMinutes,
  pontoInfoText:
    input.pontoInfoText === undefined
      ? undefined
      : input.pontoInfoText?.trim() || null,
  pontoWaNumber:
    input.pontoWaNumber === undefined
      ? undefined
      : input.pontoWaNumber?.trim() || null,
  pontoSmsNumber:
    input.pontoSmsNumber === undefined
      ? undefined
      : input.pontoSmsNumber?.trim() || null,
});

const nullable = <T>(value: T | null | undefined): T | null => value ?? null;

const shopCreate = (input: UpdateShopSettingsInput) => ({
  address: nullable(input.address),
  shopTaxId: nullable(input.shopTaxId),
  shopLocality: nullable(input.shopLocality),
  // `undefined` é omitido pelo Prisma e cai no default "repair_shop".
  shopMode: input.shopMode,
  countryCode: input.countryCode ?? "PT",
  fiscalRegion: input.fiscalRegion ?? "CONTINENTE",
  tradeInAutoPurgeYears: input.tradeInAutoPurgeYears ?? null,
  timezone: input.timezone || null,
  currency: input.currency ?? "EUR",
  id: "default",
  phone: nullable(input.phone),
  receiptFooter: nullable(input.receiptFooter),
  inboxRetentionDays: input.inboxRetentionDays ?? 365,
  intakeTerms: input.intakeTerms?.trim() || null,
  ...botCreate(input),
  receiptPaper: input.receiptPaper ?? "80mm",
  receiptShowImei: input.receiptShowImei ?? true,
  receiptShowProblem: input.receiptShowProblem ?? true,
  receiptShowSignature: input.receiptShowSignature ?? true,
  receiptShowQr: input.receiptShowQr ?? true,
  receiptShowWarranty: input.receiptShowWarranty ?? true,
  labelSize: input.labelSize ?? "40x20",
  printerMode: input.printerMode ?? "browser",
  printerHost: nullable(input.printerHost),
  printerPort: input.printerPort ?? 9100,
  printerHighContrast: input.printerHighContrast ?? false,
  monthlyRevenueGoal: nullable(input.monthlyRevenueGoal),
  reviewUrl: input.reviewUrl?.trim() || null,
  embedAllowedOrigins: normalizeOriginList(input.embedAllowedOrigins),
  ...pontoCreate(input),
  shopName: input.shopName,
});

const shopUpdate = (input: UpdateShopSettingsInput) => ({
  address: input.address,
  shopTaxId: input.shopTaxId,
  shopLocality: input.shopLocality,
  shopMode: input.shopMode,
  countryCode: input.countryCode,
  fiscalRegion: input.fiscalRegion,
  tradeInAutoPurgeYears: input.tradeInAutoPurgeYears,
  timezone: input.timezone === undefined ? undefined : input.timezone || null,
  currency: input.currency,
  phone: input.phone,
  receiptFooter: input.receiptFooter,
  inboxRetentionDays: input.inboxRetentionDays,
  intakeTerms:
    input.intakeTerms === undefined
      ? undefined
      : input.intakeTerms.trim() || null,
  ...botUpdate(input),
  receiptPaper: input.receiptPaper,
  receiptShowImei: input.receiptShowImei,
  receiptShowProblem: input.receiptShowProblem,
  receiptShowSignature: input.receiptShowSignature,
  receiptShowQr: input.receiptShowQr,
  receiptShowWarranty: input.receiptShowWarranty,
  labelSize: input.labelSize,
  printerMode: input.printerMode,
  printerHost: input.printerHost,
  printerPort: input.printerPort,
  printerHighContrast: input.printerHighContrast,
  monthlyRevenueGoal:
    input.monthlyRevenueGoal === undefined
      ? undefined
      : input.monthlyRevenueGoal || null,
  reviewUrl:
    input.reviewUrl === undefined ? undefined : input.reviewUrl.trim() || null,
  embedAllowedOrigins:
    input.embedAllowedOrigins === undefined
      ? undefined
      : normalizeOriginList(input.embedAllowedOrigins),
  ...pontoUpdate(input),
  shopName: input.shopName,
});

export async function upsertShopSettings(
  prisma: PrismaClient,
  input: UpdateShopSettingsInput
) {
  const existing = await findShopSettingsUnique(prisma);
  const update: Record<string, unknown> = shopUpdate(input);
  if (input.intakeTerms !== undefined) {
    const nextTerms = input.intakeTerms.trim() || null;
    const currentTerms = existing?.intakeTerms?.trim() || null;
    if (nextTerms !== currentTerms) {
      update.intakeTermsUpdatedAt = new Date();
      update.intakeTermsVersion = (existing?.intakeTermsVersion ?? 0) + 1;
    }
  }
  const create = {
    ...shopCreate(input),
    intakeTermsUpdatedAt: input.intakeTerms?.trim() ? new Date() : null,
  };
  const saved = await upsertShopSettingsRepo(prisma, {
    create,
    update,
    where: { id: "default" },
  });
  // O texto "loja fechada" também vive na Cloud — o fallback do §E.10
  // corre lá quando o PC está desligado. Fire-and-forget: uma falha de
  // rede nunca bloqueia o save local (a Cloud fica com o último valor
  // que chegou; o próximo save volta a empurrar).
  if (input.botClosedFallbackText !== undefined) {
    pushClosedTextToCloud(prisma, input.botClosedFallbackText).catch(
      () => null
    );
  }
  return publicShopSettings(saved);
}

async function pushClosedTextToCloud(
  prisma: PrismaClient,
  text: string | null
): Promise<void> {
  const settings = await prisma.shopSettings.findUnique({
    select: { cloudApiUrl: true, cloudShopTokenEncrypted: true },
    where: { id: "default" },
  });
  if (!(settings?.cloudApiUrl && settings.cloudShopTokenEncrypted)) {
    return;
  }
  const token = decryptSecret(settings.cloudShopTokenEncrypted);
  if (!token) {
    return;
  }
  await cloudFetch(settings.cloudApiUrl, "/shops/bot-settings", {
    body: { closedFallbackText: text?.trim() || null },
    method: "PUT",
    token,
  });
}

export async function getNotificationTemplates(prisma: PrismaClient) {
  return await findManyNotificationTemplates(prisma);
}

export async function updateNotificationTemplate(
  prisma: PrismaClient,
  id: string,
  input: UpdateNotificationTemplateInput
) {
  // Update + migração na mesma transação — duas edições concorrentes
  // não deixam metade da fila num nome que o editor já não mostra.
  return await prisma.$transaction(async (tx) => {
    const existing = await findNotificationTemplateUnique(tx, id);
    if (!existing) {
      return null;
    }

    // O nome reservado transporta semântica de envio manual — entradas
    // com ele saltam o gate de consentimento no outbox. Renomear um
    // modelo PARA ele apropriava-se desse privilégio; editar o modelo
    // signature_link em si (nome inalterado) continua a funcionar.
    if (
      input.name &&
      input.name !== existing.name &&
      STAFF_INITIATED_TEMPLATES.has(input.name)
    ) {
      throw new AppError("VALIDATION_ERROR", {
        errors: { name: ["reserved_name"] },
      });
    }

    // Variáveis obrigatórias por modelo staff-initiated: sem {{signUrl}}
    // o pedido de assinatura sai sem a ligação que o cliente precisa
    // para abrir o documento — a mensagem chega mas não serve. O canal
    // IN_APP é a confirmação para o staff e deliberadamente não leva link.
    const requiredVar =
      (input.channel ?? existing.channel) === "IN_APP"
        ? undefined
        : REQUIRED_TEMPLATE_VARS[input.name || existing.name];
    if (
      requiredVar &&
      !(input.body ?? existing.body ?? "").includes(requiredVar)
    ) {
      throw new AppError("VALIDATION_ERROR", {
        errors: { body: [`missing_${requiredVar}`] },
      });
    }

    const updated = await updateNotificationTemplateRepo(tx, id, {
      body: input.body,
      channel: input.channel,
      isDefault: input.isDefault,
      name: input.name,
    });

    // Rename dentro de WHATSAPP: a fila migra só quando o nome antigo
    // NÃO está APPROVED — se está, a Meta mantém o modelo e as entradas
    // drenam por ele, e migrar para um nome em revisão expirava avisos
    // que iam a tempo. Um nome sem aprovação nunca é reconsultado pelo
    // sync — migrar é a única via de a aprovação do nome novo chegar à
    // fila.
    const renamedInWhatsapp =
      input.name &&
      input.name !== existing.name &&
      existing.channel === "WHATSAPP" &&
      updated.channel === "WHATSAPP";
    if (renamedInWhatsapp) {
      const settings = await findShopSettingsUnique(tx);
      if (templateStatusOf(settings, existing.name) !== "APPROVED") {
        await migrateQueuedToRenamed(tx, existing.name, input.name);
      }
    }

    return updated;
  });
}

/**
 * Move entradas QUEUED para o nome novo — vars recomputam a ordem pelo
 * corpo atual no envio; entries só-posicionais (formato antigo) ficam
 * sob o nome antigo, que a Meta mantém. nextRetryAt/error limpos: um
 * nome já aprovado não deve esperar o ciclo de adiamento.
 */
async function migrateQueuedToRenamed(
  tx: DbClient,
  oldName: string,
  newName: string
): Promise<void> {
  const queued = await tx.notificationOutbox.findMany({
    select: { id: true, templateParams: true },
    where: {
      channel: "WHATSAPP",
      status: OutboxStatus.QUEUED,
      templateName: oldName,
    },
  });
  for (const q of queued) {
    const p = q.templateParams;
    const migratable =
      p === null ||
      (!Array.isArray(p) &&
        typeof p === "object" &&
        typeof (p as { vars?: unknown }).vars === "object");
    if (migratable) {
      await tx.notificationOutbox.update({
        data: { error: null, nextRetryAt: null, templateName: newName },
        where: { id: q.id },
      });
    }
  }
}

export async function testAiConnection(prisma: PrismaClient) {
  assertNotDemoMode();
  const settings = await findAiSettingsUnique(prisma);
  if (!settings) {
    return { message: "AI settings not configured", success: false };
  }
  if (!settings.endpointUrl) {
    return { message: "Endpoint URL is not set", success: false };
  }

  // The URL is fetched server-side: only http(s) endpoints are probed, and
  // redirects are not followed (a redirect could launder the probe to a
  // different internal address than the one the owner configured).
  let endpoint: URL;
  try {
    endpoint = new URL(settings.endpointUrl);
  } catch {
    return { message: "Endpoint URL is not valid", success: false };
  }
  if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") {
    return {
      message: "Endpoint URL must use http or https",
      success: false,
    };
  }

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (settings.apiKeyEncrypted) {
      const apiKey = isEncrypted(settings.apiKeyEncrypted)
        ? decryptSecret(settings.apiKeyEncrypted)
        : settings.apiKeyEncrypted;
      if (!apiKey) {
        return {
          message: "Stored API key could not be decrypted",
          success: false,
        };
      }
      headers.Authorization = `Bearer ${apiKey}`;
    }

    if (
      !endpoint.pathname
        .replace(TRAILING_SLASH, "")
        .endsWith("/chat/completions")
    ) {
      endpoint.pathname = `${endpoint.pathname.replace(TRAILING_SLASH, "")}/chat/completions`;
    }
    const response = await fetch(endpoint, {
      body: JSON.stringify({
        max_tokens: 1,
        messages: [{ content: "ping", role: "user" }],
        model: settings.model ?? "gpt-4",
      }),
      headers,
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });

    if (response.ok) {
      return { message: "Connection successful", success: true };
    }
    return {
      message: `HTTP ${response.status}: ${response.statusText}`,
      success: false,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return { message, success: false };
  }
}

/**
 * Marca o início da transição de 30 dias do envio Meta direto/local no
 * primeiro arranque da versão nova. A decisão de produto é gravar a data
 * incondicionalmente — mesmo sem token Meta, consentimento Cloud ou qualquer
 * abertura das Definições. O updateMany condicional só protege a
 * imutabilidade do timestamp e corridas de arranque; não é uma condição
 * funcional.
 */
export async function stampWhatsAppLocalDeprecationStartedAtOnce(
  prisma: PrismaClient
): Promise<Date> {
  // Numa instalação nova a row singleton ainda pode não existir — o sunset
  // conta desde o arranque mesmo antes de alguém abrir o setup/settings.
  await getOrCreateShopSettings(prisma);
  const startedAt = new Date();
  const result = await prisma.shopSettings.updateMany({
    data: { whatsappLocalDeprecationStartedAt: startedAt },
    where: { id: "default", whatsappLocalDeprecationStartedAt: null },
  });
  if (result.count !== 0) {
    return startedAt;
  }
  // Outro arranque/worker ganhou a corrida — o valor dele é o início
  // canónico da transição, não o nosso timestamp concorrente.
  const fresh = await findShopSettingsUnique(prisma);
  return fresh?.whatsappLocalDeprecationStartedAt ?? startedAt;
}

/**
 * Marca o aviso retrospetivo das lojas grandfathered como visto/dispensado
 * uma única vez. O updateMany leva a própria condição do aviso — duas
 * confirmações concorrentes não se sobrescrevem e uma loja que entretanto
 * consentiu/revogou não ganha um timestamp que não lhe pertence.
 */
export async function markWhatsAppCloudMigrationNoticeSeenOnce(
  prisma: PrismaClient
): Promise<Date | null> {
  await getOrCreateShopSettings(prisma);
  const seenAt = new Date();
  const result = await prisma.shopSettings.updateMany({
    data: { whatsappCloudMigrationNoticeSeenAt: seenAt },
    where: {
      id: "default",
      whatsappCloudConsentAt: null,
      whatsappCloudMigrationNoticeSeenAt: null,
      whatsappCredentialsAtCloud: true,
    },
  });
  if (result.count !== 0) {
    return seenAt;
  }
  // Outro pedido ganhou a corrida — o timestamp dele é o aceite canónico.
  // Se não houver timestamp, a condição do aviso já não se verifica.
  const fresh = await findShopSettingsUnique(prisma);
  return fresh?.whatsappCloudMigrationNoticeSeenAt ?? null;
}

export async function getWhatsAppSettings(prisma: PrismaClient) {
  const [row, migrationEvents] = await Promise.all([
    findShopSettingsUnique(prisma),
    listWhatsAppMigrationEvents(prisma),
  ]);
  if (!row) {
    return {
      botDailyCap: 200,
      botDisclaimerAccepted: false,
      botSuspendedAt: null,
      businessId: null,
      cloudConsentAccepted: false,
      cloudMigrationNoticePending: false,
      credentialsAtCloud: false,
      disclaimerAccepted: false,
      enabled: false,
      evolutionInstance: null,
      evolutionUrl: null,
      hasApiToken: false,
      hasEvolutionApiKey: false,
      localDeprecationStartedAt: null,
      migrationEvents,
      phoneNumberId: null,
      remarketingCooldownDays: 180,
      remarketingDays: 90,
      remarketingEnabled: false,
      remarketingModule: false,
      pickupReminderTemplate: null,
      remarketingTemplate: null,
      trackingBaseUrl: null,
      transport: "meta",
      whatsappModule: false,
    };
  }
  return {
    botDailyCap: row.whatsappBotDailyCap,
    botDisclaimerAccepted: Boolean(row.whatsappBotDisclaimerAt),
    botSuspendedAt: row.whatsappBotSuspendedAt,
    businessId: row.whatsappBusinessId,
    cloudConsentAccepted: Boolean(row.whatsappCloudConsentAt),
    cloudMigrationNoticePending: Boolean(
      row.whatsappCredentialsAtCloud &&
        !row.whatsappCloudConsentAt &&
        !row.whatsappCloudMigrationNoticeSeenAt
    ),
    credentialsAtCloud: row.whatsappCredentialsAtCloud,
    disclaimerAccepted: Boolean(row.whatsappLocalDisclaimerAt),
    enabled: row.whatsappEnabled,
    evolutionInstance: row.evolutionInstance,
    evolutionUrl: row.evolutionUrl,
    hasApiToken: Boolean(row.whatsappApiTokenEncrypted),
    hasEvolutionApiKey: Boolean(row.evolutionApiKeyEncrypted),
    localDeprecationStartedAt: row.whatsappLocalDeprecationStartedAt,
    migrationEvents,
    phoneNumberId: row.whatsappPhoneNumberId,
    remarketingCooldownDays: row.remarketingCooldownDays,
    remarketingDays: row.remarketingDays,
    remarketingEnabled: row.remarketingEnabled,
    remarketingModule: isModuleEnabled(row, "remarketing"),
    pickupReminderTemplate: row.pickupReminderTemplate,
    remarketingTemplate: row.remarketingTemplate,
    trackingBaseUrl: row.trackingBaseUrl,
    transport: row.whatsappTransport,
    whatsappModule: isModuleEnabled(row, "whatsapp-bot"),
  };
}

interface WhatsAppUpsertData {
  evolutionApiKeyEncrypted?: string;
  evolutionInstance?: string | null;
  evolutionUrl?: string | null;
  pickupReminderTemplate?: string | null;
  remarketingCooldownDays?: number;
  remarketingDays?: number;
  remarketingEnabled?: boolean;
  remarketingTemplate?: string | null;
  trackingBaseUrl?: string | null;
  whatsappApiTokenEncrypted?: string;
  whatsappApiTokenWrittenAt?: Date | null;
  whatsappBotDailyCap?: number;
  whatsappBotDisclaimerAt?: Date;
  whatsappBotDisclaimerUserId?: string | null;
  whatsappBotSuspendedAt?: Date | null;
  whatsappBusinessId?: string;
  whatsappCredentialsAtCloud?: boolean;
  whatsappEnabled?: boolean;
  whatsappLocalDisclaimerAt?: Date;
  whatsappPhoneNumberId?: string;
  whatsappTransport?: string;
}

/** Campos do transporte local (Evolution) — separados para baixar a complexidade do upsert. */
function applyEvolutionFields(
  data: WhatsAppUpsertData,
  input: UpdateWhatsAppSettingsInput,
  userId?: string
): void {
  if (input.transport !== undefined) {
    data.whatsappTransport = input.transport;
  }
  if (input.evolutionUrl !== undefined) {
    data.evolutionUrl = input.evolutionUrl.trim() || null;
  }
  if (input.evolutionInstance !== undefined) {
    data.evolutionInstance = input.evolutionInstance.trim() || null;
  }
  if (input.evolutionApiKey !== undefined && input.evolutionApiKey !== "") {
    data.evolutionApiKeyEncrypted = encryptSecret(input.evolutionApiKey);
  }
  if (input.disclaimerAccepted === true) {
    // Timestamp do aceite — o transporte local só resolve com ele.
    data.whatsappLocalDisclaimerAt = new Date();
  }
  if (input.botDisclaimerAccepted === true) {
    // Termo do bot (§5.7) — separado do disclaimer do transporte.
    // Re-aceitar também desfaz a suspensão automática por erro de sessão.
    data.whatsappBotDisclaimerAt = new Date();
    data.whatsappBotDisclaimerUserId = userId ?? null;
    data.whatsappBotSuspendedAt = null;
  }
  if (input.botDailyCap !== undefined) {
    data.whatsappBotDailyCap = input.botDailyCap;
  }
}

/**
 * Regista o consentimento Cloud Meta uma única vez. O timestamp é parte
 * da auditoria do aceite e não pode ser reiniciado por PUTs repetidos ou
 * por uma corrida entre dois requests concorrentes.
 */
async function recordWhatsAppCloudConsentOnce(
  prisma: PrismaClient,
  consentInput: boolean | undefined,
  current: Date | null
): Promise<Date | null> {
  if (consentInput !== true || current) {
    return current;
  }
  const consentAt = new Date();
  const result = await prisma.shopSettings.updateMany({
    data: { whatsappCloudConsentAt: consentAt },
    where: { id: "default", whatsappCloudConsentAt: null },
  });
  if (result.count !== 0) {
    return consentAt;
  }
  // Outro request ganhou a corrida — preserva o aceite canónico.
  const fresh = await findShopSettingsUnique(prisma);
  return fresh?.whatsappCloudConsentAt ?? consentAt;
}

export async function upsertWhatsAppSettings(
  prisma: PrismaClient,
  input: UpdateWhatsAppSettingsInput,
  userId?: string
) {
  const data: WhatsAppUpsertData = {};
  const current =
    input.phoneNumberId === undefined
      ? null
      : await findShopSettingsUnique(prisma);
  if (input.enabled !== undefined) {
    data.whatsappEnabled = input.enabled;
  }
  if (input.remarketingEnabled !== undefined) {
    data.remarketingEnabled = input.remarketingEnabled;
  }
  if (input.remarketingDays !== undefined) {
    data.remarketingDays = input.remarketingDays;
  }
  if (input.remarketingCooldownDays !== undefined) {
    data.remarketingCooldownDays = input.remarketingCooldownDays;
  }
  if (input.pickupReminderTemplate !== undefined) {
    data.pickupReminderTemplate = input.pickupReminderTemplate || null;
  }
  if (input.remarketingTemplate !== undefined) {
    data.remarketingTemplate = input.remarketingTemplate || null;
  }
  if (input.businessId !== undefined) {
    data.whatsappBusinessId = input.businessId;
  }
  if (input.phoneNumberId !== undefined) {
    const phoneNumberChanged =
      current?.whatsappPhoneNumberId !== input.phoneNumberId;
    // Depois do primeiro envio Cloud o token local é apagado de propósito.
    // Nesse estado já não há segredo para associar a um phone_number_id novo;
    // aceitar a mudança sem token de substituição apagava o relay sem deixar
    // caminho de envio. A UI mostra o mesmo requisito antes do save.
    assertCloudPhoneRotationPossible(current, input);
    data.whatsappPhoneNumberId = input.phoneNumberId;
    // O phone_number_id faz parte da credencial guardada na Cloud. Mudar
    // para um ID novo invalida a migração anterior mesmo quando o token se
    // mantém — a gravação seguinte (e o poller como rede) volta a enviar o
    // par token+phone_number_id pela fila serializada.
    if (phoneNumberChanged) {
      data.whatsappCredentialsAtCloud = false;
    }
  }
  if (input.trackingBaseUrl !== undefined) {
    data.trackingBaseUrl = input.trackingBaseUrl.trim() || null;
  }
  if (input.apiToken !== undefined && input.apiToken !== "") {
    data.whatsappApiTokenEncrypted = encryptSecret(input.apiToken);
    // A data distingue tokens legados de tokens introduzidos depois do
    // sunset apenas para completar o upload consentido para a Cloud.
    data.whatsappApiTokenWrittenAt = new Date();
    // Um token novo ainda não está na Cloud. Repor a flag aqui é o que
    // permite um re-upload futuro; enquanto a flag estiver true, o push
    // pode tratar o token local residual como o mesmo já migrado.
    data.whatsappCredentialsAtCloud = false;
  }
  applyEvolutionFields(data, input, userId);

  // O webhook inbound da Evolution tem segredo próprio, separado do
  // SMS — partilhá-lo dava a quem lê a config do webhook na Evolution a
  // credencial que autentica envios SMS (decisões de orçamento), e a
  // rotação do token SMS ao gravar o gateway partia o callback do bot.
  // Gera-se ao aceitar o termo, sem rodar um token já emitido.
  if (input.botDisclaimerAccepted === true) {
    await prisma.shopSettings.updateMany({
      data: { evolutionWebhookToken: generateSmsWebhookToken() },
      where: { id: "default", evolutionWebhookToken: null },
    });
  }

  const updated = await upsertShopSettingsRepo(prisma, {
    create: whatsAppCreateData(data),
    update: data as Record<string, unknown>,
    where: { id: "default" },
  });

  const whatsappCloudConsentAt = await recordWhatsAppCloudConsentOnce(
    prisma,
    input.cloudConsent,
    updated.whatsappCloudConsentAt ?? null
  );

  return {
    ...updated,
    whatsappCloudConsentAt,
  };
}

function whatsAppCreateData(data: WhatsAppUpsertData) {
  return {
    evolutionApiKeyEncrypted: data.evolutionApiKeyEncrypted ?? null,
    evolutionInstance: data.evolutionInstance ?? null,
    evolutionUrl: data.evolutionUrl ?? null,
    id: "default",
    shopName: "",
    trackingBaseUrl: data.trackingBaseUrl ?? null,
    whatsappApiTokenEncrypted: data.whatsappApiTokenEncrypted ?? null,
    whatsappApiTokenWrittenAt: data.whatsappApiTokenWrittenAt ?? null,
    whatsappBusinessId: data.whatsappBusinessId ?? null,
    whatsappEnabled: data.whatsappEnabled ?? false,
    whatsappLocalDisclaimerAt: data.whatsappLocalDisclaimerAt ?? null,
    whatsappPhoneNumberId: data.whatsappPhoneNumberId ?? null,
    whatsappTransport: data.whatsappTransport ?? "meta",
  };
}

export async function getSmsSettings(prisma: PrismaClient) {
  const row = await findShopSettingsUnique(prisma);
  return {
    enabled: row?.smsEnabled ?? false,
    gatewayUrl: row?.smsGatewayUrl ?? null,
    gatewayUser: row?.smsGatewayUser ?? null,
    hasPassword: Boolean(row?.smsGatewayPasswordEncrypted),
    // Todo o SMS é Pro (decisão 2026-11-23) — moduleEnabled reflete o
    // módulo "sms" fresco e a UI mostra o card locked sem ele; o
    // gateway LAN é apenas o fallback do caminho Cloud.
    moduleEnabled: isModuleEnabled(row, "sms"),
  };
}

export async function upsertSmsSettings(
  prisma: PrismaClient,
  input: UpdateSmsSettingsInput
) {
  const data: {
    smsEnabled?: boolean;
    smsGatewayUrl?: string | null;
    smsGatewayUser?: string | null;
    smsGatewayPasswordEncrypted?: string;
    smsWebhookToken?: string;
  } = {};
  if (input.enabled !== undefined) {
    data.smsEnabled = input.enabled;
  }
  // O token só muda quando pedido (rotateWebhookToken) ou quando falta —
  // um save de rotina (ativar, trocar a URL do gateway…) regenerava-o e
  // a URL inbound no Android morria silenciosamente até ser regravada.
  if (input.rotateWebhookToken) {
    data.smsWebhookToken = generateSmsWebhookToken();
  } else if (input.enabled) {
    const current = await findShopSettingsUnique(prisma);
    // Instalações antigas partilhavam este segredo com o webhook da
    // Evolution — tokens iguais significam que uma cópia continua a
    // autenticar SMS de entrada. Ao reativar o gateway (off→on) roda-se
    // o token para invalidar a cópia partilhada.
    const reactivating = current != null && current.smsEnabled === false;
    const sharedWithEvolution =
      current?.smsWebhookToken != null &&
      current.smsWebhookToken === current.evolutionWebhookToken;
    if (!current?.smsWebhookToken || (reactivating && sharedWithEvolution)) {
      data.smsWebhookToken = generateSmsWebhookToken();
    }
  }
  if (input.gatewayUrl !== undefined) {
    data.smsGatewayUrl = input.gatewayUrl.trim() || null;
  }
  if (input.gatewayUser !== undefined) {
    data.smsGatewayUser = input.gatewayUser.trim() || null;
  }
  if (input.gatewayPassword !== undefined && input.gatewayPassword !== "") {
    data.smsGatewayPasswordEncrypted = encryptSecret(input.gatewayPassword);
  }

  return await upsertShopSettingsRepo(prisma, {
    create: {
      id: "default",
      shopName: "",
      smsEnabled: data.smsEnabled ?? false,
      smsGatewayPasswordEncrypted: data.smsGatewayPasswordEncrypted ?? null,
      smsGatewayUrl: data.smsGatewayUrl ?? null,
      smsGatewayUser: data.smsGatewayUser ?? null,
      smsWebhookToken: data.smsWebhookToken ?? null,
    },
    update: data,
    where: { id: "default" },
  });
}

export async function getInvoicingSettings(prisma: PrismaClient) {
  const row = await findShopSettingsUnique(prisma);
  const fiscalRegion = row?.fiscalRegion ?? "CONTINENTE";
  return {
    enabled: row?.invoicingEnabled ?? false,
    fiscalRegion,
    module: isModuleEnabled(row, "invoicing"),
    normalRatePercent: normalVatRatePercent(fiscalRegion),
    taxExternalId: row?.invoicingTaxExternalId ?? null,
    taxName: row
      ? row.invoicingTaxName
      : expectedInvoicingTaxName(fiscalRegion, null),
    tradeInAutoPurgeYears: row?.tradeInAutoPurgeYears ?? null,
  };
}

export async function upsertInvoicingSettings(
  prisma: PrismaClient,
  input: UpdateInvoicingSettingsInput
) {
  const data: {
    fiscalRegion?: "ACORES" | "CONTINENTE" | "MADEIRA";
    invoicingEnabled?: boolean;
    invoicingTaxExternalId?: string | null;
    invoicingTaxName?: string;
    tradeInAutoPurgeYears?: number | null;
  } = {};
  if (input.enabled !== undefined) {
    data.invoicingEnabled = input.enabled;
  }
  if (input.taxExternalId !== undefined) {
    data.invoicingTaxExternalId = input.taxExternalId.trim() || null;
  }
  if (input.taxName !== undefined) {
    data.invoicingTaxName = input.taxName.trim();
  }
  if (input.fiscalRegion !== undefined) {
    data.fiscalRegion = input.fiscalRegion;
  }
  if (input.tradeInAutoPurgeYears !== undefined) {
    data.tradeInAutoPurgeYears = input.tradeInAutoPurgeYears;
  }

  return await withInvoicingConfigLock(() =>
    upsertShopSettingsRepo(prisma, {
      create: {
        id: "default",
        fiscalRegion: data.fiscalRegion ?? "CONTINENTE",
        invoicingEnabled: data.invoicingEnabled ?? false,
        invoicingTaxExternalId: data.invoicingTaxExternalId ?? null,
        invoicingTaxName: data.invoicingTaxName ?? "IVA23",
        tradeInAutoPurgeYears: data.tradeInAutoPurgeYears ?? null,
        shopName: "",
      },
      update: data,
      where: { id: "default" },
    })
  );
}

/** Uma conta/serviço de faturação novo nunca herda o imposto escolhido na
 * conta anterior. O nome fica vazio (configurações antigas continuam com o
 * valor legado); o identificador externo volta sempre a null. */
export async function clearInvoicingTaxSelection(prisma: PrismaClient) {
  return await upsertInvoicingSettings(prisma, {
    taxExternalId: "",
    taxName: "",
  });
}
