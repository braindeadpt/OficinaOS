import { createHash } from "node:crypto";
import type { PrismaClient } from "@generated/client";
import { canonicalize } from "@shared/intake-document.js";
import {
  buildLoanerAgreementDocument,
  type LoanerAgreementDocument,
  loanerAgreementMatches,
  loanerAgreementText,
} from "@shared/loaner-agreement-document.js";
import type { OrdersReportDTO } from "@shared/types/reports";
import QRCode from "qrcode";
import { resolveShopTimezone } from "../../shared/timezones";
import { resolveDocumentLocale } from "../lib/document-locale.js";
import { findShopSettingsUnique } from "../repositories/settings.repository.js";
import type { DbClient } from "../repositories/types.js";
import { deliveryDateFromTerminalTransitions } from "../utils/job-delivery-date.js";
import { addCalendarDays } from "../utils/time-range.js";
import {
  computeReceiptMoney,
  eurosToCents,
  sumEurosToCents,
} from "./balance.service.js";
import { bundledIntakeTermsText } from "./intake-terms.service.js";

/**
 * Tracking QR for receipts/labels. New codes omit `?phone4=` so a scanned
 * ticket alone cannot skip the last-4 proof on the public form. Legacy
 * tickets that already embed phone4 remain valid via the tracking page.
 */
export async function generateTrackingQr(
  jobCode: string,
  baseUrl: string,
  _phone4?: string
): Promise<Buffer | null> {
  if (!baseUrl) {
    return null;
  }
  return await QRCode.toBuffer(`${baseUrl}/tracking/${jobCode}`, {
    type: "png",
    width: 200,
  });
}

export function phone4Of(phone: string | null | undefined): string | undefined {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : undefined;
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// The signed ficha snapshot carries the exact clause text the customer saw.
// Signed jobs without a snapshot predate it — showing today's clauses next to
// that signature would claim they were agreed, so fall back to the fixed
// declaration. Unsigned jobs have no signature to misattribute; current shop
// clauses are informational there.
export function receiptTermsText(
  snapshot: unknown,
  shopTerms: string | null | undefined,
  fallback: string,
  hasSignature: boolean
): string {
  const fromSnapshot =
    snapshot && typeof snapshot === "object" && "termsText" in snapshot
      ? (snapshot as { termsText?: unknown }).termsText
      : null;
  if (typeof fromSnapshot === "string" && fromSnapshot.trim()) {
    return fromSnapshot;
  }
  if (hasSignature) {
    return fallback;
  }
  return shopTerms?.trim() || fallback;
}

function escMultiline(s: string): string {
  return esc(s).replace(/\r?\n/g, "<br>");
}

const NON_ASCII_SPACE = /[\u00a0\u202f]/g;

/** "34,90 €" — Intl currency formatting, always two decimals. */
export function fmtMoney(
  v: number | { toNumber: () => number },
  currency = "EUR",
  locale = "pt-PT"
): string {
  const n = typeof v === "number" ? v : v.toNumber();
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n);
}

/**
 * Plain-text variant for thermal printers: the cp850 code page has no "€"
 * and no non-breaking spaces, so the ISO code follows the number —
 * "34,90 EUR".
 */
export function fmtMoneyPlain(
  v: number | { toNumber: () => number },
  currency = "EUR",
  locale = "pt-PT"
): string {
  const n = typeof v === "number" ? v : v.toNumber();
  const amount = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
    .format(n)
    .replace(NON_ASCII_SPACE, " ");
  return `${amount} ${currency}`;
}

export const toNum = (
  v: number | { toNumber: () => number } | null | undefined
) => {
  if (v === null || v === undefined) {
    return 0;
  }
  return typeof v === "number" ? v : v.toNumber();
};

export interface ReceiptStrings {
  balanceDue: string;
  customer: string;
  dateLocale: string;
  device: string;
  items: string;
  job: string;
  label: string;
  legacySignedDoc: string;
  loaner: string;
  loanerYes: string;
  paid: string;
  paidDeposit: string;
  paymentMethods: Record<string, string>;
  phone: string;
  problem: string;
  qrUnavailable: string;
  qty: string;
  receipt: string;
  sale: string;
  scanQr: string;
  servedBy: string;
  signatureLabel: string;
  signedDoc: string;
  termsSigned: string;
  termsVersion: string;
  termsVersionUnknownDate: string;
  timeZone?: string;
  total: string;
  warranty: string;
  warrantyDays: string;
  warrantyUntil: string;
}

const RECEIPT_STRINGS: Record<string, ReceiptStrings> = {
  pt: {
    balanceDue: "Por pagar",
    customer: "Cliente",
    dateLocale: "pt-PT",
    device: "Equipamento",
    items: "Itens",
    job: "Reparação",
    label: "Etiqueta",
    loaner: "Equip. empréstimo",
    loanerYes: "Sim",
    paid: "Pago",
    paidDeposit: "Pago (sinal)",
    paymentMethods: {
      CARD: "Cartão",
      CASH: "Numerário",
      MB_WAY: "MB WAY",
      MULTIBANCO: "Multibanco",
      OTHER: "Outro",
      TRANSFER: "Transferência",
    },
    phone: "Telefone",
    problem: "Problema",
    qrUnavailable: "QR indisponível — configurar APP_URL",
    qty: "Qtd",
    receipt: "Recibo",
    sale: "Venda",
    scanQr: "Leia o código QR para acompanhar a sua reparação",
    servedBy: "Atendido por",
    signatureLabel: "Assinatura do cliente",
    legacySignedDoc: "Assinatura anterior a {date}",
    termsVersion: "termos v{version} de {date}",
    termsVersionUnknownDate:
      "data da versão desconhecida (texto anterior a 2026-11-26)",
    signedDoc: "Documento assinado",
    termsSigned:
      "Declaro que o equipamento descrito é meu e aceito os termos de reparação da loja.",
    total: "Total",
    warranty: "Garantia",
    warrantyDays: "{days} dias",
    warrantyUntil: "até {date}",
  },
  en: {
    balanceDue: "Balance due",
    customer: "Customer",
    dateLocale: "en-GB",
    device: "Device",
    items: "Items",
    job: "Job",
    label: "Label",
    loaner: "Loaner device",
    loanerYes: "Yes",
    paid: "Paid",
    paidDeposit: "Paid (deposit)",
    paymentMethods: {
      CARD: "Card",
      CASH: "Cash",
      MB_WAY: "MB WAY",
      MULTIBANCO: "Multibanco",
      OTHER: "Other",
      TRANSFER: "Transfer",
    },
    phone: "Phone",
    problem: "Problem",
    qrUnavailable: "QR unavailable — configure APP_URL",
    qty: "Qty",
    receipt: "Receipt",
    sale: "Sale",
    scanQr: "Scan QR to track your repair",
    servedBy: "Served by",
    signatureLabel: "Customer signature",
    legacySignedDoc: "Signature predating {date}",
    termsVersion: "terms v{version} dated {date}",
    termsVersionUnknownDate: "version date unknown (text predating 2026-11-26)",
    signedDoc: "Signed document",
    termsSigned:
      "I declare the described device is mine and accept the shop's repair terms.",
    total: "Total",
    warranty: "Warranty",
    warrantyDays: "{days} days",
    warrantyUntil: "until {date}",
  },
  fr: {
    balanceDue: "Reste à payer",
    customer: "Client",
    dateLocale: "fr-FR",
    device: "Appareil",
    items: "Articles",
    job: "Réparation",
    label: "Étiquette",
    loaner: "Appareil de prêt",
    loanerYes: "Oui",
    paid: "Payé",
    paidDeposit: "Payé (acompte)",
    paymentMethods: {
      CARD: "Carte",
      CASH: "Espèces",
      MB_WAY: "MB WAY",
      MULTIBANCO: "Multibanco",
      OTHER: "Autre",
      TRANSFER: "Virement",
    },
    phone: "Téléphone",
    problem: "Problème",
    qrUnavailable: "QR indisponible — configurer APP_URL",
    qty: "Qté",
    receipt: "Reçu",
    sale: "Vente",
    scanQr: "Scannez le QR pour suivre votre réparation",
    servedBy: "Servi par",
    signatureLabel: "Signature du client",
    legacySignedDoc: "Signature antérieure au {date}",
    termsVersion: "conditions v{version} du {date}",
    termsVersionUnknownDate:
      "date de version inconnue (texte antérieur au 2026-11-26)",
    signedDoc: "Document signé",
    termsSigned:
      "Je déclare que l'appareil décrit m'appartient et j'accepte les conditions de réparation.",
    total: "Total",
    warranty: "Garantie",
    warrantyDays: "{days} jours",
    warrantyUntil: "jusqu'au {date}",
  },
  es: {
    balanceDue: "Pendiente de pago",
    customer: "Cliente",
    dateLocale: "es-ES",
    device: "Dispositivo",
    items: "Artículos",
    job: "Reparación",
    label: "Etiqueta",
    loaner: "Dispositivo de préstamo",
    loanerYes: "Sí",
    paid: "Pagado",
    paidDeposit: "Pagado (anticipo)",
    paymentMethods: {
      CARD: "Tarjeta",
      CASH: "Efectivo",
      MB_WAY: "MB WAY",
      MULTIBANCO: "Multibanco",
      OTHER: "Otro",
      TRANSFER: "Transferencia",
    },
    phone: "Teléfono",
    problem: "Problema",
    qrUnavailable: "QR no disponible — configurar APP_URL",
    qty: "Cant.",
    receipt: "Recibo",
    sale: "Venta",
    scanQr: "Escanea el QR para seguir tu reparación",
    servedBy: "Atendido por",
    signatureLabel: "Firma del cliente",
    legacySignedDoc: "Firma anterior al {date}",
    termsVersion: "condiciones v{version} de {date}",
    termsVersionUnknownDate:
      "fecha de la versión desconocida (texto anterior al 2026-11-26)",
    signedDoc: "Documento firmado",
    termsSigned:
      "Declaro que el dispositivo descrito es mío y acepto las condiciones de reparación.",
    total: "Total",
    warranty: "Garantía",
    warrantyDays: "{days} días",
    warrantyUntil: "hasta el {date}",
  },
};

