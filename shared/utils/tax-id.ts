/** Validation/normalisation for Portuguese NIF and Spanish NIF/NIE/CIF. */

const SPANISH_NIF_LETTERS = "TRWAGMYFPDXBNJZSQVHLCKE";
const SPANISH_CIF_LETTERS = "JABCDEFGHI";
const PT_NIF_RE = /^\d{9}$/;
const ES_NIF_RE = /^(\d{8})([A-Z])$/;
const ES_NIE_RE = /^([XYZ])(\d{7})([A-Z])$/;
const ES_KLM_NIF_RE = /^([KLM])(\d{7})([A-Z])$/;
const ES_CIF_RE = /^([ABCDEFGHJNPQRSUVW])(\d{7})([0-9A-J])$/;

/** Uppercase alphanumeric form used for duplicate matching. */
export function normalizeTaxId(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[\s.\-/]/g, "");
}

export function isValidPortugueseNif(raw: string): boolean {
  const value = normalizeTaxId(raw);
  if (!PT_NIF_RE.test(value) || value.startsWith("0")) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < 8; i++) {
    sum += Number(value[i]) * (9 - i);
  }
  const remainder = sum % 11;
  const expected = remainder < 2 ? 0 : 11 - remainder;
  return Number(value[8]) === expected;
}

function isValidSpanishNif(value: string): boolean {
  const match = ES_NIF_RE.exec(value);
  if (!match) {
    return false;
  }
  return SPANISH_NIF_LETTERS[Number(match[1]) % 23] === match[2];
}

function isValidSpanishKlmNif(value: string): boolean {
  const match = ES_KLM_NIF_RE.exec(value);
  if (!match) {
    return false;
  }
  return SPANISH_NIF_LETTERS[Number(match[2]) % 23] === match[3];
}

function isValidSpanishNie(value: string): boolean {
  const match = ES_NIE_RE.exec(value);
  if (!match) {
    return false;
  }
  const prefix = { X: "0", Y: "1", Z: "2" }[match[1] as "X" | "Y" | "Z"];
  return SPANISH_NIF_LETTERS[Number(`${prefix}${match[2]}`) % 23] === match[3];
}

function isValidSpanishCif(value: string): boolean {
  const match = ES_CIF_RE.exec(value);
  if (!match) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < 7; i++) {
    const digit = Number(match[2][i]);
    if (i % 2 === 0) {
      const doubled = digit * 2;
      sum += Math.floor(doubled / 10) + (doubled % 10);
    } else {
      sum += digit;
    }
  }
  const control = (10 - (sum % 10)) % 10;
  if ("ABCDEFGHJUV".includes(match[1])) {
    return match[3] === String(control);
  }
  return match[3] === SPANISH_CIF_LETTERS[control];
}

export function isValidSpanishTaxId(raw: string): boolean {
  const value = normalizeTaxId(raw);
  return (
    isValidSpanishNif(value) ||
    isValidSpanishKlmNif(value) ||
    isValidSpanishNie(value) ||
    isValidSpanishCif(value)
  );
}

/**
 * Import files can mix Portuguese and Spanish customers. Validate by the
 * format they carry instead of assuming the shop's country blindly.
 */
export function isValidPortugueseOrSpanishTaxId(raw: string): boolean {
  return isValidPortugueseNif(raw) || isValidSpanishTaxId(raw);
}
