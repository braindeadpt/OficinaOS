import { PartCategory } from "@shared/constants/part-categories";
import { RepairCategory } from "@shared/constants/repair-categories";
import { phoneSchema } from "@shared/schemas/phone.schema";
import { isValidPortugueseOrSpanishTaxId } from "@shared/utils/tax-id";
import { z } from "zod";

/** Upper bound for one direct import POST — chunked previews use smaller bodies. */
export const IMPORT_MAX_ROWS = 1000;

/** Client sends chunks of at most this many rows per request. */
export const IMPORT_CHUNK_SIZE = 500;

/** Hard application limit mirrored by the client parser and docs. */
export const IMPORT_FILE_MAX_ROWS = 20_000;

export const IMPORT_ENTITIES = [
  "customers",
  "parts",
  "repairs",
  "jobs-open",
  "jobs-history",
] as const;

export type ImportEntity = (typeof IMPORT_ENTITIES)[number];

export const IMPORT_DUPLICATE_POLICIES = [
  "update",
  "ignore",
  "review",
] as const;

export type ImportDuplicatePolicy = (typeof IMPORT_DUPLICATE_POLICIES)[number];

export const CUSTOMER_OVERWRITE_FIELDS = [
  "name",
  "email",
  "taxId",
  "address",
  "notes",
] as const;

export type CustomerOverwriteField = (typeof CUSTOMER_OVERWRITE_FIELDS)[number];

export const importOptionsSchema = z.object({
  duplicatePolicy: z.enum(IMPORT_DUPLICATE_POLICIES).optional(),
  historyDelivered: z.boolean().optional(),
  overwriteFields: z
    .array(z.enum(CUSTOMER_OVERWRITE_FIELDS))
    .max(CUSTOMER_OVERWRITE_FIELDS.length)
    .optional(),
});

export type ImportOptions = z.infer<typeof importOptionsSchema>;

const PART_CATEGORY_KEYS = Object.keys(PartCategory) as [string, ...string[]];
const REPAIR_CATEGORY_KEYS = Object.keys(RepairCategory) as [
  string,
  ...string[],
];

export const JOB_STATUSES = [
  "INTAKE",
  "WAITING_FOR_PARTS",
  "IN_REPAIR",
  "ON_HOLD",
  "DONE",
  "DELIVERED",
  "RETURNED",
  "CANCELLED",
] as const;

export const OPEN_JOB_STATUSES = [
  "INTAKE",
  "WAITING_FOR_PARTS",
  "IN_REPAIR",
  "ON_HOLD",
  "DONE",
] as const;

const TERMINAL_JOB_STATUSES = ["DELIVERED", "RETURNED", "CANCELLED"] as const;

export function isTerminalJobStatus(
  status: string
): status is (typeof TERMINAL_JOB_STATUSES)[number] {
  return (TERMINAL_JOB_STATUSES as readonly string[]).includes(status);
}

const PT_DATE_RE = /^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})$/;
const TRAILING_ZEROES_RE = /0+$/;

// Case-insensitive enum (trim + uppercase first), so lowercase CSVs still
// land on the right value.
const upperEnum = (values: readonly string[]) =>
  z.preprocess(
    (v) => (typeof v === "string" ? v.trim().toUpperCase() : v),
    z.enum(values as [string, ...string[]])
  );

