import {
  COUNTRY_DIAL_CODES,
  NATIONAL_NUMBER_LENGTHS,
} from "../constants/countries.js";

/** Longest phone string accepted by the forms and API (E.164 + separators). */
export const PHONE_MAX_LENGTH = 32;

/** Separators people actually type; anything else is not a phone number. */
const PHONE_ALLOWED_RE = /^\+?[\d\s().-]+$/;
const PHONE_MIN_DIGITS = 7;
const PHONE_MAX_DIGITS = 15;

/**
 * Loose but real validation: optional leading "+", digits and the usual
 * separators only, with 7–15 digits (ITU E.164). This accepts "+351 912 345
 * 678", "912345678", "(21) 3456-7890" and rejects free text like "abc" or
 * a too-short "123", while leaving country-specific rules to the shop.
 */
export function isValidPhone(raw: string): boolean {
  const trimmed = raw.trim();
  if (!PHONE_ALLOWED_RE.test(trimmed)) {
    return false;
  }
  const digits = trimmed.replace(/\D/g, "");
  return digits.length >= PHONE_MIN_DIGITS && digits.length <= PHONE_MAX_DIGITS;
}

/**
 * Canonical form of a phone number for duplicate detection: separators
 * (spaces, dashes, dots, parentheses) are dropped and an international
 * "00" prefix becomes "+". "912 345 678", "912-345-678" and "912345678"
 * all normalize to "912345678"; "00351 912…" and "+351 912…" match too.
 *
 * Deliberately does not guess country codes: "912345678" and
 * "+351912345678" stay distinct, since the shop's default country is a
 * setting, not something the number itself says.
 */
export function normalizePhone(raw: string): string {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("+")) {
    return `+${digits}`;
  }
  if (digits.startsWith("00")) {
    return `+${digits.slice(2)}`;
  }
  return digits;
}

/**
 * Canonical E.164 form for storing NEW phone numbers: separators dropped,
 * "00" becomes "+", and a number without any country indicator gets the
 * shop's dial code prepended. "912 345 678", "+351 912 345 678" and
 * "00351 912345678" all normalize to "+351912345678" for a Portuguese
 * shop; a number already international ("+44…") stays untouched.
 *
 * Existing rows are never rewritten — this only applies at write time.
 */
export function normalizePhoneE164(raw: string, dialCode: string): string {
  const canonical = normalizePhone(raw);
  if (canonical.startsWith("+")) {
    return canonical;
  }
  // Trunk prefix: France, the UK and the US write national numbers with a
  // leading 0/1 that must NOT appear after the country code — "+3306…"
  // is invalid E.164 and breaks delivery. Portugal has no trunk digit, so
  // stripping leading zeros is a no-op there.
  const national = canonical.replace(LEADING_ZEROS, "");
  // Já traz o indicativo, sem o "+": "1 555 123 4567" nos EUA ou
  // "351912345678" em PT. Se os dígitos que sobram depois do indicativo
  // têm comprimento de número nacional, o indicativo não se repete.
  if (national.startsWith(dialCode) && national.length - dialCode.length >= 8) {
    return `+${national}`;
  }
  return `+${dialCode}${national}`;
}

/** Trunk-prefix zeros dropped when building E.164. */
const LEADING_ZEROS = /^0+/;

/** Portugal's country code, the one a search ignores. */
const PT_COUNTRY_CODE = "351";
/** A Portuguese national number is nine digits. */
const PT_NATIONAL_LENGTH = 9;

/**
 * The digits a phone search compares: separators are ignored, and so is a
 * Portuguese country prefix ("+351", "00351", or a bare "351" in front of
 * nine digits). "+351 912 345 678", "00351912345678" and "912 345 678" all
 * search as "912345678". Other country codes are kept, since only +351 is
 * implied by a local number. Returns "" when there are no digits.
 */
