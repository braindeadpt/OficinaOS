import { z } from "zod";

const money = z.coerce.number().finite().min(0).max(999_999_999);
const percent = z.coerce.number().finite().min(0).max(100);

export const supplierInvoiceVatRateSchema = z.object({
  base: money,
  rate: percent,
  region: z.string().trim().min(1).max(30),
  tax: money,
});

export const supplierInvoiceLineSchema = z
  .object({
    category: z
      .enum([
        "SCREEN",
        "BATTERY",
        "CHARGING_PORT",
        "CAMERA",
        "SPEAKER",
        "MICROPHONE",
        "MOTHERBOARD",
        "HOUSING",
        "BUTTON",
        "OTHER",
      ])
      .optional(),
    defaultPrice: money.optional(),
    discountPercent: percent.default(0),
    isShipping: z.boolean().default(false),
    newPartName: z.string().trim().min(1).max(200).optional(),
    partId: z.string().trim().min(1).optional(),
    quantity: z.coerce.number().int().min(1).max(100_000),
    supplierReference: z.string().trim().max(120).optional(),
    unitCost: money,
    vatRate: percent,
  })
  .superRefine((line, ctx) => {
    if (line.isShipping) {
      return;
    }
    if (!(line.partId || line.newPartName)) {
      ctx.addIssue({
        code: "custom",
        message: "validations.part_required",
        path: ["partId"],
      });
    }
    if (line.newPartName && line.defaultPrice === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "validations.default_price_required",
        path: ["defaultPrice"],
      });
    }
  });

export const confirmSupplierInvoiceSchema = z.object({
  attachment: z
    .object({
      mime: z.enum([
        "application/pdf",
        "image/jpeg",
        "image/png",
        "image/webp",
      ]),
      name: z.string().trim().min(1).max(240),
      path: z
        .string()
        .trim()
        .regex(/^supplier-invoices\/[A-Za-z0-9-]+\.(pdf|jpg|jpeg|png|webp)$/),
    })
    .nullish(),
  documentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  documentNumber: z.string().trim().min(1).max(60),
  documentType: z.enum(["FT", "FR", "FS", "NC"]),
  documentStatus: z.string().trim().max(1).default("N"),
  atcud: z.string().trim().max(70).nullish(),
  buyerTaxId: z.string().trim().max(30).nullish(),
  lines: z.array(supplierInvoiceLineSchema).min(1).max(200),
  notSubjectAmount: money.default(0),
  rawQr: z.string().max(2000).nullish(),
  stampTax: money.default(0),
  supplierId: z.string().trim().min(1).nullish(),
  supplierName: z.string().trim().min(1).max(200).nullish(),
  supplierTaxId: z
    .string()
    .trim()
    .regex(/^\d{9,30}$/),
  totalDocument: money,
  totalTax: money.nullish(),
  vatRateTotals: z.array(supplierInvoiceVatRateSchema).max(30),
  withholdingTax: money.nullish(),
});

export type ConfirmSupplierInvoiceInput = z.infer<
  typeof confirmSupplierInvoiceSchema
>;
export type SupplierInvoiceLineSchemaInput = z.infer<
  typeof supplierInvoiceLineSchema
>;
