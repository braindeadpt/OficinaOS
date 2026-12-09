import {
  effectiveDialCode,
  NATIONAL_NUMBER_LENGTHS,
} from "@shared/constants/countries.js";
import { decryptSecret, isEncrypted } from "../lib/crypto.js";
import { assertNotDemoMode } from "../lib/demo.js";

export interface WhatsAppConfig {
  apiToken: string;
  businessId: string;
  phoneNumberId: string;
}

interface SendResult {
  error?: string;
  /** wamid da mensagem aceite — correlação de reply-quote (ponto). */
  messageId?: string;
  success: boolean;
  /** A Graph pode ter aceite a mensagem antes de a resposta se perder. */
  uncertain?: boolean;
}

/** wamid da resposta Graph (`messages[0].id`) — best-effort: corpo
 *  ausente ou não-JSON segue sem id. */
async function graphMessageId(response: Response): Promise<string | undefined> {
  const body = (await Promise.resolve()
    .then(() => response.json())
    .catch(() => null)) as { messages?: { id?: string }[] } | null;
  return body?.messages?.[0]?.id;
}

export async function sendWhatsApp(
  config: WhatsAppConfig,
  to: string,
  message: string,
  countryCode?: string
): Promise<SendResult> {
  assertNotDemoMode();
  const url = `https://graph.facebook.com/v21.0/${config.phoneNumberId}/messages`;
  const payload = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: formatPhone(to, countryCode),
    type: "text",
    text: { body: message },
  };

  try {
    const response = await fetch(url, {
      body: JSON.stringify(payload),
      headers: {
        Authorization: `Bearer ${config.apiToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(15_000),
    });

    if (response.ok) {
      const messageId = await graphMessageId(response);
      return { ...(messageId ? { messageId } : {}), success: true };
    }
    let body = "";
    try {
      body = await response.text();
    } catch {
      // O status já confirma a rejeição; uma falha a ler o corpo não a
      // converte em entrega incerta.
      body = "";
    }
    return {
      success: false,
      error: `WhatsApp API ${response.status}: ${body.slice(0, 200)}`,
    };
  } catch (err) {
    // Timeout/reset depois do POST sair não prova não-submissão — a
    // resposta diferida não pode repetir este texto como falha confirmada.
    return {
      success: false,
      uncertain: true,
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

/**
 * Interactive Meta message (ponto: pedido de localização, botões de
 * resposta). `interactive` é o objeto Graph tal qual — a app constrói
 * location_request_message/button/list; aqui passa direto.
 */
export async function sendWhatsAppInteractiveMessage(
  config: WhatsAppConfig,
  to: string,
  interactive: Record<string, unknown>,
  countryCode?: string
): Promise<SendResult> {
  assertNotDemoMode();
  const url = `https://graph.facebook.com/v21.0/${config.phoneNumberId}/messages`;
  const payload = {
    interactive,
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: formatPhone(to, countryCode),
    type: "interactive",
  };

  try {
    const response = await fetch(url, {
      body: JSON.stringify(payload),
      headers: {
        Authorization: `Bearer ${config.apiToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(15_000),
    });

    if (response.ok) {
      return { success: true };
    }
    const body = await response.text();
    return {
      success: false,
      error: `WhatsApp API ${response.status}: ${body.slice(0, 200)}`,
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

/**
 * Business-initiated WhatsApp outside the 24h window must be a Meta
 * template message — freeform text is rejected by the Graph API.
 * `params` map to the template's positional body variables ({{1}}, {{2}}…).
 */
export async function sendWhatsAppTemplate(
  config: WhatsAppConfig,
  to: string,
  templateName: string,
  languageCode: string,
  params: string[],
  countryCode?: string
): Promise<SendResult> {
  assertNotDemoMode();
  const url = `https://graph.facebook.com/v21.0/${config.phoneNumberId}/messages`;
  const payload = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: formatPhone(to, countryCode),
    type: "template",
    template: {
      name: templateName,
      language: { code: languageCode },
      components: [
        {
          type: "body",
          parameters: params.map((text) => ({ type: "text", text })),
        },
      ],
    },
  };

  try {
    const response = await fetch(url, {
      body: JSON.stringify(payload),
      headers: {
        Authorization: `Bearer ${config.apiToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(15_000),
    });

    if (response.ok) {
      const messageId = await graphMessageId(response);
      return { ...(messageId ? { messageId } : {}), success: true };
    }
    const body = await response.text();
    return {
      success: false,
      error: `WhatsApp API ${response.status}: ${body.slice(0, 200)}`,
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

export function decryptWhatsAppConfig(encrypted: {
  apiTokenEncrypted: string;
  businessId: string;
  phoneNumberId: string;
}): WhatsAppConfig | null {
  if (
    !(
      encrypted.apiTokenEncrypted &&
      encrypted.phoneNumberId &&
      encrypted.businessId
    )
  ) {
    return null;
  }
  const apiToken = isEncrypted(encrypted.apiTokenEncrypted)
    ? decryptSecret(encrypted.apiTokenEncrypted)
    : encrypted.apiTokenEncrypted;
  if (!apiToken) {
    return null;
  }
  return {
    apiToken,
    businessId: encrypted.businessId,
    phoneNumberId: encrypted.phoneNumberId,
  };
}

export function formatPhone(phone: string, countryCode?: string): string {
  const trimmed = phone.trim();
  if (trimmed.startsWith("+")) {
    return trimmed;
  }
  const digits = trimmed.replace(/\D/g, "");
  const dialCode = effectiveDialCode(countryCode);
  if (digits.startsWith("00")) {
    // International prefix without "+": 00351912… → +351912…
    return `+${digits.slice(2)}`;
  }
  if (digits.startsWith("0")) {
    return `+${dialCode}${digits.slice(1)}`;
  }
  const nationalLen = NATIONAL_NUMBER_LENGTHS[countryCode ?? ""] ?? 9;
  if (digits.length <= nationalLen) {
    // Bare national number — the common entry format (912345678).
    return `+${dialCode}${digits}`;
  }
  // Longer than a national number: already carries a country code
  // (with or without ours) — just needs the "+".
  return `+${digits}`;
}