export function receiptStrings(
  locale?: string,
  timeZone?: string
): ReceiptStrings {
  // O fuso entra no objeto de strings porque já é ele que atravessa todas
  // as secções do documento — datas impressas saem sempre no fuso da loja,
  // nunca no do processo.
  return { ...(RECEIPT_STRINGS[locale ?? ""] ?? RECEIPT_STRINGS.pt), timeZone };
}

// ── Print preferences (ShopSettings) ────────────────────────────────────
type ReceiptPaper = "58mm" | "80mm" | "a4";
type LabelSize = "40x20" | "57x32" | "62x29";

interface PrintPrefs {
  highContrast: boolean;
  labelSize: LabelSize;
  paper: ReceiptPaper;
  showImei: boolean;
  showProblem: boolean;
  showQr: boolean;
  showSignature: boolean;
  showWarranty: boolean;
}

interface PrintSettingsRow {
  labelSize?: string | null;
  printerHighContrast?: boolean | null;
  receiptPaper?: string | null;
  receiptShowImei?: boolean | null;
  receiptShowProblem?: boolean | null;
  receiptShowQr?: boolean | null;
  receiptShowSignature?: boolean | null;
  receiptShowWarranty?: boolean | null;
}

function prefsFrom(settings: PrintSettingsRow | null | undefined): PrintPrefs {
  const paper = settings?.receiptPaper;
  const labelSize = settings?.labelSize;
  return {
    highContrast: settings?.printerHighContrast ?? false,
    labelSize:
      labelSize === "57x32" || labelSize === "62x29" ? labelSize : "40x20",
    paper: paper === "58mm" || paper === "a4" ? paper : "80mm",
    showImei: settings?.receiptShowImei ?? true,
    showProblem: settings?.receiptShowProblem ?? true,
    showQr: settings?.receiptShowQr ?? true,
    showSignature: settings?.receiptShowSignature ?? true,
    showWarranty: settings?.receiptShowWarranty ?? true,
  };
}

const THERMAL_PRESETS: Record<
  "58mm" | "80mm",
  { bodyWidth: string; page: string }
> = {
  "58mm": { bodyWidth: "200px", page: "58mm auto" },
  "80mm": { bodyWidth: "280px", page: "80mm auto" },
};

const LABEL_PRESETS: Record<
  LabelSize,
  { font: string; h: string; qr: string; sub: string; w: string }
> = {
  "40x20": { font: "7pt", h: "20mm", qr: "11mm", sub: "6pt", w: "40mm" },
  "57x32": { font: "8pt", h: "32mm", qr: "16mm", sub: "7pt", w: "57mm" },
  "62x29": { font: "8pt", h: "29mm", qr: "15mm", sub: "7pt", w: "62mm" },
};

const A4_CSS = `
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    font-family: "Segoe UI", -apple-system, "Helvetica Neue", Arial, sans-serif;
    color: #111; background: #fff;
    font-size: 11pt; line-height: 1.45;
    padding: 15mm;
  }
  .doc-head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #111; padding-bottom: 4mm; }
  .doc-head .shop h1 { margin: 0 0 1mm; font-size: 16pt; }
  .doc-head .shop p { margin: 0; font-size: 9pt; color: #444; }
  .doc-head .meta { text-align: right; font-size: 9pt; color: #444; }
  .doc-head .meta .doctype { font-size: 14pt; font-weight: 700; color: #111; letter-spacing: 0.05em; }
  .doc-head .meta .code { font-size: 11pt; font-weight: 700; color: #111; }
  .grid { display: flex; gap: 8mm; margin-top: 5mm; }
  .grid .col { flex: 1; }
  .lbl { font-size: 8pt; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: #666; margin-bottom: 1mm; }
  .problem { margin-top: 5mm; border: 1px solid #ddd; border-radius: 2mm; padding: 3mm; font-size: 10pt; }
  table.items { width: 100%; border-collapse: collapse; margin-top: 5mm; font-size: 10pt; }
  table.items th { text-align: left; border-bottom: 1px solid #111; padding: 1.5mm 2mm; font-size: 8pt; letter-spacing: 0.08em; text-transform: uppercase; color: #555; }
  table.items td { padding: 1.5mm 2mm; border-bottom: 1px solid #eee; }
  table.items td.num, table.items th.num { text-align: right; }
  .totals { margin-top: 4mm; margin-left: auto; width: 70mm; font-size: 10pt; }
  .totals table { width: 100%; border-collapse: collapse; }
  .totals td { padding: 1mm 0; }
  .totals td.num { text-align: right; }
  .totals tr.grand td { border-top: 2px solid #111; font-weight: 700; font-size: 12pt; padding-top: 2mm; }
  .totals tr.due td { color: #b00; font-weight: 700; }
  .warranty { margin-top: 5mm; font-size: 9pt; }
  .warranty table { width: 100%; border-collapse: collapse; }
  .warranty td { padding: 1mm 0; }
  .warranty td:last-child { text-align: right; color: #444; }
  .sign { margin-top: 8mm; display: flex; justify-content: space-between; align-items: flex-end; gap: 10mm; }
  .sign .terms { font-size: 8pt; color: #555; max-width: 90mm; }
  .sign .box { text-align: center; }
  .sign .box img { max-width: 60mm; max-height: 20mm; display: block; }
  .sign .line { border-top: 1px solid #111; width: 60mm; margin-top: 12mm; padding-top: 1mm; font-size: 8pt; color: #555; }
  .foot { margin-top: 8mm; border-top: 1px solid #ddd; padding-top: 3mm; display: flex; justify-content: space-between; align-items: flex-end; gap: 10mm; }
  .foot .txt { font-size: 8pt; color: #555; }
  .foot .qr img { width: 22mm; height: 22mm; display: block; }
  .foot .qr p { font-size: 7pt; color: #777; margin: 1mm 0 0; text-align: center; }
  @page { size: A4; margin: 0; }
  @media print { body { padding: 0; } }
  @media screen { body { max-width: 210mm; margin: 0 auto; box-shadow: 0 0 12px #ccc; } }
`;

function a4ShopHeader(
  settings: {
    address?: string | null;
    logoPath?: string | null;
    phone?: string | null;
    shopName?: string | null;
  } | null
): string {
  const shopName = esc(settings?.shopName || "OficinaOS");
  const logoImg = settings?.logoPath
    ? `<img src="${esc(settings.logoPath)}" alt="${shopName}" style="max-height:14mm;max-width:55mm;display:block;margin-bottom:1mm" />`
    : "";
  const addressLine = settings?.address
    ? `<p>${escMultiline(settings.address)}</p>`
    : "";
  const phoneLine = settings?.phone ? `<p>${esc(settings.phone)}</p>` : "";
  return `<div class="shop">${logoImg}<h1>${shopName}</h1>${addressLine}${phoneLine}</div>`;
}

function shopHeaderHtml(
  settings: {
    address?: string | null;
    logoPath?: string | null;
    phone?: string | null;
    shopName?: string | null;
  } | null
): string {
  const shopName = esc(settings?.shopName || "OficinaOS");
  const logoImg = settings?.logoPath
    ? `<div style="text-align:center"><img src="${esc(settings.logoPath)}" alt="${shopName}" style="max-height:14mm;max-width:60mm" /></div>`
    : "";
  const addressLine = settings?.address
    ? `<p>${escMultiline(settings.address)}</p>`
    : "";
  const phoneLine = settings?.phone ? `<p>${esc(settings.phone)}</p>` : "";
  return `${logoImg}<h1>${shopName}</h1>${addressLine}${phoneLine}`;
}

function warrantySectionHtml(
  repairs: Array<{
    repairName: string;
    repair?: { warrantyDays: number | null } | null;
  }>,
  deliveredAt: Date | null,
  defaultWarrantyDays: number,
  s: ReceiptStrings
): string {
  if (repairs.length === 0) {
    return "";
  }
  const rows = repairs
    .map((r) => {
      const days = r.repair?.warrantyDays ?? defaultWarrantyDays;
      const expiry = deliveredAt
        ? ` (${s.warrantyUntil.replace(
            "{date}",
            addCalendarDays(
              s.timeZone ?? "UTC",
              deliveredAt,
              days
            ).toLocaleDateString(s.dateLocale, { timeZone: s.timeZone })
          )})`
        : "";
      return `<tr><td>${esc(r.repairName)}</td><td style="text-align:right">${s.warrantyDays.replace("{days}", String(days))}${expiry}</td></tr>`;
    })
    .join("");
  return `<div class="sep"></div><p style="text-align:left"><strong>${s.warranty}:</strong></p><table>${rows}</table>`;
}

