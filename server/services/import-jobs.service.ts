import type { Prisma } from "@generated/client";
import type { JobStatusType } from "@shared/constants/job-statuses";
import type {
  CustomerImportRow,
  ImportOptions,
  ImportPreviewResult,
  ImportRowError,
  JobImportRow,
} from "@shared/schemas/data-io.schema";
import {
  isTerminalJobStatus,
  jobImportRowSchema,
} from "@shared/schemas/data-io.schema";
import type { DbClient } from "../repositories/types.js";
import {
  CustomerImportMatcher,
  customerDecisionTargetKey,
} from "./import-customers.service.js";
import type {
  ImportLineageCollector,
  ImportLineageRecordInput,
} from "./import-lineage.js";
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
import { createImportedJobInTransaction } from "./job.service.js";

interface PreparedJobRow {
  errors: ImportRowError[];
  row?: JobImportRow;
  rowNo: number;
}

type CustomerDecision = ReturnType<CustomerImportMatcher["decide"]>;

function addValidation(
  errors: ImportRowError[],
  rowNo: number,
  field: string,
  key: string,
  locale: string
) {
  pushRowError(rowNo, field, key, errors, locale);
}

function validateOpenJob(
  row: JobImportRow,
  rowNo: number,
  errors: ImportRowError[],
  locale: string
) {
  if (!row.status) {
    addValidation(
      errors,
      rowNo,
      "status",
      "validations.import_status_required",
      locale
    );
  } else if (isTerminalJobStatus(row.status)) {
    addValidation(
      errors,
      rowNo,
      "status",
      "validations.import_open_terminal_status",
      locale
    );
  }
  if (row.deliveredAt) {
    addValidation(
      errors,
      rowNo,
      "deliveredAt",
      "validations.import_open_delivered_at",
      locale
    );
  }
}

function dateTime(value: string | undefined): number | undefined {
  if (!value) {
    return;
  }
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? Number.NaN : time;
}

function validateJobDates(
  row: JobImportRow,
  rowNo: number,
  errors: ImportRowError[],
  locale: string
) {
  const created = dateTime(row.createdAt);
  const delivered = dateTime(row.deliveredAt);
  if (created !== undefined && Number.isNaN(created)) {
    addValidation(
      errors,
      rowNo,
      "createdAt",
      "validations.invalid_date",
      locale
    );
  }
  if (delivered !== undefined && Number.isNaN(delivered)) {
    addValidation(
      errors,
      rowNo,
      "deliveredAt",
      "validations.invalid_date",
      locale
    );
  }
  if (
    created !== undefined &&
    delivered !== undefined &&
    !Number.isNaN(created) &&
    !Number.isNaN(delivered) &&
    delivered < created
  ) {
    addValidation(
      errors,
      rowNo,
      "deliveredAt",
      "validations.import_delivered_before_created",
      locale
    );
  }
}

function prepareRow(
  raw: unknown,
  index: number,
  entity: "jobs-open" | "jobs-history",
  options: ImportOptions,
  locale: string
): PreparedJobRow {
  const rowNo = index + 2;
  const parsed = jobImportRowSchema.safeParse(raw);
  if (!parsed.success) {
    const errors: ImportRowError[] = [];
    pushIssues(parsed.error, rowNo, errors, locale);
    return { errors, rowNo };
  }

  const row = parsed.data;
  const errors: ImportRowError[] = [];
  if (entity === "jobs-open") {
    validateOpenJob(row, rowNo, errors, locale);
  } else if (!row.status && options.historyDelivered !== true) {
    addValidation(
      errors,
      rowNo,
      "status",
      "validations.import_history_confirmation_required",
      locale
    );
  }
  validateJobDates(row, rowNo, errors, locale);
  return errors.length > 0 ? { errors, rowNo } : { errors, row, rowNo };
}

function prepareRows(
  rows: unknown[],
  entity: "jobs-open" | "jobs-history",
  options: ImportOptions,
  locale: string
): PreparedJobRow[] {
  return rows.map((raw, index) =>
    prepareRow(raw, index, entity, options, locale)
  );
}

async function existingJobRefs(db: DbClient, rows: JobImportRow[]) {
  const jobCodes = [
    ...new Set(
      rows.map((r) => r.jobCode).filter((v): v is string => Boolean(v))
    ),
  ];
  const externalRefs = [
    ...new Set(
      rows.map((r) => r.externalRef).filter((v): v is string => Boolean(v))
    ),
  ];
  const clauses = [
    ...(jobCodes.length > 0 ? [{ jobCode: { in: jobCodes } }] : []),
    ...(externalRefs.length > 0 ? [{ externalRef: { in: externalRefs } }] : []),
  ];
  if (clauses.length === 0) {
    return { externalRefs: new Set<string>(), jobCodes: new Set<string>() };
  }
  const rowsFound = await db.job.findMany({
    select: { externalRef: true, jobCode: true },
    where: { OR: clauses },
  });
  return {
    externalRefs: new Set(
      rowsFound.map((r) => r.externalRef).filter((v): v is string => Boolean(v))
    ),
    jobCodes: new Set(rowsFound.map((r) => r.jobCode)),
  };
}

