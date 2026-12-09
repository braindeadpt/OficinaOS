import { createHash } from "node:crypto";
import { effectiveDialCode } from "@shared/constants/countries";
import { AppError } from "@shared/errors/app-error";
import type {
  CustomerImportRow,
  CustomerOverwriteField,
  ImportDuplicatePolicy,
  ImportOptions,
  ImportPreviewResult,
  ImportRowError,
} from "@shared/schemas/data-io.schema";
import { customerImportRowSchema } from "@shared/schemas/data-io.schema";
import { normalizePhoneE164 } from "@shared/utils/phone";
import { normalizeTaxId } from "@shared/utils/tax-id";
import type { DbClient } from "../repositories/types.js";
import type { ImportLineageCollector } from "./import-lineage.js";
import {
  rethrowImportWriteFailure,
  withImportRowSavepoint,
} from "./import-transaction.js";
import {
  emptyPreviewResult,
  previewTargetKey,
  pushIssues,
  pushRowError,
  recordRow,
} from "./import-utils.js";

interface CustomerRecord {
  address: string | null;
  email: string | null;
  id: string;
  invoicingClientCode?: string | null;
  lastRemarketingAt?: Date | null;
  name: string;
  notes: string | null;
  phone: string;
  taxId: string | null;
  whatsappConsent?: boolean;
  whatsappConsentAt?: Date | null;
}

export type CustomerImportOptions = ImportOptions & {
  canWriteCustomerPersonalData?: boolean;
};

export interface CustomerDecision {
  action: "create" | "update" | "skip" | "review";
  existing?: CustomerRecord;
  patch?: Partial<
    Pick<CustomerRecord, "address" | "email" | "name" | "notes" | "taxId">
  >;
  reason?: string;
}

const CUSTOMER_FIELDS: CustomerOverwriteField[] = [
  "name",
  "email",
  "taxId",
  "address",
  "notes",
];

/** Opaque destination plus the exact customer mutation reviewed for it. The
 * patch is hashed in the fixed field order, never exposed in clear text. */
export function customerDecisionTargetKey(
  decision: CustomerDecision & { input: CustomerRecord }
): string | undefined {
  let base: string | undefined;
  if (decision.existing) {
    base = previewTargetKey("customer", decision.existing.id);
  } else if (decision.action === "create") {
    base = previewTargetKey(
      "customer",
      previewTargetKey("preview-customer", decision.input.phone)
    );
  }
  if (!base) {
    return;
  }
  const patch = CUSTOMER_FIELDS.map((field) => [
    field,
    decision.patch?.[field] ?? null,
  ]);
  const mutation = createHash("sha256")
    .update(JSON.stringify([decision.action, patch]))
    .digest("hex")
    .slice(0, 16);
  return `${base}:${decision.action}:${mutation}`;
}

function emptyToNull(value: string | undefined): string | null {
  return value?.trim() ? value.trim() : null;
}

function addToIndex<T>(index: Map<string, T[]>, key: string, value: T) {
  const rows = index.get(key) ?? [];
  if (!rows.includes(value)) {
    rows.push(value);
    index.set(key, rows);
  }
}

function removeFromIndex<T>(index: Map<string, T[]>, key: string, value: T) {
  const rows = (index.get(key) ?? []).filter((row) => row !== value);
  if (rows.length > 0) {
    index.set(key, rows);
  } else {
    index.delete(key);
  }
}

/**
 * In-memory matcher for one import batch. It indexes existing customers once
 * and then every customer created earlier in the same file, so a 20k-row
 * import does not cost three database lookups per row.
 */
export class CustomerImportMatcher {
  private readonly dialCode: string;
  private readonly emailIndex = new Map<string, CustomerRecord[]>();
  private readonly indexedKeys = new Map<string, Set<string>>();
  private readonly phoneIndex = new Map<string, CustomerRecord[]>();
  private readonly taxIndex = new Map<string, CustomerRecord[]>();

  private constructor(customers: CustomerRecord[], dialCode: string) {
    this.dialCode = dialCode;
    for (const customer of customers) {
      this.indexRecord(customer);
    }
  }

  static async load(db: DbClient): Promise<CustomerImportMatcher> {
    const settings = await db.shopSettings.findUnique({
      select: { countryCode: true },
      where: { id: "default" },
    });
    const customers = await db.customer.findMany({
      select: {
        address: true,
        email: true,
        id: true,
        name: true,
        notes: true,
        phone: true,
        taxId: true,
      },
    });
    return new CustomerImportMatcher(
      customers,
      effectiveDialCode(settings?.countryCode)
    );
  }