/**
 * Signature is already a data:image/... URL — the zod create schema enforces
 * the prefix, and we re-check here before embedding it verbatim.
 */
interface LoanerJob {
  hasLoanerDevice?: boolean | null;
  loanerNote?: string | null;
}

/** Thermal row for the loaned device — note, or a plain "yes". */
function loanerRowHtml(job: LoanerJob, s: ReceiptStrings): string {
  if (!job.hasLoanerDevice) {
    return "";
  }
  return `<tr><td>${s.loaner}</td><td style="text-align:right">${esc(job.loanerNote || s.loanerYes)}</td></tr>`;
}

/** A4 line for the loaned device. */
function loanerDivHtml(job: LoanerJob, s: ReceiptStrings): string {
  if (!job.hasLoanerDevice) {
    return "";
  }
  return `<div>${s.loaner}: ${esc(job.loanerNote || s.loanerYes)}</div>`;
}

/** "Signed document a1b2c3d4e5f6 · 03/11/2026 14:22" — the integrity seal. */

/**
 * Provenance suffix for the signature seal: the terms version and its date.
 * When the signed text is the bundled default clause the shop version is
 * meaningless (the shop never wrote that text — even after clearing custom
 * terms, which bumps the version), so nothing shows. Otherwise NULL updatedAt
 * means pre-migration custom text, disclosed as an unknown date.
 */
export async function termsProvenanceLine(
  job: {
    intakeTermsSnapshot?: unknown;
    intakeTermsUpdatedAt?: Date | null;
    intakeTermsVersion?: number | null;
  },
  s: ReceiptStrings
): Promise<string> {
  if (typeof job.intakeTermsVersion !== "number") {
    return "";
  }
  const snapshot = job.intakeTermsSnapshot as {
    locale?: string;
    termsText?: string;
  } | null;
  const bundled = await bundledIntakeTermsText(snapshot?.locale);
  if (snapshot?.termsText && snapshot.termsText === bundled) {
    return "";
  }
  const versionDate = job.intakeTermsUpdatedAt
    ? new Date(job.intakeTermsUpdatedAt).toLocaleDateString(s.dateLocale, {
        timeZone: s.timeZone,
      })
    : s.termsVersionUnknownDate;
  return ` · ${s.termsVersion.replace("{version}", String(job.intakeTermsVersion)).replace("{date}", versionDate)}`;
}

function signatureSealHtml(
  job: {
    intakeDocumentHash?: string | null;
    signedAt?: Date | null;
  },
  s: ReceiptStrings,
  hasSignature: boolean,
  provenance = ""
): string {
  if (!job.intakeDocumentHash) {
    if (!(hasSignature && job.signedAt)) {
      return "";
    }
    const legacy = s.legacySignedDoc.replace(
      "{date}",
      new Date(job.signedAt).toLocaleDateString(s.dateLocale, {
        timeZone: s.timeZone,
      })
    );
    return `<p style="text-align:left;font-size:9px;color:#777">${esc(legacy)}</p>`;
  }
  const when = job.signedAt
    ? ` · ${new Date(job.signedAt).toLocaleString(s.dateLocale, { timeZone: s.timeZone })}`
    : "";
  const seal = `${s.signedDoc} #${job.intakeDocumentHash.slice(0, 12)}${when}${provenance}`;
  return `<p style="text-align:left;font-size:9px;color:#777">${esc(seal)}</p>`;
}

function signatureSectionHtml(
  dataUrl: string | null | undefined,
  termsSigned: string,
  sealHtml = ""
): string {
  if (!dataUrl?.startsWith("data:image/")) {
    return "";
  }
  return `<p style="text-align:left;font-size:10px;color:#555">${esc(termsSigned)}</p><div style="text-align:center"><img src="${esc(dataUrl)}" style="max-width:200px;max-height:60px" alt="signature" /></div>${sealHtml}<div class="sep"></div>`;
}

export async function renderReceiptHtml(
  prisma: DbClient,
  job: {
    id: string;
    jobCode: string;
    imei?: string | null;
    customer: { name: string; phone: string };
    device: { brand: { name: string }; model: string };
    reportedProblem: string;
    estimatedCost: number | { toNumber: () => number } | null;
    depositAmount?: number | { toNumber: () => number } | null;
    invoiceDiscountCents?: number | null;
    hasLoanerDevice?: boolean | null;
    loanerNote?: string | null;
    intakeSignatureDataUrl?: string | null;
    intakeTermsSnapshot?: unknown;
    intakeDocumentHash?: string | null;
    intakeTermsUpdatedAt?: Date | null;
    intakeTermsVersion?: number | null;
    signedAt?: Date | null;
    createdAt: Date;
    creditNotes?: Array<{ creditTotalCents: number; status: string }>;
    payments?: Array<{
      amount: number | { toNumber: () => number };
      method: string;
    }>;
    partsUsed: Array<{
      partName: string;
      quantity: number;
      totalCost: number | { toNumber: () => number };
    }>;
    repairs: Array<{
      repairName: string;
      price: number | { toNumber: () => number };
      repair?: { warrantyDays: number | null } | null;
    }>;
  },
  baseUrl: string,
  options?: { hideCosts?: boolean; locale?: string }
): Promise<string> {
  const [settings, terminalTransitions] = await Promise.all([
    findShopSettingsUnique(prisma),
    prisma.auditLog.findMany({
      where: {
        action: "STATUS_CHANGED",
        jobId: job.id,
        toValue: { in: ["DELIVERED", "RETURNED", "CANCELLED"] },
      },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true, metadata: true, toValue: true },
    }),
  ]);
  const currency = settings?.currency ?? "EUR";
  const locale = resolveDocumentLocale(options?.locale, settings?.countryCode);
  const s = receiptStrings(locale, resolveShopTimezone(settings));
  const qrBuf = await generateTrackingQr(
    job.jobCode,
    settings?.trackingBaseUrl || baseUrl,
    phone4Of(job.customer.phone)
  );
  const date = new Date(job.createdAt).toLocaleDateString(s.dateLocale, {
    timeZone: s.timeZone,
  });
  const hideCosts = options?.hideCosts ?? false;
  const prefs = prefsFrom(settings);

  const partsUsed = job.partsUsed ?? [];
  const repairs = job.repairs ?? [];
  const payments = job.payments ?? [];

  const money = computeReceiptMoney({
    creditNotes: job.creditNotes,
    depositCents: eurosToCents(
      job.depositAmount ? toNum(job.depositAmount) : 0
    ),
    estimatedCostCents: eurosToCents(toNum(job.estimatedCost)),
    invoiceDiscountCents: job.invoiceDiscountCents,
    partsTotalCents: sumEurosToCents(partsUsed.map((p) => toNum(p.totalCost))),
    paymentsTotalCents: sumEurosToCents(payments.map((p) => toNum(p.amount))),
    repairsTotalCents: sumEurosToCents(repairs.map((r) => toNum(r.price))),
  });
  const displayCost = money.displayCost;
  const deposit = money.deposit;
  const paidTotal = money.paidWithDeposit;
  const balanceDue = money.balanceDue;
  const hasPayments = paidTotal > 0;

  const methodLabel = (m: string) => esc(s.paymentMethods[m] ?? m);

  const ctx: ReceiptRenderContext = {
    balanceDue,
    currency,
    date,
    deliveredAt: deliveryDateFromTerminalTransitions(terminalTransitions),
    deposit,
    displayCost,
    hasPayments,
    hideCosts,
    job,
    locale,
    methodLabel,
    partsUsed,
    payments,
    prefs,
    qrBuf,
    repairs,
    s,
    settings,
    termsProvenance: await termsProvenanceLine(job, s),
  };
  return prefs.paper === "a4"
    ? renderA4ReceiptDocument(ctx)
    : renderThermalReceiptDocument(ctx);
}

function costsSectionHtml(args: {
  balanceDue: number;
  currency: string;
  deposit: number;
  displayCost: number;
  hasPayments: boolean;
  hideCosts: boolean;
  methodLabel: (m: string) => string;
  payments: ReceiptRenderContext["payments"];
  s: ReceiptStrings;
}): string {
  if (args.hideCosts) {
    return "";
  }
  const { balanceDue, currency, deposit, displayCost, s } = args;
  let paymentsTable = "";
  if (args.hasPayments) {
    const depositRow =
      deposit > 0
        ? `<tr><td>${s.paidDeposit}</td><td style="text-align:right">${fmtMoney(deposit, currency, s.dateLocale)}</td></tr>`
        : "";
    const rows = args.payments
      .map(
        (p) =>
          `<tr><td>${s.paid} (${args.methodLabel(p.method)})</td><td style="text-align:right">${fmtMoney(p.amount, currency, s.dateLocale)}</td></tr>`
      )
      .join("");
    paymentsTable = `<table>${depositRow}${rows}<tr><td><strong>${s.balanceDue}</strong></td><td style="text-align:right"><strong>${fmtMoney(balanceDue, currency, s.dateLocale)}</strong></td></tr></table>`;
  }
  return `<table><tr><td><strong>${s.total}</strong></td><td style="text-align:right">${fmtMoney(displayCost, currency, s.dateLocale)}</td></tr></table>${paymentsTable}<div class="sep"></div>`;
}