interface RefState {
  existingExternalRefs: Set<string>;
  existingJobCodes: Set<string>;
  seenExternalRefs: Set<string>;
  seenJobCodes: Set<string>;
}

function isDuplicateRef(row: JobImportRow, refs: RefState): boolean {
  return Boolean(
    (row.jobCode &&
      (refs.existingJobCodes.has(row.jobCode) ||
        refs.seenJobCodes.has(row.jobCode))) ||
      (row.externalRef &&
        (refs.existingExternalRefs.has(row.externalRef) ||
          refs.seenExternalRefs.has(row.externalRef)))
  );
}

function markRefs(row: JobImportRow, refs: RefState) {
  if (row.jobCode) {
    refs.seenJobCodes.add(row.jobCode);
  }
  if (row.externalRef) {
    refs.seenExternalRefs.add(row.externalRef);
  }
}

function statusForRow(
  row: JobImportRow,
  entity: "jobs-open" | "jobs-history"
): JobStatusType | undefined {
  return (row.status ??
    (entity === "jobs-history" ? "DELIVERED" : undefined)) as
    | JobStatusType
    | undefined;
}

async function writeJobWithCustomer(
  db: DbClient,
  matcher: CustomerImportMatcher,
  decision: CustomerDecision,
  row: JobImportRow,
  status: JobStatusType,
  userId: string,
  rowNo: number,
  inOuterTransaction = false,
  collector?: ImportLineageCollector
) {
  let writtenRecord: Awaited<
    ReturnType<CustomerImportMatcher["writeDecision"]>
  >;
  let writtenJob:
    | Awaited<ReturnType<typeof createImportedJobInTransaction>>
    | undefined;
  const lineageSink: ImportLineageRecordInput[] = [];
  const writeAll = async (txDb: DbClient) => {
    writtenRecord = await matcher.writeDecision(decision, txDb, true);
    const customerId = writtenRecord?.id;
    if (!customerId) {
      throw new Error("import_customer_resolution_failed");
    }
    writtenJob = await createImportedJobInTransaction(
      txDb as unknown as Prisma.TransactionClient,
      {
        ...row,
        customerId,
        importRowNo: rowNo,
        status,
      },
      userId,
      lineageSink
    );
  };
  if (inOuterTransaction) {
    await withImportRowSavepoint(db, rowNo, () => writeAll(db));
  } else {
    await db.$transaction(async (tx) => {
      await writeAll(tx as unknown as DbClient);
    });
  }
  for (const lineage of lineageSink) {
    collector?.record(lineage);
  }
  matcher.applyDecision(decision, writtenRecord);
  return { customer: writtenRecord, job: writtenJob };
}

function customerRowForJob(row: JobImportRow): CustomerImportRow {
  return {
    email: row.customerEmail,
    name: row.customerName,
    phone: row.customerPhone,
    taxId: row.customerTaxId,
  };
}

function jobImportError(rowNo: number, locale: string): ImportRowError[] {
  const errors: ImportRowError[] = [];
  pushRowError(rowNo, "", "validations.import_error", errors, locale);
  return errors;
}