  private keysFor(customer: CustomerRecord): Set<string> {
    const keys = new Set<string>();
    const phone = normalizePhoneE164(customer.phone, this.dialCode);
    if (phone.length > 1) {
      keys.add(`phone:${phone}`);
    }
    if (customer.taxId?.trim()) {
      keys.add(`tax:${normalizeTaxId(customer.taxId)}`);
    }
    if (customer.email?.trim()) {
      keys.add(`email:${customer.email.trim().toLowerCase()}`);
    }
    return keys;
  }

  private indexForKind(kind: string) {
    if (kind === "phone") {
      return this.phoneIndex;
    }
    if (kind === "tax") {
      return this.taxIndex;
    }
    return this.emailIndex;
  }

  private indexRecord(customer: CustomerRecord) {
    const keys = this.keysFor(customer);
    this.indexedKeys.set(customer.id, keys);
    for (const key of keys) {
      const [kind] = key.split(":", 1);
      const index = this.indexForKind(kind);
      addToIndex(index, key.slice(kind.length + 1), customer);
    }
  }

  private reindexRecord(customer: CustomerRecord) {
    const previous = this.indexedKeys.get(customer.id) ?? new Set<string>();
    for (const key of previous) {
      const [kind] = key.split(":", 1);
      const index = this.indexForKind(kind);
      removeFromIndex(index, key.slice(kind.length + 1), customer);
    }
    this.indexRecord(customer);
  }

  private normalizedRow(row: CustomerImportRow): CustomerRecord {
    return {
      address: emptyToNull(row.address),
      email: emptyToNull(row.email),
      id: "",
      name: row.name.trim(),
      notes: emptyToNull(row.notes),
      phone: normalizePhoneE164(row.phone, this.dialCode),
      taxId: row.taxId?.trim() ? normalizeTaxId(row.taxId) : null,
    };
  }

  private matchesFor(input: CustomerRecord): {
    matches: CustomerRecord[];
    phoneHit: boolean;
  } {
    const found = new Map<string, CustomerRecord>();
    let phoneHit = false;
    const phoneMatches = this.phoneIndex.get(input.phone) ?? [];
    if (phoneMatches.length > 0) {
      phoneHit = true;
    }
    for (const customer of phoneMatches) {
      found.set(customer.id, customer);
    }
    if (input.taxId) {
      for (const customer of this.taxIndex.get(input.taxId) ?? []) {
        found.set(customer.id, customer);
      }
    }
    if (input.email) {
      for (const customer of this.emailIndex.get(input.email.toLowerCase()) ??
        []) {
        found.set(customer.id, customer);
      }
    }
    return { matches: [...found.values()], phoneHit };
  }

  decide(
    row: CustomerImportRow,
    options: ImportOptions = {}
  ): CustomerDecision & { input: CustomerRecord } {
    const input = this.normalizedRow(row);
    const { matches, phoneHit } = this.matchesFor(input);
    if (matches.length > 1) {
      return {
        action: "review",
        input,
        reason: "import_review_ambiguous_customer",
      };
    }
    const existing = matches[0];
    if (!existing) {
      return { action: "create", input };
    }

    const sameTaxId = Boolean(
      input.taxId &&
        existing.taxId &&
        normalizeTaxId(existing.taxId) === input.taxId
    );
    // An email-only match with a different phone may transfer the public
    // tracking access to another person. Even "ignore" cannot reuse it
    // automatically; the owner has to inspect the conflict first.
    if (
      !phoneHit &&
      input.email &&
      existing.email?.trim().toLowerCase() === input.email.toLowerCase() &&
      !sameTaxId
    ) {
      return {
        action: "review",
        existing,
        input,
        reason: "import_review_email_phone",
      };
    }

    // Phone equality with a different real tax identifier is precisely the
    // case a human has to inspect — never auto-update/ignore it.
    if (
      phoneHit &&
      input.taxId &&
      existing.taxId &&
      normalizeTaxId(existing.taxId) !== input.taxId
    ) {
      return {
        action: "review",
        existing,
        input,
        reason: "import_review_phone_taxid",
      };
    }

    const policy: ImportDuplicatePolicy = options.duplicatePolicy ?? "review";
    if (policy === "ignore") {
      return {
        action: "skip",
        existing,
        input,
        reason: "import_skip_existing_customer",
      };
    }
    if (policy === "review") {
      return {
        action: "review",
        existing,
        input,
        reason: "import_review_existing_customer",
      };
    }

    const overwrite = new Set(options.overwriteFields ?? []);
    const patch: NonNullable<CustomerDecision["patch"]> = {};
    for (const field of CUSTOMER_FIELDS) {
      const incoming = input[field];
      if (!incoming) {
        continue;
      }
      const current = existing[field];
      const mayWrite =
        overwrite.has(field) || current === null || current.trim() === "";
      if (mayWrite && current !== incoming) {
        patch[field] = incoming;
      }
    }
    if (Object.keys(patch).length === 0) {
      return {
        action: "skip",
        existing,
        input,
        reason: "import_skip_no_changes",
      };
    }
    return { action: "update", existing, input, patch };
  }