export function phoneSearchDigits(
  raw: string,
  dialCode = PT_COUNTRY_CODE
): string {
  const trimmed = raw.trim();
  let digits = trimmed.replace(/\D/g, "");
  const international = trimmed.startsWith("+") || digits.startsWith("00");
  if (digits.startsWith("00")) {
    digits = digits.slice(2);
  }
  if (
    digits.startsWith(dialCode) &&
    (international || digits.length >= dialCode.length + PT_NATIONAL_LENGTH)
  ) {
    digits = digits.slice(dialCode.length);
  }
  // Trunk zero: quem pesquisa "0612345678" como escreveu no registo tem de
  // encontrar a ficha gravada como "+33612345678" — os zeros à esquerda
  // nunca são dígitos significativos em PT/FR/GB/US.
  return digits.replace(LEADING_ZEROS, "");
}

/** Fewer digits than this match too many numbers to be a phone search. */
export const MIN_PHONE_SEARCH_DIGITS = 3;

/**
 * Dígitos no formato internacional (sem "+" nem "00"), com o indicativo
 * do país da loja quando o número chega local. Regra única partilhada
 * pela chave de conversa, pelo phone guardado e pela espera da IA.
 */
export function internationalPhoneDigits(
  phone: string,
  countryCode = "PT"
): string {
  const trimmed = phone.trim();
  let digits = trimmed.replace(/\D/g, "");
  const international = trimmed.startsWith("+") || digits.startsWith("00");
  if (digits.startsWith("00")) {
    digits = digits.slice(2);
  }
  if (!international) {
    // O zero inicial é trunk nacional (GB/FR), nunca parte do formato
    // internacional — sem retirá-lo "07911…" virava "+07911…" no envio.
    digits = digits.replace(LEADING_ZEROS, "");
    const nationalLen = NATIONAL_NUMBER_LENGTHS[countryCode] ?? 15;
    if (digits.length <= nationalLen) {
      digits = `${COUNTRY_DIAL_CODES[countryCode] ?? COUNTRY_DIAL_CODES.PT}${digits}`;
    }
  }
  return digits;
}

/** Formato internacional como era calculado antes de os trunk zeros serem
 *  normalizados. Serve só para encontrar/migrar conversas e filas legadas. */
export function legacyInternationalPhoneDigits(
  phone: string,
  countryCode = "PT"
): string {
  const trimmed = phone.trim();
  let digits = trimmed.replace(/\D/g, "");
  const international = trimmed.startsWith("+") || digits.startsWith("00");
  if (digits.startsWith("00")) {
    digits = digits.slice(2);
  }
  if (!international) {
    const nationalLen = NATIONAL_NUMBER_LENGTHS[countryCode] ?? 15;
    if (digits.length <= nationalLen) {
      digits = `${COUNTRY_DIAL_CODES[countryCode] ?? COUNTRY_DIAL_CODES.PT}${digits}`;
    }
  }
  return digits;
}

/** Chave de conversa no formato legado, antes da normalização do trunk zero. */
export function legacyInboxConversationKey(
  channel: string,
  phone: string,
  countryCode = "PT"
): string {
  const legacy = legacyInternationalPhoneDigits(phone, countryCode);
  const current = internationalPhoneDigits(phone, countryCode);
  if (legacy !== current) {
    return `${channel}:${legacy}`;
  }
  // Um inbound internacional ("+4479…") não revela o trunk zero, mas a
  // conversa legada desse mesmo número foi gravada como "079…" antes da
  // normalização. Deriva-se essa chave a partir do formato canónico.
  const dialCode = COUNTRY_DIAL_CODES[countryCode] ?? COUNTRY_DIAL_CODES.PT;
  const nationalLen = NATIONAL_NUMBER_LENGTHS[countryCode] ?? 15;
  if (
    (countryCode === "FR" || countryCode === "GB") &&
    current.startsWith(dialCode)
  ) {
    const national = current.slice(dialCode.length);
    if (national.length === nationalLen) {
      return `${channel}:0${national}`;
    }
  }
  return `${channel}:${legacy}`;
}

/** Chave única de uma conversa inbound: canal + telefone internacional. */
export function inboxConversationKey(
  channel: string,
  phone: string,
  countryCode = "PT"
): string {
  // Canais entregam o remetente em formatos mistos ("912345678" local,
  // "351912…", "+351912…", "00351…", JID Evolution): formatos equivalentes
  // do mesmo número físico convergem na mesma conversa.
  return `${channel}:${internationalPhoneDigits(phone, countryCode)}`;
}