interface ReceiptRenderContext {
  balanceDue: number;
  currency: string;
  date: string;
  deliveredAt: Date | null;
  deposit: number;
  displayCost: number;
  hasPayments: boolean;
  hideCosts: boolean;
  job: Parameters<typeof renderReceiptHtml>[1];
  locale: string;
  methodLabel: (m: string) => string;
  partsUsed: NonNullable<Parameters<typeof renderReceiptHtml>[1]["partsUsed"]>;
  payments: NonNullable<Parameters<typeof renderReceiptHtml>[1]["payments"]>;
  prefs: PrintPrefs;
  qrBuf: Buffer | null;
  repairs: Parameters<typeof renderReceiptHtml>[1]["repairs"];
  s: ReceiptStrings;
  settings: Awaited<ReturnType<typeof findShopSettingsUnique>>;
  termsProvenance: string;
}

/**
 * Full-page A4 document — same data as the thermal receipt, laid out as a
 * printable shop document (letterhead, itemised table, signature box).
 */
function renderThermalReceiptDocument(ctx: ReceiptRenderContext): string {
  const { job, prefs, s, settings } = ctx;
  const shopHeader = shopHeaderHtml(settings);
  const warrantyHtml = prefs.showWarranty
    ? warrantySectionHtml(
        ctx.repairs,
        ctx.deliveredAt,
        settings?.defaultWarrantyDays ?? 30,
        s
      )
    : "";
  const hasSignature = Boolean(
    job.intakeSignatureDataUrl?.startsWith("data:image/")
  );
  const termsText = receiptTermsText(
    job.intakeTermsSnapshot,
    settings?.intakeTerms,
    s.termsSigned,
    hasSignature
  );
  const signatureHtml = prefs.showSignature
    ? signatureSectionHtml(
        job.intakeSignatureDataUrl,
        termsText,
        signatureSealHtml(job, s, hasSignature, ctx.termsProvenance)
      )
    : "";
  const qrImg = ctx.qrBuf
    ? `<div class="qr"><img src="data:image/png;base64,${ctx.qrBuf.toString("base64")}" alt="QR Code" /></div>`
    : `<div class="qr" style="color:#999;font-size:10px">${s.qrUnavailable}</div>`;
  const footerHtml = settings?.receiptFooter
    ? `<div class="sep"></div><p style="text-align:left">${escMultiline(settings.receiptFooter)}</p>`
    : "";
  const thermal = THERMAL_PRESETS[prefs.paper === "58mm" ? "58mm" : "80mm"];

  return `<!doctype html>
<html lang="${ctx.locale}">
<head>
<meta charset="utf-8">
<title>${s.receipt} ${esc(job.jobCode)}</title>
<style>
  @page{size:${thermal.page};margin:0}
  body{font-family:monospace;margin:0 auto;max-width:${thermal.bodyWidth};padding:8px;font-size:12px}
  h1{text-align:center;font-size:16px;margin:0 0 4px}
  p{text-align:center;margin:0 0 8px;color:#555}
  table{width:100%;border-collapse:collapse;margin:4px 0}
  .sep{border-top:1px dashed #000;margin:8px 0}
  .total td{font-weight:bold;border-top:1px solid #000}
  .qr{text-align:center;margin:8px 0}
  .qr img{width:120px}
  ${prefs.highContrast ? "body *{color:#000 !important;font-weight:700 !important}" : ""}
  @media print{body{margin:0}}
</style>
</head>
<body>
${shopHeader}
<p>${ctx.date}</p>
<div class="sep"></div>
<table><tr><td>${s.job}</td><td style="text-align:right">${esc(job.jobCode)}</td></tr>
<tr><td>${s.customer}</td><td style="text-align:right">${esc(job.customer.name)}</td></tr>
<tr><td>${s.phone}</td><td style="text-align:right">${esc(job.customer.phone)}</td></tr>
<tr><td>${s.device}</td><td style="text-align:right">${esc(job.device.brand.name)} ${esc(job.device.model)}</td></tr>${prefs.showImei && job.imei ? `<tr><td>IMEI/SN</td><td style="text-align:right">${esc(job.imei)}</td></tr>` : ""}${loanerRowHtml(job, s)}</table>
<div class="sep"></div>
${prefs.showProblem ? `<p style="text-align:left"><strong>${s.problem}:</strong> ${esc(job.reportedProblem)}</p><div class="sep"></div>` : ""}
${costsSectionHtml(ctx)}
${warrantyHtml}
${signatureHtml}
${prefs.showQr ? `${qrImg}<p style="text-align:center;font-size:10px;color:#555">${s.scanQr}</p>` : ""}
${footerHtml}
</body></html>`;
}

function renderA4ReceiptDocument(ctx: ReceiptRenderContext): string {
  const { job, prefs, s, settings } = ctx;

  const itemRows = ctx.hideCosts
    ? ""
    : `<table class="items">
<thead><tr><th>${s.items}</th><th class="num">${s.qty}</th><th class="num">${s.total}</th></tr></thead>
<tbody>
${ctx.repairs
  .map(
    (r) =>
      `<tr><td>${esc(r.repairName)}</td><td class="num">1</td><td class="num">${fmtMoney(r.price, ctx.currency, s.dateLocale)}</td></tr>`
  )
  .join("")}
${ctx.partsUsed
  .map(
    (p) =>
      `<tr><td>${esc(p.partName)}</td><td class="num">${p.quantity}</td><td class="num">${fmtMoney(p.totalCost, ctx.currency, s.dateLocale)}</td></tr>`
  )
  .join("")}
</tbody></table>`;

  const totalsRows = ctx.hideCosts
    ? ""
    : `<div class="totals"><table>
<tr class="grand"><td>${s.total}</td><td class="num">${fmtMoney(ctx.displayCost, ctx.currency, s.dateLocale)}</td></tr>
${
  ctx.hasPayments
    ? `${
        ctx.deposit > 0
          ? `<tr><td>${s.paidDeposit}</td><td class="num">${fmtMoney(ctx.deposit, ctx.currency, s.dateLocale)}</td></tr>`
          : ""
      }${ctx.payments
        .map(
          (p) =>
            `<tr><td>${s.paid} (${ctx.methodLabel(p.method)})</td><td class="num">${fmtMoney(p.amount, ctx.currency, s.dateLocale)}</td></tr>`
        )
        .join(
          ""
        )}<tr class="due"><td>${s.balanceDue}</td><td class="num">${fmtMoney(ctx.balanceDue, ctx.currency, s.dateLocale)}</td></tr>`
    : ""
}
</table></div>`;

  const warrantyHtml =
    prefs.showWarranty && ctx.repairs.length > 0
      ? `<div class="warranty"><div class="lbl">${s.warranty}</div><table>${ctx.repairs
          .map((r) => {
            const days =
              r.repair?.warrantyDays ?? settings?.defaultWarrantyDays ?? 30;
            const expiry = ctx.deliveredAt
              ? ` · ${s.warrantyUntil.replace(
                  "{date}",
                  addCalendarDays(
                    s.timeZone ?? "UTC",
                    ctx.deliveredAt,
                    days
                  ).toLocaleDateString(s.dateLocale, { timeZone: s.timeZone })
                )}`
              : "";
            return `<tr><td>${esc(r.repairName)}</td><td>${s.warrantyDays.replace("{days}", String(days))}${expiry}</td></tr>`;
          })
          .join("")}</table></div>`
      : "";

  const hasSignature =
    job.intakeSignatureDataUrl?.startsWith("data:image/") ?? false;
  const signatureBox = hasSignature
    ? `<img src="${esc(job.intakeSignatureDataUrl as string)}" alt="signature" />`
    : `<div class="line">${s.signatureLabel}</div>`;
  const termsText = receiptTermsText(
    job.intakeTermsSnapshot,
    settings?.intakeTerms,
    s.termsSigned,
    hasSignature
  );
  const signatureHtml = prefs.showSignature
    ? `<div class="sign"><p class="terms">${escMultiline(termsText)}</p><div class="box">${signatureBox}</div>${signatureSealHtml(
        job,
        s,
        hasSignature,
        ctx.termsProvenance
      )}</div>`
    : "";

  const qrHtml =
    prefs.showQr && ctx.qrBuf
      ? `<div class="qr"><img src="data:image/png;base64,${ctx.qrBuf.toString("base64")}" alt="QR" /><p>${s.scanQr}</p></div>`
      : "";

  const footerHtml = settings?.receiptFooter
    ? `<p>${escMultiline(settings.receiptFooter)}</p>`
    : "";
  const footHtml =
    footerHtml || qrHtml
      ? `<div class="foot"><div class="txt">${footerHtml}</div>${qrHtml}</div>`
      : "";

  return `<!doctype html>
<html lang="${ctx.locale}">
<head>
<meta charset="utf-8">
<title>${s.receipt} ${esc(job.jobCode)}</title>
<style>${A4_CSS}</style>
</head>
<body>
<div class="doc-head">
  ${a4ShopHeader(settings)}
  <div class="meta"><div class="doctype">${s.receipt}</div><div class="code">${esc(job.jobCode)}</div><div>${ctx.date}</div></div>
</div>
<div class="grid">
  <div class="col">
    <div class="lbl">${s.customer}</div>
    <div><strong>${esc(job.customer.name)}</strong></div>
    <div>${s.phone}: ${esc(job.customer.phone)}</div>
  </div>
  <div class="col">
    <div class="lbl">${s.device}</div>
    <div><strong>${esc(job.device.brand.name)} ${esc(job.device.model)}</strong></div>
    ${prefs.showImei && job.imei ? `<div>IMEI/SN: ${esc(job.imei)}</div>` : ""}
    ${loanerDivHtml(job, s)}
  </div>
</div>
${prefs.showProblem ? `<div class="problem"><strong>${s.problem}:</strong> ${esc(job.reportedProblem)}</div>` : ""}
${itemRows}
${totalsRows}
${warrantyHtml}
${signatureHtml}
${footHtml}
</body></html>`;
}