// ISO dates/datetimes plus the PT `dd/mm/yyyy` a migration CSV usually has.
const importedDate = z.preprocess(
  (v) => {
    if (typeof v !== "string") {
      return v;
    }
    const m = PT_DATE_RE.exec(v.trim());
    return m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}` : v;
  },
  z.union([z.iso.datetime(), z.iso.date()])
);

const optionalTrimmed = (max: number) =>
  z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().max(max).optional()
  );

// Catalogue prices persist as DECIMAL(10,2). Round the decimal representation
// half-up before comparisons so preview and confirmation see the value Postgres
// will actually store (not the binary float behind a JSON number).
function roundPersistedPrice(value: number): number {
  const raw = value.toString().includes("e")
    ? value.toFixed(20)
    : value.toString();
  const [intPart, fraction = ""] = raw.split(".");
  const frac = fraction.replace(TRAILING_ZEROES_RE, "");
  if (frac.length <= 2) {
    return value;
  }
  const kept = frac.slice(0, 2).padEnd(2, "0");
  let cents = Number(intPart) * 100 + Number(kept);
  if (Number(frac[2]) >= 5) {
    cents += 1;
  }
  return cents / 100;
}

const importPriceSchema = z
  .number()
  .min(0)
  .max(99_999_999.99)
  .transform(roundPersistedPrice);

export const customerImportRowSchema = z.object({
  name: z.string().trim().min(1).max(120),
  phone: phoneSchema,
  email: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().email().max(254).optional()
  ),
  taxId: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z
      .string()
      .trim()
      .max(20)
      .refine(isValidPortugueseOrSpanishTaxId, {
        error: "validations.invalid_tax_id",
      })
      .optional()
  ),
  address: optionalTrimmed(300),
  notes: optionalTrimmed(2000),
});

export const partImportRowSchema = z.object({
  externalRef: z.string().trim().min(1).max(80).optional(),
  name: z.string().min(1).max(120),
  category: upperEnum(PART_CATEGORY_KEYS).optional(),
  price: importPriceSchema.optional(),
  stock: z.number().int().min(0).max(999_999).optional(),
  reorderLevel: z.number().int().min(0).max(999_999).optional(),
  supplier: z.string().max(120).optional(),
  active: z.boolean().optional(),
});

export const repairImportRowSchema = z.object({
  name: z.string().min(1).max(160),
  category: upperEnum(REPAIR_CATEGORY_KEYS).optional(),
  price: importPriceSchema.optional(),
  warrantyDays: z.number().int().min(0).max(3650).optional(),
  active: z.boolean().optional(),
});

export const jobImportRowSchema = z.object({
  // jobCode / externalRef let a reimport recognise rows it already loaded —
  // a matching row is skipped instead of duplicated.
  jobCode: z.string().min(1).max(40).optional(),
  externalRef: z.string().min(1).max(80).optional(),
  customerName: z.string().min(1).max(160),
  customerPhone: phoneSchema,
  customerEmail: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().email().max(254).optional()
  ),
  customerTaxId: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z
      .string()
      .trim()
      .max(20)
      .refine(isValidPortugueseOrSpanishTaxId, {
        error: "validations.invalid_tax_id",
      })
      .optional()
  ),
  deviceBrand: z.string().max(80).optional(),
  deviceModel: z.string().min(1).max(120),
  problem: z.string().min(1).max(2000),
  // Open jobs must state their status. History may omit it only when the
  // shop explicitly confirms the file is delivered history.
  status: upperEnum(JOB_STATUSES).optional(),
  createdAt: importedDate.optional(),
  deliveredAt: importedDate.optional(),
});

const importColumnKeySchema = z.string().trim().min(1).max(160);

export const importFileMetadataSchema = z.object({
  fileHash: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
  fileName: z.string().trim().min(1).max(240).optional(),
});

export const importColumnMappingWriteSchema = z
  .object({
    entity: z.enum(IMPORT_ENTITIES),
    mapping: z.record(z.string().trim().min(1).max(80), importColumnKeySchema),
    name: z.string().trim().min(1).max(120),
    valueMapping: z
      .record(z.string().trim().max(160), z.string().trim().min(1).max(80))
      .optional(),
  })
  .strict();

const rowsEnvelope = z
  .object({
    rows: z.array(z.unknown()).min(1).max(IMPORT_MAX_ROWS),
    fileHash: importFileMetadataSchema.shape.fileHash,
    fileName: importFileMetadataSchema.shape.fileName,
    options: importOptionsSchema.optional(),
  })
  .strict();

// Payloads validate only the envelope — each row is safe-parsed
// individually in the service so one bad row never aborts the batch.
export const importRowsSchema = rowsEnvelope;

const previewIdSchema = z.string().trim().min(8).max(80);

export const importPreviewChunkSchema = z
  .object({
    rows: z.array(z.unknown()).min(1).max(IMPORT_CHUNK_SIZE),
    previewId: previewIdSchema,
    chunkIndex: z.number().int().min(0),
    totalChunks: z
      .number()
      .int()
      .min(1)
      .max(Math.ceil(IMPORT_FILE_MAX_ROWS / IMPORT_CHUNK_SIZE)),
    fileHash: importFileMetadataSchema.shape.fileHash,
    fileName: importFileMetadataSchema.shape.fileName,
    options: importOptionsSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.chunkIndex >= value.totalChunks) {
      ctx.addIssue({
        code: "custom",
        message: "validations.invalid_value",
        path: ["chunkIndex"],
      });
    }
  });

export const importConfirmSchema = z.union([
  z.object({
    lines: z
      .array(z.number().int().positive().max(2_147_483_647))
      .max(IMPORT_FILE_MAX_ROWS)
      .optional(),
    previewId: previewIdSchema,
    previewToken: z.string().trim().min(8).max(80),
  }),
  rowsEnvelope,
]);

export type PartImportRow = z.infer<typeof partImportRowSchema>;
export type RepairImportRow = z.infer<typeof repairImportRowSchema>;
export type CustomerImportRow = z.infer<typeof customerImportRowSchema>;
export type JobImportRow = z.infer<typeof jobImportRowSchema>;

export interface ImportRowError {
  field: string;
  message: string;
  /** Spreadsheet row number — header is row 1, so the first data row is 2. */
  row: number;
}

export interface ImportReconciliation {
  customersCreated: number;
  customersReused: number;
  errorRows: number;
  openJobsByStatus: Record<string, number>;
  rowsRead: number;
  sampleRowNumbers: number[];
  skipped: number;
  totalStockUnits: number;
}

export interface ImportSummary {
  batchId?: string;
  created: number;
  errors: ImportRowError[];
  reconciliation?: ImportReconciliation;
  /** Rows held for manual review because a duplicate match is ambiguous. */
  review: number;
  skipped: number;
  updated: number;
}

export type ImportRowAction = "create" | "update" | "skip" | "review" | "error";

export interface ImportPreviewRow {
  action: ImportRowAction;
  errors: ImportRowError[];
  reason?: string;
  row: number;
  /** Opaque server-side destination key used to detect preview drift. */
  targetId?: string;
}

export interface ImportPreviewResult extends ImportSummary {
  rows: ImportPreviewRow[];
  totalRows: number;
}

export interface ImportPreviewAccepted {
  complete: boolean;
  previewId: string;
  previewToken?: string;
  result?: ImportPreviewResult;
}
