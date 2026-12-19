import type { NotifyChannel } from "@generated/client";
import type { RoleType } from "@shared/constants/roles.js";
import { resolveShopTimezone } from "../../shared/timezones";
import { findCustomerByPhone } from "../repositories/customer.repository.js";
import {
  createManyAndReturnInAppNotifications,
  findManyNotificationTemplatesByName,
  findManyUsers,
} from "../repositories/notification.repository.js";
import { findShopSettingsUnique } from "../repositories/settings.repository.js";
import type { DbClient } from "../repositories/types.js";
import { logger } from "../utils/logger.js";
import { isModuleEnabled } from "../utils/modules.js";
import {
  queueNotification,
  STAFF_INITIATED_TEMPLATES,
} from "./notification-outbox.service.js";
import { renderTemplate } from "./notification-renderer.js";
import { metaConditionalVars } from "./whatsapp-templates.service.js";

interface NotifyEvent {
  context: {
    customerName?: string;
    jobCode?: string;
    recipientPhone?: string;
    [key: string]: string | undefined;
  };
  /** Hard send deadline — outbox entries past it are cancelled, not sent. */
  deliverBy?: Date;
  eventId?: string;
  eventName: string;
  /** Channels this event must not dispatch to (e.g. WhatsApp when the
   * caller already sent a Meta template directly — freeform text would
   * be rejected by the Graph API outside the 24h window). */
  excludeChannels?: NotifyChannel[];
  jobId?: string;
  recipients: {
    role?: RoleType;
    userIds?: string[];
  };
}

interface ChannelHandlerContext {
  jobId?: string;
  /** Vars de {{if}} garantidas pela config — mantêm-se no template Meta. */
  metaKeep?: Record<string, boolean>;
  smsEnabled: boolean;
  templateBody: string;
  templateVars: Record<string, string>;
  whatsappEnabled: boolean;
}

interface ChannelHandler {
  handle(
    prisma: DbClient,
    app: {
      wsBroadcast?: (
        predicate: (c: { role: string; userId: string }) => boolean,
        payload: Record<string, unknown>
      ) => void;
    },
    event: NotifyEvent,
    context: ChannelHandlerContext
  ): Promise<void>;
}

const inAppHandler: ChannelHandler = {
  async handle(prisma, app, event, context) {
    const userIds = event.recipients.userIds;
    let resolved: string[];
    if (userIds?.length) {
      resolved = userIds;
    } else if (event.recipients.role) {
      const users = await findManyUsers(
        prisma,
        { isActive: true, role: event.recipients.role },
        { id: true }
      );
      resolved = users.map((u) => u.id);
      if (resolved.length === 0) {
        return;
      }
    } else {
      logger.warn(
        `[notify] IN_APP handler: no userIds or role for event ${event.eventName} — skipping`
      );
      return;
    }

    const shopSettings = await findShopSettingsUnique(prisma);
    const message = renderTemplate(
      context.templateBody,
      context.templateVars,
      "en",
      resolveShopTimezone(shopSettings)
    );

    const notifications = await createManyAndReturnInAppNotifications(
      prisma,
      resolved.map((userId) => ({
        jobId: event.jobId ?? null,
        message,
        type: event.eventName,
        userId,
      }))
    );

    if (app.wsBroadcast && notifications.length > 0) {
      const notifyUserIds = new Set(resolved);
      for (const notification of notifications) {
        app.wsBroadcast((c) => notifyUserIds.has(c.userId), {
          notification: {
            createdAt: notification.createdAt,
            id: notification.id,
            job: event.jobId
              ? {
                  id: event.jobId,
                  jobCode: context.templateVars.jobCode ?? "",
                }
              : null,
            message: notification.message,
            readAt: null,
            type: notification.type,
          },
          type: "NOTIFICATION",
        });
      }
    }
  },
};

const whatsAppHandler: ChannelHandler = {
  async handle(prisma, _app, event, context) {
    // Disabled channel never creates outbox entries — a dead QUEUED row
    // would sit forever or flush late when the channel is re-enabled.
    if (!context.whatsappEnabled) {
      return;
    }
    const phone = event.context.recipientPhone;
    if (!phone) {
      logger.warn(
        `[notify] WHATSAPP handler: no recipientPhone for event ${event.eventName} — skipping`
      );
      return;
    }
    // Consent gate at enqueue time: customers who did not opt in never
    // even enter the outbox. The outbox re-checks at send time.
    // Staff-initiated templates (e.g. the signing link the staff just sent
    // at the counter) are transactional — the staff click is the consent
    // context, and the customer may not have a record yet at intake.
    const customer = await findCustomerByPhone(prisma, phone);
    if (
      !(
        STAFF_INITIATED_TEMPLATES.has(event.eventName) ||
        customer?.whatsappConsent
      )
    ) {
      logger.info(
        `[notify] WHATSAPP handler: no WhatsApp consent for ${phone} on ${event.eventName} — skipping`
      );
      return;
    }
    await queueNotification(prisma, {
      channel: "WHATSAPP",
      deliverBy: event.deliverBy,
      jobId: event.jobId,
      metaKeep: context.metaKeep,
      recipientPhone: phone,
      templateBody: context.templateBody,
      templateName: event.eventName,
      templateVars: context.templateVars,
    });
  },
};