interface LoanerAgreementStrings {
  customer: string;
  dateLocale: string;
  deviceInRepair: string;
  docRef: string;
  email: string;
  expectedReturn: string;
  idDoc: string;
  jobRef: string;
  lentOn: string;
  loanedDevice: string;
  phone: string;
  returnedOn: string;
  signatureLabel: string;
  signedDoc: string;
  timeZone?: string;
}

const LOANER_AGREEMENT_STRINGS: Record<string, LoanerAgreementStrings> = {
  pt: {
    customer: "Cliente",
    dateLocale: "pt-PT",
    deviceInRepair: "Equipamento em reparação",
    email: "Email",
    expectedReturn: "Devolução prevista",
    idDoc: "NIF",
    jobRef: "Ficha",
    lentOn: "Data do empréstimo",
    loanedDevice: "Equipamento emprestado",
    phone: "Telefone",
    returnedOn: "Devolvido em",
    signatureLabel: "Assinatura do cliente",
    docRef: "Documento",
    signedDoc: "Documento assinado",
  },
  en: {
    customer: "Customer",
    dateLocale: "en-GB",
    deviceInRepair: "Device in repair",
    email: "Email",
    expectedReturn: "Expected return",
    idDoc: "Tax ID",
    jobRef: "Job",
    lentOn: "Loaned on",
    loanedDevice: "Loaned device",
    phone: "Phone",
    returnedOn: "Returned on",
    signatureLabel: "Customer signature",
    docRef: "Document",
    signedDoc: "Signed document",
  },
  fr: {
    customer: "Client",
    dateLocale: "fr-FR",
    deviceInRepair: "Appareil en réparation",
    email: "E-mail",
    expectedReturn: "Retour prévu",
    idDoc: "Identifiant fiscal",
    jobRef: "Dossier",
    lentOn: "Date du prêt",
    loanedDevice: "Appareil prêté",
    phone: "Téléphone",
    returnedOn: "Restitué le",
    signatureLabel: "Signature du client",
    docRef: "Document",
    signedDoc: "Document signé",
  },
  es: {
    customer: "Cliente",
    dateLocale: "es-ES",
    deviceInRepair: "Dispositivo en reparación",
    email: "Correo",
    expectedReturn: "Devolución prevista",
    idDoc: "NIF",
    jobRef: "Ficha",
    lentOn: "Fecha del préstamo",
    loanedDevice: "Dispositivo prestado",
    phone: "Teléfono",
    returnedOn: "Devuelto el",
    signatureLabel: "Firma del cliente",
    docRef: "Documento",
    signedDoc: "Documento firmado",
  },
};

/**
 * Standalone A4 "termo de responsabilidade" for the loaned device. When the
 * agreement was signed digitally it renders the signature plus the
 * "Documento assinado" seal — but only while the job's current data still
 * rebuilds the exact canonical document that was signed; a unit swap, note
 * edit or customer change falls back to the paper signature line instead of
 * showing a signature that no longer covers the content.
 *
 * The intake signature/seal is NOT reused here: it authenticates the ficha,
 * a different document that never contained these liability clauses.
 * Unsigned prints carry the docRef integrity seal — a sha256 over exactly
 * what is printed — so a reprint after a fleet edit produces a visibly
 * different reference.
 */
/**
 * Locale of the stored signature's frozen document, when present — the
 * signed agreement is reprinted in the language the customer saw, never
 * the browser's Accept-Language.
 */
function signedAgreementLocale(job: {
  loanerAgreementSignatureDataUrl?: string | null;
  loanerAgreementSnapshot?: unknown;
}): string | null {
  if (
    !(
      typeof job.loanerAgreementSignatureDataUrl === "string" &&
      job.loanerAgreementSignatureDataUrl.startsWith("data:image/")
    )
  ) {
    return null;
  }
  const locale = (job.loanerAgreementSnapshot as LoanerAgreementDocument | null)
    ?.locale;
  return locale && LOANER_AGREEMENT_STRINGS[locale] ? locale : null;
}

/** A assinatura digital só se apresenta quando o conteúdo impresso é
 * exatamente o que o cliente assinou — mesma língua congelada e snapshot
 * equivalente; caso contrário cai para a linha de assinatura em papel. */
function agreementSignatureApplies(
  job: Parameters<typeof renderLoanerAgreementHtml>[1],
  signedLocale: string | null,
  locale: string
): boolean {
  return (
    typeof job.loanerAgreementSignatureDataUrl === "string" &&
    job.loanerAgreementSignatureDataUrl.startsWith("data:image/") &&
    signedLocale === locale &&
    loanerAgreementMatches(job.loanerAgreementSnapshot, job)
  );
}

/** Fuso congelado no snapshot assinado — a reimpressão mostra sempre a data
 * que o cliente viu ao assinar, mesmo que a loja mude de fuso entretanto.
 * Snapshots antigos sem fuso (ou sem assinatura aplicável) caem no fuso
 * atual, como sempre. */
function frozenAgreementTz(snapshot: unknown): string | null {
  return (snapshot as { timeZone?: string } | null)?.timeZone ?? null;
}