function jobCustomerPreviousValues(
  decision: CustomerDecision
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

function recordJobCustomerLineage(
  collector: ImportLineageCollector | undefined,
  decision: CustomerDecision,
  customer: NonNullable<
    Awaited<ReturnType<typeof writeJobWithCustomer>>["customer"]
  >,
  rowNo: number,
  previousValues: Record<string, unknown> | undefined
): void {
  if (decision.action === "create") {
    collector?.customerCreated({
      recordId: customer.id,
      rowNo,
      snapshot: {
        address: customer.address,
        email: customer.email,
        invoicingClientCode: customer.invoicingClientCode ?? null,
        lastRemarketingAt: customer.lastRemarketingAt ?? null,
        name: customer.name,
        notes: customer.notes,
        phone: customer.phone,
        taxId: customer.taxId,
        whatsappConsent: customer.whatsappConsent ?? false,
        whatsappConsentAt: customer.whatsappConsentAt ?? null,
      },
    });
    return;
  }
  if (decision.action === "update") {
    collector?.customerUpdated({
      mutationValues: decision.patch ?? {},
      previousValues,
      recordId: customer.id,
      rowNo,
    });
    return;
  }
  if (decision.action === "skip") {
    collector?.customerReused(customer.id);
  }
}

async function writeJobRowWithLineage(
  db: DbClient,
  matcher: CustomerImportMatcher,
  decision: CustomerDecision,
  row: JobImportRow,
  status: JobStatusType,
  userId: string,
  rowNo: number,
  inOuterTransaction: boolean,
  collector: ImportLineageCollector | undefined
): Promise<void> {
  const previousValues = jobCustomerPreviousValues(decision);
  const written = await writeJobWithCustomer(
    db,
    matcher,
    decision,
    row,
    status,
    userId,
    rowNo,
    inOuterTransaction,
    collector
  );
  if (written.customer) {
    recordJobCustomerLineage(
      collector,
      decision,
      written.customer,
      rowNo,
      previousValues
    );
  }
  if (written.job) {
    collector?.jobCreated(
      {
        recordId: written.job.id,
        rowNo,
        snapshot: {
          customerId: written.job.customerId,
          deviceId: written.job.deviceId,
          externalRef: written.job.externalRef,
          jobCode: written.job.jobCode,
          reportedProblem: written.job.reportedProblem,
          status: written.job.status,
        },
      },
      status
    );
  }
}

function recordJobPreWriteOutcome(
  result: ImportPreviewResult,
  item: PreparedJobRow,
  row: JobImportRow,
  refs: RefState,
  matcher: CustomerImportMatcher,
  decision: CustomerDecision,
  targetId: string | undefined,
  entity: "jobs-open" | "jobs-history"
): JobStatusType | undefined {
  if (isDuplicateRef(row, refs)) {
    recordRow(
      result,
      item.rowNo,
      "skip",
      [],
      "import_skip_existing_job",
      previewTargetKey("job", row.jobCode ?? row.externalRef ?? "")
    );
    return;
  }
  if (
    decision.action !== "review" &&
    matcher.hasTrackingPhoneMismatch(decision)
  ) {
    recordRow(
      result,
      item.rowNo,
      "review",
      [],
      "import_review_tracking_phone",
      targetId
    );
    return;
  }
  if (decision.action === "review") {
    recordRow(result, item.rowNo, "review", [], decision.reason, targetId);
    return;
  }
  const status = statusForRow(row, entity);
  if (!status) {
    recordRow(result, item.rowNo, "error", []);
    return;
  }
  return status;
}

async function processPreparedJobRow(
  db: DbClient,
  result: ImportPreviewResult,
  item: PreparedJobRow,
  refs: RefState,
  matcher: CustomerImportMatcher,
  entity: "jobs-open" | "jobs-history",
  locale: string,
  options: ImportOptions,
  write: boolean,
  userId: string,
  inOuterTransaction: boolean,
  collector: ImportLineageCollector | undefined,
  abortOnWriteFailure: boolean
): Promise<void> {
  if (!item.row) {
    recordRow(result, item.rowNo, "error", item.errors);
    return;
  }
  const row = item.row;
  const decision = matcher.decide(customerRowForJob(row), options);
  const targetId = customerDecisionTargetKey(decision);
  const status = recordJobPreWriteOutcome(
    result,
    item,
    row,
    refs,
    matcher,
    decision,
    targetId,
    entity
  );
  if (!status) {
    return;
  }

  try {
    if (write) {
      await writeJobRowWithLineage(
        db,
        matcher,
        decision,
        row,
        status,
        userId,
        item.rowNo,
        inOuterTransaction,
        collector
      );
    } else {
      await matcher.materialize(decision, db, false);
    }
    markRefs(row, refs);
    recordRow(result, item.rowNo, "create", [], undefined, targetId);
  } catch (error) {
    rethrowImportWriteFailure(error, abortOnWriteFailure, item.rowNo);
    recordRow(result, item.rowNo, "error", jobImportError(item.rowNo, locale));
  }
}

export async function processJobRows(
  db: DbClient,
  rows: unknown[],
  entity: "jobs-open" | "jobs-history",
  locale: string,
  options: ImportOptions,
  write: boolean,
  userId: string,
  inOuterTransaction = false,
  collector?: ImportLineageCollector,
  abortOnWriteFailure = inOuterTransaction
): Promise<ImportPreviewResult> {
  const result = emptyPreviewResult();
  result.totalRows = rows.length;
  const prepared = prepareRows(rows, entity, options, locale);
  const validRows = prepared.flatMap((p) => (p.row ? [p.row] : []));
  const existingRefs = await existingJobRefs(db, validRows);
  const refs: RefState = {
    existingExternalRefs: existingRefs.externalRefs,
    existingJobCodes: existingRefs.jobCodes,
    seenExternalRefs: new Set<string>(),
    seenJobCodes: new Set<string>(),
  };
  const matcher = await CustomerImportMatcher.load(db);

  for (const item of prepared) {
    await processPreparedJobRow(
      db,
      result,
      item,
      refs,
      matcher,
      entity,
      locale,
      options,
      write,
      userId,
      inOuterTransaction,
      collector,
      abortOnWriteFailure
    );
  }
  return result;
}