const WA_BOLD_RE = /\*/g;

const smsHandler: ChannelHandler = {
  async handle(prisma, _app, event, context) {
    if (!context.smsEnabled) {
      return;
    }
    const phone = event.context.recipientPhone;
    if (!phone) {
      logger.warn(
        `[notify] SMS handler: no recipientPhone for event ${event.eventName} — skipping`
      );
      return;
    }
    // Mesmo consent gate do WhatsApp — a flag whatsappConsent é o opt-in
    // do cliente a mensagens automáticas, qualquer que seja o canal.
    // Templates iniciados pelo staff (link de assinatura) são transacionais
    // e passam sem opt-in — ver STAFF_INITIATED_TEMPLATES.
    const customer = await findCustomerByPhone(prisma, phone);
    if (
      !(
        STAFF_INITIATED_TEMPLATES.has(event.eventName) ||
        customer?.whatsappConsent
      )
    ) {
      logger.info(
        `[notify] SMS handler: no messaging consent for ${phone} on ${event.eventName} — skipping`
      );
      return;
    }
    await queueNotification(prisma, {
      channel: "SMS",
      deliverBy: event.deliverBy,
      jobId: event.jobId,
      recipientPhone: phone,
      templateBody: context.templateBody,
      templateName: event.eventName,
      templateVars: context.templateVars,
    });
  },
};

const HANDLERS: Record<NotifyChannel, ChannelHandler> = {
  IN_APP: inAppHandler,
  SMS: smsHandler,
  WHATSAPP: whatsAppHandler,
};

const DEFAULT_IN_APP_BODY =
  "{{eventName}}{{if jobCode}} — Job {{jobCode}}{{endif}}";

/**
 * Production dispatch supplies shop-level values from ShopSettings so
 * templates render for every channel without relying on testNotification:
 * shopName for signatures ({{if shopName}} — {{shopName}}{{endif}}),
 * trackingBaseUrl for customer links, whatsappEnabled to gate the channel.
 * Event contexts may still override shopName explicitly.
 */
async function resolveShopNotificationConfig(prisma: DbClient): Promise<{
  currency: string;
  reviewUrl: string | null;
  shopName: string;
  smsEnabled: boolean;
  trackingBaseUrl: string | null;
  whatsappEnabled: boolean;
}> {
  try {
    const shop = await findShopSettingsUnique(prisma);
    // Decisão 2026-11-23: toda a mensagem é Pro — sem o módulo fresco
    // ("whatsapp-bot"/"sms") o handler não cria outbox entries, mesmo
    // com o toggle e o transporte configurados.
    const waModule = isModuleEnabled(shop, "whatsapp-bot");
    const smsModule = isModuleEnabled(shop, "sms");
    if (shop?.whatsappEnabled && !waModule) {
      logger.info(
        '[notify] WHATSAPP channel unavailable — module "whatsapp-bot" not entitled; outbound suppressed'
      );
    }
    if (shop?.smsEnabled && !smsModule) {
      logger.info(
        '[notify] SMS channel unavailable — module "sms" not entitled; outbound suppressed'
      );
    }
    return {
      currency: shop?.currency ?? "EUR",
      reviewUrl: shop?.reviewUrl ?? null,
      shopName: shop?.shopName ?? "",
      // Com o módulo "sms" a loja envia pela Cloud/device mesmo sem
      // gateway LAN ligado; sem módulo não há SMS em modo nenhum.
      smsEnabled: smsModule,
      trackingBaseUrl: shop?.trackingBaseUrl ?? null,
      whatsappEnabled: Boolean(shop?.whatsappEnabled) && waModule,
    };
  } catch (err) {
    // Notifications are best-effort: never block dispatch on a
    // settings lookup failure (e.g. row not seeded yet).
    logger.warn({ err }, "failed to resolve shop settings for notification");
    return {
      currency: "EUR",
      reviewUrl: null,
      shopName: "",
      smsEnabled: false,
      trackingBaseUrl: null,
      whatsappEnabled: false,
    };
  }
}

const NON_DIGIT_RE = /\D/g;
const TRAILING_SLASH_RE = /\/+$/;