  /** True when reusing this customer would attach the job to a different
   * phone identity from the one present in the imported file. */
  hasTrackingPhoneMismatch(
    decision: CustomerDecision & { input: CustomerRecord }
  ): boolean {
    return Boolean(
      decision.existing &&
        normalizePhoneE164(decision.existing.phone, this.dialCode) !==
          decision.input.phone
    );
  }

  /**
   * Writes the decided customer mutation without changing the matcher. The
   * caller applies it only after the surrounding row transaction commits.
   */
  async writeDecision(
    decision: CustomerDecision & { input: CustomerRecord },
    db: DbClient,
    write: boolean
  ): Promise<CustomerRecord | undefined> {
    if (decision.action === "create") {
      const data = {
        address: decision.input.address,
        email: decision.input.email,
        name: decision.input.name,
        notes: decision.input.notes,
        phone: decision.input.phone,
        taxId: decision.input.taxId,
      };
      const created = write
        ? await db.customer.create({ data })
        : {
            ...data,
            id: previewTargetKey("preview-customer", decision.input.phone),
          };
      return {
        address: created.address,
        email: created.email,
        id: created.id,
        invoicingClientCode: (created as unknown as Record<string, unknown>)
          .invoicingClientCode as string | null | undefined,
        lastRemarketingAt: (created as unknown as Record<string, unknown>)
          .lastRemarketingAt as Date | null | undefined,
        name: created.name,
        notes: created.notes,
        phone: created.phone,
        taxId: created.taxId,
        whatsappConsent:
          ((created as unknown as Record<string, unknown>).whatsappConsent as
            | boolean
            | undefined) ?? false,
        whatsappConsentAt: (created as unknown as Record<string, unknown>)
          .whatsappConsentAt as Date | null | undefined,
      };
    }
    if (
      (decision.action === "update" || decision.action === "skip") &&
      decision.existing
    ) {
      if (write && decision.action === "update" && decision.patch) {
        // Filled-only fields must still have the blank value the decision was
        // based on. Fields that were non-blank in the snapshot only enter the
        // patch when the owner explicitly chose to overwrite them.
        const guards = Object.keys(decision.patch).flatMap((key) => {
          const field = key as CustomerOverwriteField;
          const current = decision.existing?.[field];
          if (
            current !== null &&
            current !== undefined &&
            current.trim() !== ""
          ) {
            return [];
          }
          return [{ [field]: current ?? null }];
        });
        const result = await db.customer.updateMany({
          data: decision.patch,
          where: {
            id: decision.existing.id,
            ...(guards.length > 0 ? { AND: guards } : {}),
          },
        });
        if (result.count === 0) {
          throw new AppError("CONFLICT");
        }
      }
      return decision.existing;
    }
    return;
  }

  applyDecision(
    decision: CustomerDecision & { input: CustomerRecord },
    record: CustomerRecord | undefined
  ) {
    if (!record) {
      return;
    }
    if (decision.action === "create") {
      this.indexRecord(record);
      return;
    }
    if (decision.action === "update" && decision.existing && decision.patch) {
      Object.assign(decision.existing, decision.patch);
      this.reindexRecord(decision.existing);
    }
  }

  async materialize(
    decision: CustomerDecision & { input: CustomerRecord },
    db: DbClient,
    write: boolean
  ): Promise<CustomerRecord | undefined> {
    const record = await this.writeDecision(decision, db, write);
    this.applyDecision(decision, record);
    return record;
  }
}

function forbiddenPersonalFieldErrors(
  row: CustomerImportRow,
  options: CustomerImportOptions,
  rowNo: number,
  locale: string
): ImportRowError[] {
  const errors: ImportRowError[] = [];
  if (options.canWriteCustomerPersonalData !== false) {
    return errors;
  }
  for (const field of ["address", "notes"] as const) {
    if (row[field]?.trim()) {
      pushRowError(
        rowNo,
        field,
        "validations.customer_personal_fields_forbidden",
        errors,
        locale
      );
    }
  }
  return errors;
}