export async function renderLoanerAgreementHtml(
  prisma: DbClient,
  job: {
    createdAt: Date;
    customer: {
      email?: string | null;
      name: string;
      phone: string;
      taxId?: string | null;
    };
    device: { brand: { name: string }; model: string };
    estimatedDate?: Date | null;
    imei?: string | null;
    jobCode: string;
    loanerDevice?: {
      brand?: string | null;
      imei?: string | null;
      label: string;
      model?: string | null;
    } | null;
    loanerNote?: string | null;
    loanerReturnedAt?: Date | null;
    loanerAgreementSignatureDataUrl?: string | null;
    loanerAgreementSnapshot?: unknown;
    loanerAgreementDocumentHash?: string | null;
    loanerAgreementSignedAt?: Date | null;
  },
  options?: { locale?: string }
): Promise<string> {
  const settings = await findShopSettingsUnique(prisma);
  // A signed document is frozen in the language the customer saw — it is
  // reprinted in that language, never the browser's Accept-Language.
  const signedLocale = signedAgreementLocale(job);
  const locale =
    signedLocale ??
    resolveDocumentLocale(options?.locale, settings?.countryCode);
  const baseStrings =
    LOANER_AGREEMENT_STRINGS[locale] ?? LOANER_AGREEMENT_STRINGS.pt;
  let s = { ...baseStrings, timeZone: resolveShopTimezone(settings) };
  const text = loanerAgreementText(locale);
  const signatureApplies = agreementSignatureApplies(job, signedLocale, locale);
  s = {
    ...s,
    timeZone:
      frozenAgreementTz(
        signatureApplies ? job.loanerAgreementSnapshot : null
      ) ?? s.timeZone,
  };

  const date = new Date(job.createdAt).toLocaleString(s.dateLocale, {
    timeZone: s.timeZone,
  });

  // Fleet unit rows when linked; otherwise the free-text note is the only
  // identification the document can show.
  const ld = job.loanerDevice;
  const loanerRows = ld
    ? `<tr><td>${esc(ld.label)}</td><td style="text-align:right">${esc([ld.brand, ld.model].filter(Boolean).join(" "))}</td></tr>${
        ld.imei
          ? `<tr><td>IMEI/SN</td><td style="text-align:right">${esc(ld.imei)}</td></tr>`
          : ""
      }`
    : "";
  const loanerNoteRow = job.loanerNote?.trim()
    ? `<tr><td colspan="2" style="padding-top:1mm;color:#444">${esc(job.loanerNote)}</td></tr>`
    : "";

  const expectedReturn = job.estimatedDate
    ? `<tr><td>${s.expectedReturn}</td><td style="text-align:right">${new Date(job.estimatedDate).toLocaleDateString(s.dateLocale, { timeZone: s.timeZone })}</td></tr>`
    : "";
  const returnedRow = job.loanerReturnedAt
    ? `<tr><td>${s.returnedOn}</td><td style="text-align:right">${new Date(job.loanerReturnedAt).toLocaleString(s.dateLocale, { timeZone: s.timeZone })}</td></tr>`
    : "";

  // The stored signature only applies while the job still produces the
  // exact document the customer signed — same rule as attach-time, so a
  // reprint after a unit swap falls back to the paper line rather than
  // showing a signature under different content. The language must match
  // too: the match rebuilds in the frozen locale, so printing in another
  // language would otherwise show a signature under clauses the customer
  // never saw.
  const signatureBox = signatureApplies
    ? `<img src="${esc(job.loanerAgreementSignatureDataUrl as string)}" alt="signature" />`
    : `<div class="line">${s.signatureLabel}</div>`;
  // docRef covers the canonical printed content plus the physical return
  // stamp (post-signing state that never belongs inside the signed doc).
  const docRef = createHash("sha256")
    .update(
      canonicalize({
        document: buildLoanerAgreementDocument(job, locale, s.timeZone),
        returnedOn: job.loanerReturnedAt
          ? new Date(job.loanerReturnedAt).toISOString()
          : null,
      })
    )
    .digest("hex")
    .slice(0, 12);
  const seal =
    signatureApplies && job.loanerAgreementDocumentHash
      ? `<p style="font-size:8pt;color:#777">${esc(s.signedDoc)} #${esc(job.loanerAgreementDocumentHash.slice(0, 12))}${
          job.loanerAgreementSignedAt
            ? ` · ${new Date(job.loanerAgreementSignedAt).toLocaleString(s.dateLocale, { timeZone: s.timeZone })}`
            : ""
        }</p>`
      : `<p style="font-size:8pt;color:#777">${esc(s.docRef)} #${docRef}</p>`;

  const clauseItems = text.clauses
    .map((c, i) => `<li style="margin-bottom:2mm">${i + 1}. ${esc(c)}</li>`)
    .join("");

  const footerHtml = settings?.receiptFooter
    ? `<div class="foot"><div class="txt">${escMultiline(settings.receiptFooter)}</div></div>`
    : "";

  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<title>${text.title} ${esc(job.jobCode)}</title>
<style>${A4_CSS}
  .clauses { margin-top: 5mm; font-size: 10pt; }
  .clauses ol { margin: 0; padding-left: 0; list-style: none; }
</style>
</head>
<body>
<div class="doc-head">
  ${a4ShopHeader(settings)}
  <div class="meta"><div class="doctype">${text.title}</div><div class="code">${esc(job.jobCode)}</div><div>${date}</div></div>
</div>
<div class="grid">
  <div class="col">
    <div class="lbl">${s.customer}</div>
    <div><strong>${esc(job.customer.name)}</strong></div>
    <div>${s.phone}: ${esc(job.customer.phone)}</div>
    ${job.customer.email ? `<div>${s.email}: ${esc(job.customer.email)}</div>` : ""}
    ${job.customer.taxId ? `<div>${s.idDoc}: ${esc(job.customer.taxId)}</div>` : ""}
  </div>
  <div class="col">
    <div class="lbl">${s.deviceInRepair}</div>
    <div><strong>${esc(job.device.brand.name)} ${esc(job.device.model)}</strong></div>
    ${job.imei ? `<div>IMEI/SN: ${esc(job.imei)}</div>` : ""}
    <div>${s.jobRef}: ${esc(job.jobCode)}</div>
  </div>
</div>
<div class="problem">
  <div class="lbl">${s.loanedDevice}</div>
  <table style="width:100%;border-collapse:collapse;font-size:10pt">
    ${loanerRows}${loanerNoteRow}
    <tr><td>${s.lentOn}</td><td style="text-align:right">${date}</td></tr>
    ${expectedReturn}${returnedRow}
  </table>
</div>
<div class="clauses"><ol>${clauseItems}</ol></div>
<div class="sign">
  <p class="terms">${esc(text.acceptance)}</p>
  <div class="box">${signatureBox}</div>
</div>
${seal}
${footerHtml}
</body></html>`;
}

interface SaleReceiptItem {
  lineTotal: number | { toNumber: () => number };
  name: string;
  quantity: number;
}

interface SaleReceiptPayment {
  amount: number | { toNumber: () => number };
  method: string;
  reference?: string | null;
}

/**
 * Thermal-printer friendly POS receipt for counter sales (no repair job).
 */
export async function renderSaleReceiptHtml(
  prisma: DbClient,
  sale: {
    saleCode: string;
    createdAt: Date;
    customer?: { name: string; phone: string } | null;
    createdBy: { name: string };
    items: SaleReceiptItem[];
    payments: SaleReceiptPayment[];
    total: number | { toNumber: () => number };
  },
  _baseUrl: string,
  options?: { locale?: string }
): Promise<string> {
  const settings = await findShopSettingsUnique(prisma);
  const currency = settings?.currency ?? "EUR";
  const locale = resolveDocumentLocale(options?.locale, settings?.countryCode);
  const s = receiptStrings(locale, resolveShopTimezone(settings));
  const prefs = prefsFrom(settings);

  const date = new Date(sale.createdAt).toLocaleString(s.dateLocale, {
    timeZone: s.timeZone,
  });
  const footerHtml = settings?.receiptFooter
    ? `<div class="sep"></div><p style="text-align:left">${escMultiline(settings.receiptFooter)}</p>`
    : "";

  if (prefs.paper === "a4") {
    const itemRows = sale.items
      .map(
        (i) =>
          `<tr><td>${esc(i.name)}</td><td class="num">${i.quantity}</td><td class="num">${fmtMoney(i.lineTotal, currency, s.dateLocale)}</td></tr>`
      )
      .join("");
    const payRows = sale.payments
      .map(
        (p) =>
          `<tr><td>${s.paid} (${esc(s.paymentMethods[p.method] ?? p.method)}${p.reference ? ` · ${esc(p.reference)}` : ""})</td><td class="num">${fmtMoney(p.amount, currency, s.dateLocale)}</td></tr>`
      )
      .join("");
    return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<title>${s.sale} ${esc(sale.saleCode)}</title>
<style>${A4_CSS}</style>
</head>
<body>
<div class="doc-head">
  ${a4ShopHeader(settings)}
  <div class="meta"><div class="doctype">${s.sale}</div><div class="code">${esc(sale.saleCode)}</div><div>${date}</div></div>
</div>
<div class="grid">
  <div class="col">
    <div class="lbl">${s.customer}</div>
    <div><strong>${esc(sale.customer?.name ?? "—")}</strong></div>
  </div>
  <div class="col">
    <div class="lbl">${s.servedBy}</div>
    <div><strong>${esc(sale.createdBy.name)}</strong></div>
  </div>
</div>
<table class="items">
<thead><tr><th>${s.items}</th><th class="num">${s.qty}</th><th class="num">${s.total}</th></tr></thead>
<tbody>${itemRows}</tbody></table>
<div class="totals"><table>
<tr class="grand"><td>${s.total}</td><td class="num">${fmtMoney(sale.total, currency, s.dateLocale)}</td></tr>
${payRows}
</table></div>
${settings?.receiptFooter ? `<div class="foot"><div class="txt"><p>${escMultiline(settings.receiptFooter)}</p></div></div>` : ""}
</body></html>`;
  }

  const shopHeader = shopHeaderHtml(settings);
  const thermal = THERMAL_PRESETS[prefs.paper];
  const rows = sale.items
    .map(
      (i) =>
        `<tr><td>${esc(i.name)} ×${i.quantity}</td><td style="text-align:right">${fmtMoney(i.lineTotal, currency, s.dateLocale)}</td></tr>`
    )
    .join("");
  const payRows = sale.payments
    .map(
      (p) =>
        `<tr><td>${s.paid} (${esc(s.paymentMethods[p.method] ?? p.method)}${p.reference ? ` · ${esc(p.reference)}` : ""})</td><td style="text-align:right">${fmtMoney(p.amount, currency, s.dateLocale)}</td></tr>`
    )
    .join("");

  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<title>${s.sale} ${esc(sale.saleCode)}</title>