/**
 * Deep link into the public tracking page:
 * /tracking/<code>?phone4=<last4>[&respondToken=<token>]
 * opens the job view straight from the WhatsApp/SMS/email message.
 * The respondToken is a capability secret for quote replies — only
 * included when the notify context carries one (quote_sent).
 * Only built when the shop configured a public base URL.
 */
function buildTrackingUrl(
  trackingBaseUrl: string,
  jobCode: string,
  recipientPhone: string,
  respondToken?: string
): string | null {
  const phone4 = recipientPhone.replace(NON_DIGIT_RE, "").slice(-4);
  if (phone4.length !== 4) {
    return null;
  }
  const base = trackingBaseUrl.replace(TRAILING_SLASH_RE, "");
  const params = new URLSearchParams({ phone4 });
  if (respondToken) {
    params.set("respondToken", respondToken);
  }
  return `${base}/tracking/${encodeURIComponent(jobCode)}?${params.toString()}`;
}

function buildTemplateVars(
  context: NotifyEvent["context"],
  shopName: string
): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(context)) {
    if (v !== undefined) {
      vars[k] = v;
    }
  }
  // Context-provided shopName (if any) wins over the settings value.
  if (shopName && vars.shopName === undefined) {
    vars.shopName = shopName;
  }
  return vars;
}

function resolveInAppBody(
  templates: { body: string; channel: NotifyChannel }[]
): string {
  const inAppTemplate = templates.find((t) => t.channel === "IN_APP");
  return inAppTemplate?.body ?? DEFAULT_IN_APP_BODY;
}

export async function notify(
  app: {
    prisma: DbClient;
    wsBroadcast?: (
      predicate: (c: { role: string; userId: string }) => boolean,
      payload: Record<string, unknown>
    ) => void;
  },
  event: NotifyEvent
): Promise<void> {
  const templates = await findManyNotificationTemplatesByName(
    app.prisma,
    event.eventName
  );

  const shop = await resolveShopNotificationConfig(app.prisma);
  // Pull respondToken out before template vars — capability secret belongs
  // only in the tracking deep link, never as a standalone placeholder.
  const { respondToken: quoteRespondToken, ...notifyContext } = event.context;
  const templateVars = buildTemplateVars(notifyContext, shop.shopName);
  if (templateVars.currency === undefined) {
    templateVars.currency = shop.currency;
  }
  if (
    shop.trackingBaseUrl &&
    templateVars.jobCode &&
    event.context.recipientPhone
  ) {
    const trackingUrl = buildTrackingUrl(
      shop.trackingBaseUrl,
      templateVars.jobCode,
      event.context.recipientPhone,
      quoteRespondToken
    );
    if (trackingUrl) {
      templateVars.trackingUrl = trackingUrl;
    }
  }
  if (shop.reviewUrl && templateVars.reviewUrl === undefined) {
    templateVars.reviewUrl = shop.reviewUrl;
  }
  const inAppBody = resolveInAppBody(templates);

  const excluded = new Set(event.excludeChannels ?? []);

  if (!excluded.has("IN_APP")) {
    await HANDLERS.IN_APP.handle(app.prisma, app, event, {
      jobId: event.jobId,
      smsEnabled: shop.smsEnabled,
      templateBody: inAppBody,
      templateVars,
      whatsappEnabled: shop.whatsappEnabled,
    });
  }

  for (const template of templates) {
    if (template.channel === "IN_APP" || excluded.has(template.channel)) {
      continue;
    }
    const handler = HANDLERS[template.channel];
    if (!handler) {
      logger.warn(
        `[notify] No handler for channel ${template.channel} — skipping`
      );
      continue;
    }
    await handler.handle(app.prisma, app, event, {
      jobId: event.jobId,
      metaKeep: metaConditionalVars(shop),
      smsEnabled: shop.smsEnabled,
      templateBody: template.body,
      templateVars,
      whatsappEnabled: shop.whatsappEnabled,
    });
  }

  // SMS fallback: a loja que não criou templates SMS específicos envia o
  // corpo WhatsApp — é texto simples; os marcadores *bold* saem porque o
  // SMS os mostraria literalmente. Um template SMS explícito ganha
  // sempre (já tratado no loop acima).
  const smsTemplate = templates.find((t) => t.channel === "SMS");
  const waTemplate = templates.find((t) => t.channel === "WHATSAPP");
  if (!smsTemplate && waTemplate && !excluded.has("SMS")) {
    await HANDLERS.SMS.handle(app.prisma, app, event, {
      jobId: event.jobId,
      smsEnabled: shop.smsEnabled,
      templateBody: waTemplate.body.replace(WA_BOLD_RE, ""),
      templateVars,
      whatsappEnabled: shop.whatsappEnabled,
    });
  }
}

export type { NotifyEvent };