type CustomerRowDecision = ReturnType<CustomerImportMatcher["decide"]> & {
  input: CustomerRecord;
};

function parseCustomerRow(
  raw: unknown,
  rowNo: number,
  locale: string,
  options: CustomerImportOptions
): { errors: ImportRowError[]; row?: CustomerImportRow } {
  const parsed = customerImportRowSchema.safeParse(raw);
  if (!parsed.success) {
    const errors: ImportRowError[] = [];
    pushIssues(parsed.error, rowNo, errors, locale);
    return { errors };
  }
  const permissionErrors = forbiddenPersonalFieldErrors(
    parsed.data,
    options,
    rowNo,
    locale
  );
  if (permissionErrors.length > 0) {
    return { errors: permissionErrors };
  }
  return { errors: [], row: parsed.data };
}

function customerPreviousValues(
  decision: CustomerRowDecision
): Record<string, unknown> | undefined {
  if (!decision.existing) {
    return;
  }
  return Object.fromEntries(
    Object.keys(decision.patch ?? {}).map((field) => [
      field,
      decision.existing?.[field as keyof typeof decision.existing] ?? null,
    ])
  );
}

function recordCustomerWriteLineage(
  collector: ImportLineageCollector | undefined,
  decision: CustomerRowDecision,
  written: CustomerRecord,
  rowNo: number,
  previousValues: Record<string, unknown> | undefined
): void {
  if (decision.action === "create") {
    collector?.customerCreated({
      recordId: written.id,
      rowNo,
      snapshot: {
        address: written.address,
        email: written.email,
        invoicingClientCode: written.invoicingClientCode ?? null,
        lastRemarketingAt: written.lastRemarketingAt ?? null,
        name: written.name,
        notes: written.notes,
        phone: written.phone,
        taxId: written.taxId,
        whatsappConsent: written.whatsappConsent ?? false,
        whatsappConsentAt: written.whatsappConsentAt ?? null,
      },
    });
    return;
  }
  if (decision.action === "update") {
    collector?.customerUpdated({
      mutationValues: decision.patch ?? {},
      previousValues,
      recordId: written.id,
      rowNo,
    });
    return;
  }
  if (decision.action === "skip") {
    collector?.customerReused(written.id);
  }
}

async function writeCustomerRow(
  db: DbClient,
  matcher: CustomerImportMatcher,
  decision: CustomerRowDecision,
  write: boolean,
  inOuterTransaction: boolean,
  rowNo: number,
  collector: ImportLineageCollector | undefined
): Promise<void> {
  const previousValues = customerPreviousValues(decision);
  const writeCustomer = () => matcher.materialize(decision, db, write);
  const written =
    write && inOuterTransaction
      ? await withImportRowSavepoint(db, rowNo, writeCustomer)
      : await writeCustomer();
  if (write && written) {
    recordCustomerWriteLineage(
      collector,
      decision,
      written,
      rowNo,
      previousValues
    );
  }
}

export async function processCustomerRows(
  db: DbClient,
  rows: unknown[],
  locale: string,
  options: CustomerImportOptions,
  write: boolean,
  inOuterTransaction = false,
  collector?: ImportLineageCollector,
  abortOnWriteFailure = inOuterTransaction
): Promise<ImportPreviewResult> {
  const result = emptyPreviewResult();
  result.totalRows = rows.length;
  const matcher = await CustomerImportMatcher.load(db);

  for (const [index, raw] of rows.entries()) {
    const rowNo = index + 2;
    const parsed = parseCustomerRow(raw, rowNo, locale, options);
    if (!parsed.row) {
      recordRow(result, rowNo, "error", parsed.errors);
      continue;
    }

    const decision = matcher.decide(parsed.row, options);
    const targetId = customerDecisionTargetKey(decision);
    if (decision.action === "review" || decision.action === "skip") {
      if (write && decision.action === "skip" && decision.existing) {
        collector?.customerReused(decision.existing.id);
      }
      recordRow(result, rowNo, decision.action, [], decision.reason, targetId);
      continue;
    }

    try {
      await writeCustomerRow(
        db,
        matcher,
        decision,
        write,
        inOuterTransaction,
        rowNo,
        collector
      );
      recordRow(result, rowNo, decision.action, [], undefined, targetId);
    } catch (error) {
      rethrowImportWriteFailure(error, abortOnWriteFailure, rowNo);
      const errors: ImportRowError[] = [];
      pushRowError(rowNo, "", "validations.import_error", errors, locale);
      recordRow(result, rowNo, "error", errors);
    }
  }
  return result;
}