<style>
  @page{size:${thermal.page};margin:0}
  body{font-family:monospace;margin:0 auto;max-width:${thermal.bodyWidth};padding:8px;font-size:12px}
  h1{text-align:center;font-size:16px;margin:0 0 4px}
  p{text-align:center;margin:0 0 8px;color:#555}
  table{width:100%;border-collapse:collapse;margin:4px 0}
  .sep{border-top:1px dashed #000;margin:8px 0}
  .total td{font-weight:bold;border-top:1px solid #000}
  .qr{text-align:center;margin:8px 0}
  .qr img{width:120px}
  ${prefs.highContrast ? "body *{color:#000 !important;font-weight:700 !important}" : ""}
  @media print{body{margin:0}}
</style>
</head>
<body>
${shopHeader}
<p>${date}</p>
<div class="sep"></div>
<table><tr><td>${s.sale}</td><td style="text-align:right">${esc(sale.saleCode)}</td></tr>
${sale.customer ? `<tr><td>${s.customer}</td><td style="text-align:right">${esc(sale.customer.name)}</td></tr>` : ""}
<tr><td>${s.servedBy}</td><td style="text-align:right">${esc(sale.createdBy.name)}</td></tr></table>
<div class="sep"></div>
<table>${rows}</table>
<div class="sep"></div>
<table><tr class="total"><td>${s.total}</td><td style="text-align:right">${fmtMoney(sale.total, currency, s.dateLocale)}</td></tr>${payRows}</table>
${footerHtml}
</body></html>`;
}

interface TradeInReceiptStrings {
  condition: string;
  dateLocale: string;
  declaration: string;
  device: string;
  idDoc: string;
  paidWith: string;
  paymentMethods: Record<string, string>;
  purchasePrice: string;
  seller: string;
  servedBy: string;
  signatureLabel: string;
  timeZone?: string;
  title: string;
}

const TRADE_IN_STRINGS: Record<string, TradeInReceiptStrings> = {
  pt: {
    condition: "Estado",
    dateLocale: "pt-PT",
    declaration:
      "Declaro ser o legítimo proprietário do equipamento descrito, que o vendo livre de ónus e encargos, e que os dados de identificação fornecidos são verdadeiros.",
    device: "Equipamento",
    idDoc: "Documento",
    paidWith: "Pago por",
    paymentMethods: {
      CASH: "Numerário",
      STORE_CREDIT: "Saldo em loja",
      TRANSFER: "Transferência",
    },
    purchasePrice: "Valor de compra",
    seller: "Vendedor",
    servedBy: "Atendido por",
    signatureLabel: "Assinatura do vendedor",
    title: "Compra de equipamento usado",
  },
  en: {
    condition: "Condition",
    dateLocale: "en-GB",
    declaration:
      "I declare that I am the lawful owner of the described device, that I sell it free of charges and encumbrances, and that the identification details provided are true.",
    device: "Device",
    idDoc: "ID document",
    paidWith: "Paid by",
    paymentMethods: {
      CASH: "Cash",
      STORE_CREDIT: "Store credit",
      TRANSFER: "Transfer",
    },
    purchasePrice: "Purchase price",
    seller: "Seller",
    servedBy: "Served by",
    signatureLabel: "Seller's signature",
    title: "Used device purchase",
  },
  fr: {
    condition: "État",
    dateLocale: "fr-FR",
    declaration:
      "Je déclare être le propriétaire légitime de l'appareil décrit, le vendre libre de toute charge, et que les informations d'identification fournies sont exactes.",
    device: "Appareil",
    idDoc: "Document d'identité",
    paidWith: "Payé par",
    paymentMethods: {
      CASH: "Espèces",
      STORE_CREDIT: "Avoir magasin",
      TRANSFER: "Virement",
    },
    purchasePrice: "Prix d'achat",
    seller: "Vendeur",
    servedBy: "Servi par",
    signatureLabel: "Signature du vendeur",
    title: "Achat d'appareil d'occasion",
  },
  es: {
    condition: "Estado",
    dateLocale: "es-ES",
    declaration:
      "Declaro ser el propietario legítimo del dispositivo descrito, que lo vendo libre de cargas, y que los datos de identificación facilitados son verdaderos.",
    device: "Dispositivo",
    idDoc: "Documento",
    paidWith: "Pagado por",
    paymentMethods: {
      CASH: "Efectivo",
      STORE_CREDIT: "Saldo en tienda",
      TRANSFER: "Transferencia",
    },
    purchasePrice: "Precio de compra",
    seller: "Vendedor",
    servedBy: "Atendido por",
    signatureLabel: "Firma del vendedor",
    title: "Compra de dispositivo usado",
  },
};

/**
 * Thermal receipt for a trade-in — doubles as the legal proof of the
 * second-hand goods purchase (seller ID + signed declaration).
 */
export async function renderTradeInReceiptHtml(
  prisma: DbClient,
  tradeIn: {
    code: string;
    condition: string;
    createdAt: Date;
    customer: { name: string; phone: string };
    createdBy?: { name: string } | null;
    deviceBrand: string;
    deviceModel: string;
    imei?: string | null;
    notes?: string | null;
    paymentMethod: string;
    purchasePrice: number | { toNumber: () => number };
    sellerIdNumber: string;
    sellerIdType: string;
    signatureDataUrl?: string | null;
    storage?: string | null;
  },
  options?: { locale?: string }
): Promise<string> {
  const settings = await findShopSettingsUnique(prisma);
  const prefs = prefsFrom(settings);
  const currency = settings?.currency ?? "EUR";
  const locale = resolveDocumentLocale(options?.locale, settings?.countryCode);
  const s = {
    ...(TRADE_IN_STRINGS[locale] ?? TRADE_IN_STRINGS.pt),
    timeZone: resolveShopTimezone(settings),
  };
  const shopHeader = shopHeaderHtml(settings);
  const date = new Date(tradeIn.createdAt).toLocaleString(s.dateLocale, {
    timeZone: s.timeZone,
  });
  const signatureImg = tradeIn.signatureDataUrl
    ? `<div style="text-align:center"><img src="${esc(tradeIn.signatureDataUrl)}" style="max-width:200px;max-height:60px" alt="signature" /></div>`
    : `<p style="text-align:center">${s.signatureLabel}: ____________________</p>`;
  const footerHtml = settings?.receiptFooter
    ? `<div class="sep"></div><p style="text-align:left">${escMultiline(settings.receiptFooter)}</p>`
    : "";

  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<title>${s.title} ${esc(tradeIn.code)}</title>
<style>
  body{font-family:monospace;margin:0 auto;max-width:280px;padding:8px;font-size:12px}
  h1{text-align:center;font-size:16px;margin:0 0 4px}
  p{text-align:center;margin:0 0 8px;color:#555}
  table{width:100%;border-collapse:collapse;margin:4px 0}
  .sep{border-top:1px dashed #000;margin:8px 0}
  .total td{font-weight:bold;border-top:1px solid #000}
  ${prefs.highContrast ? "body *{color:#000 !important;font-weight:700 !important}" : ""}
  @media print{body{margin:0;max-width:none}}
</style>
</head>
<body>
${shopHeader}
<h1>${s.title}</h1>
<p>${date}</p>
<div class="sep"></div>
<table>
<tr><td>${s.seller}</td><td style="text-align:right">${esc(tradeIn.customer.name)}</td></tr>
<tr><td>${s.idDoc}</td><td style="text-align:right">${esc(tradeIn.sellerIdType)} ${esc(tradeIn.sellerIdNumber)}</td></tr>
${tradeIn.createdBy ? `<tr><td>${s.servedBy}</td><td style="text-align:right">${esc(tradeIn.createdBy.name)}</td></tr>` : ""}
</table>
<div class="sep"></div>
<table>
<tr><td>${s.device}</td><td style="text-align:right">${esc(`${tradeIn.deviceBrand} ${tradeIn.deviceModel}`)}</td></tr>
${tradeIn.storage ? `<tr><td>—</td><td style="text-align:right">${esc(tradeIn.storage)}</td></tr>` : ""}
${tradeIn.imei ? `<tr><td>IMEI</td><td style="text-align:right">${esc(tradeIn.imei)}</td></tr>` : ""}
<tr><td>${s.condition}</td><td style="text-align:right">${esc(tradeIn.condition)}</td></tr>
</table>
<div class="sep"></div>
<table>
<tr class="total"><td>${s.purchasePrice}</td><td style="text-align:right">${fmtMoney(tradeIn.purchasePrice, currency, s.dateLocale)}</td></tr>
<tr><td>${s.paidWith}</td><td style="text-align:right">${esc(s.paymentMethods[tradeIn.paymentMethod] ?? tradeIn.paymentMethod)}</td></tr>
</table>
<div class="sep"></div>
<p style="text-align:left;font-size:10px;color:#555">${esc(s.declaration)}</p>
${signatureImg}
${footerHtml}
</body></html>`;
}

export async function renderLabelHtml(
  prisma: PrismaClient,
  job: {
    jobCode: string;
    customer: { name: string; phone: string };
    device: { brand: { name: string }; model: string };
    reportedProblem: string;
    estimatedCost: number | { toNumber: () => number } | null;
    createdAt: Date;
    partsUsed: Array<{
      partName: string;
      quantity: number;
      totalCost: number | { toNumber: () => number };
    }>;
    repairs: Array<{
      repairName: string;
      price: number | { toNumber: () => number };
    }>;
  },
  baseUrl: string,
  options?: { hideCosts?: boolean; noAutoPrint?: boolean; locale?: string }
): Promise<string> {
  const settings = await findShopSettingsUnique(prisma);
  const currency = settings?.currency ?? "EUR";
  const locale = resolveDocumentLocale(options?.locale, settings?.countryCode);
  const s = receiptStrings(locale, resolveShopTimezone(settings));
  const prefs = prefsFrom(settings);
  const label = LABEL_PRESETS[prefs.labelSize];
  const shopName = esc(settings?.shopName || "OficinaOS");
  const logoHtml = settings?.logoPath
    ? `<img src="${esc(settings.logoPath)}" alt="${shopName}" style="max-height:4mm;max-width:100%;" />`
    : shopName;

  const qrBuf = await generateTrackingQr(
    job.jobCode,
    settings?.trackingBaseUrl || baseUrl,
    phone4Of(job.customer.phone)
  );
  const qrImg = qrBuf
    ? `<img src="data:image/png;base64,${qrBuf.toString("base64")}" alt="QR" />`
    : `<span style="font-size:5pt;color:#999">${s.qrUnavailable}</span>`;

  const hideCosts = options?.hideCosts ?? false;
  const noAutoPrint = options?.noAutoPrint ?? false;
  const device =
    `${esc(job.device.brand.name)} ${esc(job.device.model)}`.trim();
  const problem = esc(job.reportedProblem);

  const partsTotal = (job.partsUsed ?? []).reduce(
    (sum, p) => sum + toNum(p.totalCost),
    0
  );
  const repairsTotal = (job.repairs ?? []).reduce(
    (sum, r) => sum + toNum(r.price),
    0
  );
  const finalCost = partsTotal + repairsTotal;
  const displayCost = finalCost > 0 ? finalCost : toNum(job.estimatedCost);
  const price = hideCosts ? "" : fmtMoney(displayCost, currency, s.dateLocale);

  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<title>${s.label}</title>
<style>
  @page { size: ${label.w} ${label.h}; margin: 0; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    width: ${label.w}; height: ${label.h};
    font-family: -apple-system, "Helvetica Neue", Arial, sans-serif;
    font-size: ${label.font}; line-height: 1.3;
    color: #000; background: #fff;
    display: flex; flex-direction: column;
    padding: 0.8mm 1mm;
  }
  .logo-top {
    text-align: center;
    font-weight: 700; font-size: ${label.font};
    padding-bottom: 0.5mm;
    border-bottom: 0.5pt solid #ddd;
    margin-bottom: 0.5mm;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .code {
    font-weight: 700; font-size: ${label.font};
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .content {
    display: flex; align-items: stretch;
    flex: 1 1 auto;
  }
  .qr {
    width: ${label.qr};
    display: flex; flex-direction: column;
    align-items: center; justify-content: center;
    flex: 0 0 auto;
  }
  .qr img { width: ${label.qr}; height: ${label.qr}; display: block; }
  .info {
    flex: 1 1 auto; min-width: 0;
    padding-left: 1mm;
    display: flex; flex-direction: column; justify-content: center;
  }
  .info .dev { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: ${label.sub}; }
  .info .pb { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: ${label.sub}; color: #333; }
  .info .price { font-weight: 700; font-size: ${label.font}; }
  @media screen { body { border: 1px dashed #999; } }
</style>
</head>
<body>
${noAutoPrint ? "" : '<script src="/label-print.js"></script>'}
  <div class="logo-top">${logoHtml}</div>
  <div class="code">${esc(job.jobCode)}</div>
  <div class="content">
    <div class="qr">
      ${qrImg}
    </div>
    <div class="info">
      <div class="dev">${device}</div>
      <div class="pb">${problem}</div>
      ${price ? `<div class="price">${price}</div>` : ""}
    </div>
  </div>
</body></html>`;
}

interface OrdersReportLabels {
  allStatuses: string;
  avgOrder: string;
  customer: string;
  dateIn: string;
  dateOut: string;
  device: string;
  margin: string;
  order: string;
  period: string;
  status: string;
  statusLabels: Record<string, string>;
  title: string;
  totalOrders: string;
  totalValue: string;
  value: string;
}

const STATUS_EN: Record<string, string> = {
  INTAKE: "Intake",
  WAITING_FOR_PARTS: "Waiting for parts",
  IN_REPAIR: "In repair",
  ON_HOLD: "On hold",
  DONE: "Done",
  DELIVERED: "Delivered",
  RETURNED: "Returned",
  CANCELLED: "Cancelled",
};

const STATUS_PT: Record<string, string> = {
  INTAKE: "Receção",
  WAITING_FOR_PARTS: "A aguardar peças",
  IN_REPAIR: "Em reparação",
  ON_HOLD: "Em espera",
  DONE: "Concluída",
  DELIVERED: "Entregue",
  RETURNED: "Devolvida",
  CANCELLED: "Cancelada",
};

const STATUS_FR: Record<string, string> = {
  INTAKE: "Réception",
  WAITING_FOR_PARTS: "En attente de pièces",
  IN_REPAIR: "En réparation",
  ON_HOLD: "En pause",
  DONE: "Terminée",
  DELIVERED: "Livrée",
  RETURNED: "Retournée",
  CANCELLED: "Annulée",
};

const STATUS_ES: Record<string, string> = {
  INTAKE: "Recepción",
  WAITING_FOR_PARTS: "Esperando piezas",
  IN_REPAIR: "En reparación",
  ON_HOLD: "En espera",
  DONE: "Terminada",
  DELIVERED: "Entregada",
  RETURNED: "Devuelta",
  CANCELLED: "Cancelada",
};

function ordersReportLabels(locale?: string): OrdersReportLabels {
  if (locale === "es") {
    return {
      title: "Informe de órdenes de reparación",
      period: "Período",
      status: "Estado",
      allStatuses: "Todos los estados",
      totalOrders: "Total de órdenes",
      totalValue: "Valor total",
      avgOrder: "Media por orden",
      margin: "Margen",
      order: "Nº Orden",
      customer: "Cliente",
      device: "Dispositivo",
      value: "Valor",
      dateIn: "Entrada",
      dateOut: "Salida",
      statusLabels: STATUS_ES,
    };
  }
  if (locale === "fr") {
    return {
      title: "Rapport d'ordres de réparation",
      period: "Période",
      status: "État",
      allStatuses: "Tous les états",
      totalOrders: "Total d'ordres",
      totalValue: "Valeur totale",
      avgOrder: "Moyenne par ordre",
      margin: "Marge",
      order: "Nº Ordre",
      customer: "Client",
      device: "Appareil",
      value: "Valeur",
      dateIn: "Entrée",
      dateOut: "Sortie",
      statusLabels: STATUS_FR,
    };
  }
  if (locale === "en") {
    return {
      title: "Repair orders report",
      period: "Period",
      status: "Status",
      allStatuses: "All statuses",
      totalOrders: "Total orders",
      totalValue: "Total value",
      avgOrder: "Average per order",
      margin: "Margin",
      order: "Order Nº",
      customer: "Customer",
      device: "Device",
      value: "Value",
      dateIn: "In",
      dateOut: "Out",
      statusLabels: STATUS_EN,
    };
  }
  return {
    title: "Relatório de ordens de reparação",
    period: "Período",
    status: "Estado",
    allStatuses: "Todos os estados",
    totalOrders: "Total de ordens",
    totalValue: "Valor total",
    avgOrder: "Média por ordem",
    margin: "Margem",
    order: "Nº Ordem",
    customer: "Cliente",
    device: "Equipamento",
    value: "Valor",
    dateIn: "Entrada",
    dateOut: "Saída",
    statusLabels: STATUS_PT,
  };
}

/**
 * A4 print page for the filtered orders report — opens as plain HTML and
 * auto-triggers window.print() so the user can save as PDF.
 */
export async function renderOrdersReportHtml(
  prisma: DbClient,
  report: OrdersReportDTO,
  opts: {
    from: string;
    to: string;
    status?: string;
    includeMargin: boolean;
    locale?: string;
  }
): Promise<string> {
  const settings = await findShopSettingsUnique(prisma);
  const reportCurrency = settings?.currency ?? "EUR";
  const locale = resolveDocumentLocale(opts.locale, settings?.countryCode);
  const s = ordersReportLabels(locale);
  const shopName = esc(settings?.shopName || "OficinaOS");
  const statusLabel = opts.status
    ? (s.statusLabels[opts.status] ?? opts.status)
    : s.allStatuses;
  const dateLocale =
    ({ fr: "fr-FR", en: "en-GB", es: "es-ES" } as Record<string, string>)[
      locale
    ] ?? "pt-PT";
  const reportTz = resolveShopTimezone(settings);
  const fmtDate = (iso?: string) =>
    iso
      ? new Date(iso).toLocaleDateString(dateLocale, { timeZone: reportTz })
      : "—";

  const rowsHtml = report.rows
    .map(
      (r) => `<tr>
      <td>${esc(r.jobCode)}</td>
      <td>${esc(r.customerName)}</td>
      <td>${esc(r.deviceName)}</td>
      <td>${esc(s.statusLabels[r.status] ?? r.status)}</td>
      <td class="num">${fmtMoney(r.totalValue, reportCurrency, dateLocale)}</td>
      ${opts.includeMargin ? `<td class="num">${r.margin === undefined ? "—" : `${r.margin}%`}</td>` : ""}
      <td>${fmtDate(r.createdAt)}</td>
      <td>${fmtDate(r.completedAt)}</td>
    </tr>`
    )
    .join("\n");

  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<title>${esc(s.title)}</title>
<style>
  body{font-family:system-ui,sans-serif;margin:24px;color:#111;font-size:12px}
  h1{font-size:18px;margin:0}
  .meta{color:#555;margin:4px 0 16px;font-size:11px}
  .totals{display:flex;gap:32px;margin-bottom:16px}
  .totals .t b{display:block;font-size:16px}
  .totals .t span{color:#555;font-size:10px}
  table{width:100%;border-collapse:collapse}
  th{text-align:left;border-bottom:2px solid #000;padding:4px 6px;font-size:10px;text-transform:uppercase;color:#555}
  td{border-bottom:1px solid #ddd;padding:4px 6px}
  td.num,th.num{text-align:right}
  @media print{body{margin:0}}
  @page{size:A4 landscape;margin:12mm}
</style>
</head>
<body onload="window.print()">
  <h1>${shopName} — ${esc(s.title)}</h1>
  <p class="meta">${esc(s.period)}: ${esc(opts.from)} → ${esc(opts.to)} &nbsp;·&nbsp; ${esc(s.status)}: ${esc(statusLabel)} &nbsp;·&nbsp; ${new Date().toLocaleString(dateLocale, { timeZone: reportTz })}</p>
  <div class="totals">
    <div class="t"><b>${report.summary.totalOrders}</b><span>${esc(s.totalOrders)}</span></div>
    <div class="t"><b>${fmtMoney(report.summary.totalValue, reportCurrency, dateLocale)}</b><span>${esc(s.totalValue)}</span></div>
    <div class="t"><b>${fmtMoney(report.summary.avgOrderValue, reportCurrency, dateLocale)}</b><span>${esc(s.avgOrder)}</span></div>
    ${opts.includeMargin && report.summary.avgMargin !== undefined ? `<div class="t"><b>${report.summary.avgMargin}%</b><span>${esc(s.margin)}</span></div>` : ""}
  </div>
  <table>
    <thead><tr>
      <th>${esc(s.order)}</th><th>${esc(s.customer)}</th><th>${esc(s.device)}</th>
      <th>${esc(s.status)}</th><th class="num">${esc(s.value)}</th>
      ${opts.includeMargin ? `<th class="num">${esc(s.margin)} %</th>` : ""}
      <th>${esc(s.dateIn)}</th><th>${esc(s.dateOut)}</th>
    </tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table>
</body></html>`;
}
