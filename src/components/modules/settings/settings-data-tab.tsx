import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  CUSTOMER_OVERWRITE_FIELDS,
  type CustomerOverwriteField,
  IMPORT_CHUNK_SIZE,
  type ImportDuplicatePolicy,
  type ImportEntity,
  type ImportOptions,
  type ImportPreviewResult,
  type ImportRowError,
  type ImportSummary,
  JOB_STATUSES,
} from "@shared/schemas/data-io.schema";
import {
  type ChangeEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import InsecureDownloadNote from "@/components/ui/insecure-download-note";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import api, { getErrorMessage } from "@/lib/api";
import {
  IMPORT_PROFILE_LABEL_KEYS,
  importProfilesFor,
  resolveImportProfile,
} from "@/lib/import-profiles";
import {
  type ColumnMapping,
  type ImportedTable,
  ImportFileError,
  mapRowsWithMapping,
  parseCsv,
  readTableFile,
  remapChunkErrors,
  suggestColumnMapping,
  type ValueMapping,
} from "@/lib/import-table";
import {
  type ImportTemplateLanguage,
  importTemplateCsv,
  importTemplateFileName,
  importTemplateXlsxValues,
} from "@/lib/import-templates";
import { useSettingsStore } from "@/stores/settings";
import SettingsDuplicatesSection from "./settings-duplicates-section";

type ExportEntity = "parts" | "repairs" | "jobs";

/** CSV columns that carry numbers — written as real Numbers into XLSX. */
const XLSX_NUMERIC_COLUMNS: Record<ExportEntity, Set<string>> = {
  parts: new Set(["price", "stock", "reorderlevel", "reorder_level"]),
  repairs: new Set(["price", "warrantydays", "warranty_days"]),
  jobs: new Set(["estimatedcost"]),
};

interface MutableRef<T> {
  current: T;
}

function beginBatchPageLoad(
  offset: number,
  loadGeneration: MutableRef<number>,
  firstPagePending: MutableRef<boolean>
): number | null {
  if (offset !== 0) {
    return firstPagePending.current ? null : loadGeneration.current;
  }
  loadGeneration.current += 1;
  firstPagePending.current = true;
  return loadGeneration.current;
}

function finishBatchFirstPage(
  offset: number,
  generation: number,
  loadGeneration: MutableRef<number>,
  firstPagePending: MutableRef<boolean>
) {
  if (offset !== 0 || generation !== loadGeneration.current) {
    return;
  }
  firstPagePending.current = false;
}

function downloadBlob(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

/** Server exports CSV only — for Excel we convert it client-side. */
async function csvToXlsxBlob(
  csv: string,
  sheet: string,
  numericColumns: Set<string>
): Promise<Blob> {
  const { default: writeXlsxFile } = await import("write-excel-file/browser");
  const table = parseCsv(csv);
  const headers = (table[0] ?? []).map((h) => h.trim().toLowerCase());
  const rows = table.map((row, rowIndex) =>
    row.map((value, colIndex) => {
      if (
        rowIndex > 0 &&
        numericColumns.has(headers[colIndex] ?? "") &&
        value !== ""
      ) {
        const n = Number(value);
        if (Number.isFinite(n)) {
          return { type: Number, value: n };
        }
      }
      return { type: String, value };
    })
  );
  return writeXlsxFile(rows, { sheet }).toBlob();
}

/** Templates are generated locally: no example data ever leaves the browser. */
async function importTemplateXlsxBlob(
  entity: ImportEntity,
  language: ImportTemplateLanguage
): Promise<Blob> {
  const { default: writeXlsxFile } = await import("write-excel-file/browser");
  const rows = importTemplateXlsxValues(entity, language).map((row) =>
    row.map((value) =>
      typeof value === "number"
        ? { type: Number, value }
        : { type: String, value }
    )
  );
  return writeXlsxFile(rows, { sheet: entity.slice(0, 31) }).toBlob();
}

const TRAILING_SLASHES = /\/+$/;

const EXPORT_LABELS: Record<ExportEntity, string> = {
  parts: "data_io.parts",
  repairs: "data_io.repairs",
  jobs: "data_io.jobs",
};

const IMPORT_LABELS: Record<ImportEntity, string> = {
  customers: "data_io.customers",
  parts: "data_io.parts",
  repairs: "data_io.repairs",
  "jobs-open": "data_io.jobs_open",
  "jobs-history": "data_io.jobs_history",
};

const IMPORT_FIELD_KEYS: Record<ImportEntity, string[]> = {
  customers: ["name", "phone", "email", "taxId", "address", "notes"],
  parts: [
    "externalRef",
    "name",
    "category",
    "price",
    "stock",
    "reorderLevel",
    "supplier",
    "active",
  ],
  repairs: ["name", "category", "price", "warrantyDays", "active"],
  "jobs-open": [
    "jobCode",
    "externalRef",
    "customerName",
    "customerPhone",
    "customerEmail",
    "customerTaxId",
    "deviceBrand",
    "deviceModel",
    "problem",
    "status",
    "createdAt",
    "deliveredAt",
  ],
  "jobs-history": [
    "jobCode",
    "externalRef",
    "customerName",
    "customerPhone",
    "customerEmail",
    "customerTaxId",
    "deviceBrand",
    "deviceModel",
    "problem",
    "status",
    "createdAt",
    "deliveredAt",
  ],
};

interface SavedColumnMapping {
  id: string;
  mapping: ColumnMapping;
  name: string;
  valueMapping?: ValueMapping | null;
}

interface MappingDraft {
  columnMapping: ColumnMapping;
  fileHash: string;
  fileName: string;
  table: ImportedTable;
  valueMapping: ValueMapping;
}

function ExportCard({ entity }: { entity: ExportEntity }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const label = t(EXPORT_LABELS[entity]);

  const doExport = async (format: "csv" | "xlsx") => {
    setBusy(true);
    try {
      const res = await api.get(`/export/${entity}.csv`, {
        responseType: "text",
      });
      const csv = String(res.data);
      if (format === "csv") {
        downloadBlob(
          `${entity}-export.csv`,
          new Blob([csv], { type: "text/csv; charset=utf-8" })
        );
      } else {
        const blob = await csvToXlsxBlob(
          csv,
          entity,
          XLSX_NUMERIC_COLUMNS[entity]
        );
        downloadBlob(`${entity}-export.xlsx`, blob);
      }
    } catch {
      toast.error(t("data_io.export_failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl bg-surface-container-lowest p-5">
      <p className="font-bold text-on-surface text-sm">{label}</p>
      <p className="mt-1 text-on-surface-variant text-xs">
        {t("data_io.export_desc")}
      </p>
      <div className="mt-4 flex items-start gap-2">
        <Button
          disabled={busy}
          icon="download"
          onClick={() => doExport("csv")}
          size="sm"
          type="button"
          variant="secondary"
        >
          CSV
        </Button>
        <div className="flex flex-col gap-1">
          <Button
            disabled={busy}
            icon="download"
            onClick={() => doExport("xlsx")}
            size="sm"
            type="button"
            variant="secondary"
          >
            Excel
          </Button>
          <InsecureDownloadNote className="max-w-56" />
        </div>
      </div>
    </div>
  );
}

function ImportTemplatesCard({ entity }: { entity: ImportEntity }) {
  const { t } = useTranslation();
  const [language, setLanguage] = useState<ImportTemplateLanguage>("pt");

  const downloadTemplate = async (format: "csv" | "xlsx") => {
    try {
      const fileName = importTemplateFileName(entity, language, format);
      if (format === "csv") {
        downloadBlob(
          fileName,
          new Blob([importTemplateCsv(entity, language)], {
            type: "text/csv; charset=utf-8",
          })
        );
        return;
      }
      downloadBlob(fileName, await importTemplateXlsxBlob(entity, language));
    } catch {
      toast.error(t("data_io.template_download_failed"));
    }
  };

  return (
    <div className="mt-4 rounded-lg border border-outline-variant p-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-40 flex-1">
          <p className="font-medium text-on-surface text-xs">
            {t("data_io.templates_title")}
          </p>
          <p className="mt-1 text-on-surface-variant text-xs">
            {t("data_io.templates_desc")}
          </p>
        </div>
        <Select
          aria-label={t("data_io.template_language")}
          className="w-36"
          onChange={(e) =>
            setLanguage(e.target.value as ImportTemplateLanguage)
          }
          value={language}
        >
          <option value="pt">Português</option>
          <option value="es">Español</option>
          <option value="en">English</option>
        </Select>
        <div className="flex gap-2">
          <Button
            icon="download"
            onClick={() => downloadTemplate("csv")}
            size="sm"
            type="button"
            variant="secondary"
          >
            CSV
          </Button>
          <Button
            icon="download"
            onClick={() => downloadTemplate("xlsx")}
            size="sm"
            type="button"
            variant="secondary"
          >
            XLSX
          </Button>
        </div>
      </div>
    </div>
  );
}

/** One row per import error: sheet row number, field and the message. */
function errorsToCsv(errors: ImportRowError[]): string {
  const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = ["row;field;error"];
  for (const e of errors) {
    lines.push([e.row, e.field, e.message].map(esc).join(";"));
  }
  return `﻿${lines.join("\r\n")}`;
}

/** Row number and reason for rows the duplicate policy held for review. */
function reviewRowsToCsv(rows: ImportPreviewResult["rows"]): string {
  const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = ["row;reason"];
  for (const row of rows) {
    if (row.action === "review") {
      lines.push([row.row, row.reason ?? ""].map(esc).join(";"));
    }
  }
  return `﻿${lines.join("\r\n")}`;
}

function randomPreviewId(): string {
  if (typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] % 16) + 64;
  bytes[8] = (bytes[8] % 64) + 128;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface PreviewState {
  fileName: string;
  lines: number[];
  previewId: string;
  previewToken: string;
  result: ImportPreviewResult;
  rowsData: Record<string, unknown>[];
}

const IMPORT_ACTION_LABELS: Record<string, string> = {
  create: "data_io.action_create",
  update: "data_io.action_update",
  skip: "data_io.action_skip",
  review: "data_io.action_review",
  error: "data_io.action_error",
};

function errorRowCount(errors: ImportRowError[]): number {
  return new Set(errors.map((error) => error.row)).size;
}

export function physicalImportErrorRow(
  details: unknown,
  lines: number[] | undefined
): number | undefined {
  if (typeof details !== "object" || details === null) {
    return;
  }
  const row = (details as { row?: unknown }).row;
  if (typeof row !== "number" || !Number.isInteger(row) || row < 2) {
    return;
  }
  return lines?.[row - 2] ?? row;
}

function remapPreviewRow(
  row: ImportPreviewResult["rows"][number],
  lines: number[]
): ImportPreviewResult["rows"][number] {
  return {
    ...row,
    errors: remapChunkErrors(row.errors, lines),
    row: lines[row.row - 2] ?? row.row,
  };
}

function remapPreview(
  result: ImportPreviewResult,
  lines: number[]
): ImportPreviewResult {
  return {
    ...result,
    errors: remapChunkErrors(result.errors, lines),
    rows: result.rows.map((row) => remapPreviewRow(row, lines)),
  };
}

function rowStatusText(
  row: ImportPreviewResult["rows"][number],
  t: (key: string) => string
): string {
  if (row.errors.length > 0) {
    return row.errors
      .map((error) =>
        error.field ? `${error.field}: ${error.message}` : error.message
      )
      .join("; ");
  }
  if (row.reason) {
    return t(`data_io.${row.reason}`);
  }
  return "—";
}

function deletePreviewSession(entity: ImportEntity, previewId: string) {
  api.delete(`/import/${entity}/preview/${previewId}`).catch(() => {
    // A cancellation is best-effort cleanup; the server-side TTL is the backstop.
  });
}

async function uploadPreviewChunks(
  entity: ImportEntity,
  rows: Record<string, unknown>[],
  options: ImportOptions,
  fileMetadata: { fileHash: string; fileName: string }
): Promise<{
  previewId: string;
  previewToken: string;
  result: ImportPreviewResult;
}> {
  const previewId = randomPreviewId();
  try {
    const totalChunks = Math.ceil(rows.length / IMPORT_CHUNK_SIZE);
    let finalResult: ImportPreviewResult | undefined;
    let previewToken: string | undefined;
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
      const start = chunkIndex * IMPORT_CHUNK_SIZE;
      const chunk = rows.slice(start, start + IMPORT_CHUNK_SIZE);
      const res = await api.post(`/import/${entity}/preview`, {
        chunkIndex,
        fileHash: fileMetadata.fileHash,
        fileName: fileMetadata.fileName,
        options,
        previewId,
        rows: chunk,
        totalChunks,
      });
      const body = res.data as {
        complete: boolean;
        previewToken?: string;
        result?: ImportPreviewResult;
      };
      if (body.complete && body.result) {
        finalResult = body.result;
        previewToken = body.previewToken;
      }
    }
    if (!(finalResult && previewToken)) {
      throw new Error("preview_incomplete");
    }
    return { previewId, previewToken, result: finalResult };
  } catch (error) {
    deletePreviewSession(entity, previewId);
    throw error;
  }
}

function MappingActionButtons({
  busy,
  entity,
  hasStatuses,
  mappingStage,
  setMappingStage,
  startPreview,
  t,
}: {
  busy: boolean;
  entity: ImportEntity;
  hasStatuses: boolean;
  mappingStage: "columns" | "values";
  setMappingStage: (stage: "columns" | "values") => void;
  startPreview: () => void;
  t: (key: string) => string;
}) {
  const previewButton = (
    <Button
      icon="table"
      loading={busy}
      onClick={startPreview}
      size="sm"
      type="button"
    >
      {t("data_io.preview_import")}
    </Button>
  );
  if (!(entity.startsWith("jobs-") && hasStatuses)) {
    return previewButton;
  }
  if (mappingStage === "columns") {
    return (
      <Button
        disabled={busy}
        onClick={() => setMappingStage("values")}
        size="sm"
        type="button"
      >
        {t("data_io.mapping_next")}
      </Button>
    );
  }
  return (
    <>
      <Button
        disabled={busy}
        onClick={() => setMappingStage("columns")}
        size="sm"
        type="button"
        variant="secondary"
      >
        {t("data_io.mapping_back")}
      </Button>
      {previewButton}
    </>
  );
}

function ImportCard({
  busy,
  entity,
  setBusy,
}: {
  busy: boolean;
  entity: ImportEntity;
  setBusy: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  const fileRef = useRef<HTMLInputElement>(null);
  const [duplicatePolicy, setDuplicatePolicy] =
    useState<ImportDuplicatePolicy>("review");
  const [historyDelivered, setHistoryDelivered] = useState(false);
  const [lastErrors, setLastErrors] = useState<ImportRowError[]>([]);
  const [lastReviewRows, setLastReviewRows] = useState<
    ImportPreviewResult["rows"]
  >([]);
  const [lastReconciliation, setLastReconciliation] = useState<
    ImportSummary["reconciliation"] | undefined
  >();
  const [overwriteFields, setOverwriteFields] = useState<
    CustomerOverwriteField[]
  >([]);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [mappingDraft, setMappingDraft] = useState<MappingDraft | null>(null);
  const [mappingStage, setMappingStage] = useState<"columns" | "values">(
    "columns"
  );
  const [savedMappings, setSavedMappings] = useState<SavedColumnMapping[]>([]);
  const [mappingName, setMappingName] = useState("");
  const label = t(IMPORT_LABELS[entity]);
  const usesCustomerDuplicates =
    entity === "customers" || entity.startsWith("jobs-");
  const previewRef = useRef<PreviewState | null>(null);

  useEffect(() => {
    previewRef.current = preview;
  }, [preview]);

  useEffect(
    () => () => {
      const current = previewRef.current;
      if (current) {
        deletePreviewSession(entity, current.previewId);
      }
    },
    [entity]
  );

  useEffect(() => {
    let cancelled = false;
    api
      .get("/import/mappings", { params: { entity } })
      .then((res) => {
        if (!cancelled) {
          setSavedMappings(res.data as SavedColumnMapping[]);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSavedMappings([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [entity]);

  const forgetPreview = () => {
    const current = previewRef.current;
    if (current) {
      deletePreviewSession(entity, current.previewId);
    }
    previewRef.current = null;
    setPreview(null);
  };

  const invalidatePreview = () => {
    if (previewRef.current) {
      forgetPreview();
    }
  };

  const changeDuplicatePolicy = (policy: ImportDuplicatePolicy) => {
    invalidatePreview();
    setDuplicatePolicy(policy);
  };

  const changeHistoryDelivered = (checked: boolean) => {
    invalidatePreview();
    setHistoryDelivered(checked);
  };

  const toggleOverwrite = (field: CustomerOverwriteField) => {
    invalidatePreview();
    setOverwriteFields((current) =>
      current.includes(field)
        ? current.filter((item) => item !== field)
        : [...current, field]
    );
  };

  const importOptions = (): ImportOptions => {
    const options: ImportOptions = { duplicatePolicy };
    if (duplicatePolicy === "update" && overwriteFields.length > 0) {
      options.overwriteFields = overwriteFields;
    }
    if (entity === "jobs-history") {
      options.historyDelivered = historyDelivered;
    }
    return options;
  };

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || busy) {
      return;
    }
    setBusy(true);
    setLastErrors([]);
    setLastReviewRows([]);
    setLastReconciliation(undefined);
    forgetPreview();
    try {
      const table = await readTableFile(file);
      if (table.rows.length === 0) {
        toast.error(t("data_io.empty_file"));
        return;
      }
      const fileHash = bytesToHex(
        sha256(new Uint8Array(await file.arrayBuffer()))
      );
      setMappingStage("columns");
      setMappingDraft({
        columnMapping: suggestColumnMapping(entity, table.columns),
        fileHash,
        fileName: file.name,
        table,
        valueMapping: {},
      });
      toast.success(t("data_io.mapping_ready"));
    } catch (err) {
      toast.error(
        t(err instanceof ImportFileError ? err.key : "data_io.preview_failed")
      );
    } finally {
      setBusy(false);
    }
  };

  const distinctStatuses = (): string[] => {
    if (!(mappingDraft && entity.startsWith("jobs-"))) {
      return [];
    }
    const statusColumn = mappingDraft.columnMapping.status;
    if (!statusColumn) {
      return [];
    }
    return Array.from(
      new Set(
        mappingDraft.table.rows
          .map((row) => row[statusColumn])
          .filter((value): value is string => Boolean(value))
      )
    ).slice(0, 100);
  };

  const startPreview = async () => {
    if (!mappingDraft || busy) {
      return;
    }
    setBusy(true);
    try {
      const rows = mapRowsWithMapping(
        mappingDraft.table.rows,
        mappingDraft.columnMapping,
        mappingDraft.valueMapping
      );
      const uploaded = await uploadPreviewChunks(
        entity,
        rows,
        importOptions(),
        {
          fileHash: mappingDraft.fileHash,
          fileName: mappingDraft.fileName,
        }
      );
      setPreview({
        fileName: mappingDraft.fileName,
        lines: mappingDraft.table.lines,
        previewId: uploaded.previewId,
        previewToken: uploaded.previewToken,
        result: remapPreview(uploaded.result, mappingDraft.table.lines),
        rowsData: rows,
      });
      setMappingDraft(null);
      toast.success(t("data_io.preview_ready"));
    } catch (err) {
      toast.error(
        t(err instanceof ImportFileError ? err.key : "data_io.preview_failed")
      );
    } finally {
      setBusy(false);
    }
  };

  const saveMapping = async () => {
    if (!(mappingDraft && mappingName.trim())) {
      return;
    }
    try {
      await api.post("/import/mappings", {
        entity,
        mapping: Object.fromEntries(
          Object.entries(mappingDraft.columnMapping).filter(([, column]) =>
            Boolean(column)
          )
        ),
        name: mappingName.trim(),
        valueMapping:
          Object.keys(mappingDraft.valueMapping).length > 0
            ? mappingDraft.valueMapping
            : undefined,
      });
      toast.success(t("data_io.mapping_saved"));
      const res = await api.get("/import/mappings", { params: { entity } });
      setSavedMappings(res.data as SavedColumnMapping[]);
    } catch {
      toast.error(t("data_io.mapping_save_failed"));
    }
  };

  const applySavedMapping = (id: string) => {
    const saved = savedMappings.find((item) => item.id === id);
    if (!saved) {
      return;
    }
    setMappingDraft((current) =>
      current
        ? {
            ...current,
            columnMapping: { ...saved.mapping },
            valueMapping: { ...(saved.valueMapping ?? {}) },
          }
        : current
    );
  };

  const applyProfile = (id: string) => {
    const profile = importProfilesFor(entity).find((item) => item.id === id);
    if (!profile) {
      return;
    }
    setMappingDraft((current) =>
      current
        ? {
            ...current,
            columnMapping: resolveImportProfile(profile, current.table.columns),
            valueMapping: {},
          }
        : current
    );
  };

  const handleConfirmedSummary = (
    summary: ImportSummary,
    confirmedPreview: PreviewState
  ) => {
    const errors = remapChunkErrors(summary.errors, confirmedPreview.lines);
    const resultRows = (
      summary as ImportSummary & {
        rows?: ImportPreviewResult["rows"];
      }
    ).rows;
    setLastErrors(errors);
    setLastReconciliation(
      summary.reconciliation
        ? {
            ...summary.reconciliation,
            sampleRowNumbers: summary.reconciliation.sampleRowNumbers,
          }
        : undefined
    );
    setLastReviewRows(
      (resultRows ?? [])
        .filter((row) => row.action === "review")
        .map((row) => remapPreviewRow(row, confirmedPreview.lines))
    );
    forgetPreview();
    toast.success(
      t("data_io.import_done", {
        created: summary.created,
        updated: summary.updated,
      })
    );
    const errorRows = errorRowCount(errors);
    if (errorRows > 0) {
      toast.warning(
        t("data_io.import_errors", {
          count: errorRows,
          first: `${errors[0]?.row ?? ""}: ${errors[0]?.message ?? ""}`,
        })
      );
    }
    if (summary.review > 0) {
      toast.warning(t("data_io.import_reviews", { count: summary.review }));
    }
  };

  const handleConfirmError = (err: unknown) => {
    const apiError =
      typeof err === "object" && err !== null
        ? (err as { code?: unknown; message?: unknown })
        : {};
    if (apiError.code === "IMPORT_WRITE_FAILED") {
      const row = physicalImportErrorRow(
        (apiError as { details?: unknown }).details,
        preview?.lines
      );
      forgetPreview();
      let message = t("data_io.import_failed");
      if (row) {
        message = t("errors.import_write_failed", { row });
      } else if (typeof apiError.message === "string") {
        message = apiError.message;
      }
      toast.error(message);
      return;
    }
    if (apiError.code === "IMPORT_PREVIEW_STALE") {
      forgetPreview();
      toast.error(
        typeof apiError.message === "string"
          ? apiError.message
          : t("data_io.import_failed")
      );
      return;
    }
    toast.error(t("data_io.import_failed"));
  };

  const confirmImport = async () => {
    if (!preview || busy) {
      return;
    }
    setBusy(true);
    try {
      const res = await api.post(`/import/${entity}`, {
        lines: preview.lines,
        previewId: preview.previewId,
        previewToken: preview.previewToken,
      });
      handleConfirmedSummary(res.data as ImportSummary, preview);
      window.dispatchEvent(new Event(IMPORT_BATCHES_REFRESH_EVENT));
    } catch (err) {
      handleConfirmError(err);
    } finally {
      setBusy(false);
    }
  };

  const downloadErrors = () => {
    downloadBlob(
      `${entity}-import-errors.csv`,
      new Blob([errorsToCsv(lastErrors)], {
        type: "text/csv; charset=utf-8",
      })
    );
  };

  const downloadConfirmedReviewRows = () => {
    downloadBlob(
      `${entity}-review-rows.csv`,
      new Blob(
        [
          reviewRowsToCsv(
            lastReviewRows.map((row) => ({
              ...row,
              reason: row.reason ? t(`data_io.${row.reason}`) : undefined,
            }))
          ),
        ],
        { type: "text/csv; charset=utf-8" }
      )
    );
  };

  const downloadPreviewErrors = () => {
    if (!preview) {
      return;
    }
    downloadBlob(
      `${entity}-preview-errors.csv`,
      new Blob([errorsToCsv(preview.result.errors)], {
        type: "text/csv; charset=utf-8",
      })
    );
  };

  const downloadReviewRows = () => {
    if (!preview) {
      return;
    }
    downloadBlob(
      `${entity}-review-rows.csv`,
      new Blob(
        [
          reviewRowsToCsv(
            preview.result.rows.map((row) => ({
              ...row,
              reason: row.reason ? t(`data_io.${row.reason}`) : undefined,
            }))
          ),
        ],
        {
          type: "text/csv; charset=utf-8",
        }
      )
    );
  };

  const previewErrorRows = preview ? errorRowCount(preview.result.errors) : 0;

  return (
    <div className="rounded-xl bg-surface-container-lowest p-5">
      <p className="font-bold text-on-surface text-sm">{label}</p>
      <p className="mt-1 text-on-surface-variant text-xs">
        {t("data_io.import_desc")}
      </p>

      <ImportTemplatesCard entity={entity} />

      {usesCustomerDuplicates && (
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <Field label={t("data_io.duplicate_policy")}>
            <Select
              disabled={busy}
              onChange={(e) =>
                changeDuplicatePolicy(e.target.value as ImportDuplicatePolicy)
              }
              value={duplicatePolicy}
            >
              <option value="review">{t("data_io.policy_review")}</option>
              <option value="update">{t("data_io.policy_update")}</option>
              <option value="ignore">{t("data_io.policy_ignore")}</option>
            </Select>
          </Field>
          <p className="self-end text-on-surface-variant text-xs">
            {t(`data_io.policy_${duplicatePolicy}_desc`)}
          </p>
        </div>
      )}

      {entity === "customers" &&
        duplicatePolicy === "update" &&
        usesCustomerDuplicates && (
          <div className="mt-3">
            <p className="mb-1 font-medium text-on-surface text-xs">
              {t("data_io.overwrite_fields")}
            </p>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {CUSTOMER_OVERWRITE_FIELDS.map((field) => (
                <Label
                  className="flex items-center gap-1 text-on-surface text-xs"
                  htmlFor={`overwrite-${field}`}
                  key={field}
                >
                  <Checkbox
                    checked={overwriteFields.includes(field)}
                    disabled={busy}
                    id={`overwrite-${field}`}
                    onChange={() => toggleOverwrite(field)}
                  />
                  <span>{t(`data_io.field_${field}`)}</span>
                </Label>
              ))}
            </div>
          </div>
        )}

      {entity === "jobs-history" && (
        <Label
          className="mt-4 flex items-start gap-1 text-on-surface text-xs"
          htmlFor="history-delivered"
        >
          <Checkbox
            checked={historyDelivered}
            disabled={busy}
            id="history-delivered"
            onChange={(e) => changeHistoryDelivered(e.target.checked)}
          />
          <span className="pt-3">{t("data_io.history_delivered_confirm")}</span>
        </Label>
      )}

      {mappingDraft && (
        <div className="mt-4 rounded-lg border border-outline-variant p-4">
          <p className="font-medium text-on-surface text-xs">
            {t("data_io.mapping_title", { file: mappingDraft.fileName })}
          </p>
          <p className="mt-1 text-on-surface-variant text-xs">
            {t("data_io.mapping_desc")}
          </p>

          <div className="mt-3 max-w-sm">
            <Select
              aria-label={t("data_io.profiles_label")}
              disabled={busy}
              onChange={(e) => applyProfile(e.target.value)}
              value=""
            >
              <option disabled value="">
                {t("data_io.profiles_label")}
              </option>
              {importProfilesFor(entity).map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {t(IMPORT_PROFILE_LABEL_KEYS[profile.id])}
                </option>
              ))}
            </Select>
          </div>

          {savedMappings.length > 0 && (
            <div className="mt-3 max-w-sm">
              <Select
                aria-label={t("data_io.saved_mappings")}
                disabled={busy}
                onChange={(e) => applySavedMapping(e.target.value)}
                value=""
              >
                <option disabled value="">
                  {t("data_io.saved_mappings")}
                </option>
                {savedMappings.map((saved) => (
                  <option key={saved.id} value={saved.id}>
                    {saved.name}
                  </option>
                ))}
              </Select>
            </div>
          )}

          {mappingStage === "columns" && (
            <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {IMPORT_FIELD_KEYS[entity].map((fieldKey) => (
                <div key={fieldKey}>
                  <p className="mb-1 text-on-surface-variant text-xs">
                    {t(`data_io.import_field_${fieldKey}`, {
                      defaultValue: fieldKey,
                    })}
                  </p>
                  <Select
                    aria-label={t(`data_io.import_field_${fieldKey}`, {
                      defaultValue: fieldKey,
                    })}
                    disabled={busy}
                    onChange={(e) =>
                      setMappingDraft((current) =>
                        current
                          ? {
                              ...current,
                              columnMapping: {
                                ...current.columnMapping,
                                [fieldKey]: e.target.value,
                              },
                            }
                          : current
                      )
                    }
                    value={mappingDraft.columnMapping[fieldKey] ?? ""}
                  >
                    <option value="">{t("data_io.column_not_imported")}</option>
                    {mappingDraft.table.columns.map((column) => (
                      <option key={column.key} value={column.key}>
                        {column.label}
                      </option>
                    ))}
                  </Select>
                </div>
              ))}
            </div>
          )}

          {mappingStage === "values" &&
            entity.startsWith("jobs-") &&
            distinctStatuses().length > 0 && (
              <div className="mt-4 rounded-md bg-surface-container p-3">
                <p className="font-medium text-on-surface text-xs">
                  {t("data_io.value_mapping_title")}
                </p>
                <p className="mt-1 text-on-surface-variant text-xs">
                  {t("data_io.value_mapping_desc")}
                </p>
                <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {distinctStatuses().map((source) => (
                    <div key={source}>
                      <p className="mb-1 truncate text-on-surface-variant text-xs">
                        {source}
                      </p>
                      <Select
                        aria-label={source}
                        disabled={busy}
                        onChange={(e) =>
                          setMappingDraft((current) =>
                            current
                              ? {
                                  ...current,
                                  valueMapping: {
                                    ...current.valueMapping,
                                    [source]: e.target.value,
                                  },
                                }
                              : current
                          )
                        }
                        value={mappingDraft.valueMapping[source] ?? source}
                      >
                        <option value={source}>
                          {t("data_io.value_keep_raw")}
                        </option>
                        {JOB_STATUSES.map((status) => (
                          <option key={status} value={status}>
                            {status}
                          </option>
                        ))}
                      </Select>
                    </div>
                  ))}
                </div>
              </div>
            )}

          <div className="mt-4 flex flex-wrap items-end gap-2">
            <div className="w-48">
              <Input
                aria-label={t("data_io.mapping_name")}
                onChange={(e) => setMappingName(e.target.value)}
                placeholder={t("data_io.mapping_name")}
                value={mappingName}
              />
            </div>
            <Button
              disabled={busy || !mappingName.trim()}
              onClick={saveMapping}
              size="sm"
              type="button"
              variant="secondary"
            >
              {t("data_io.save_mapping")}
            </Button>
            <MappingActionButtons
              busy={busy}
              entity={entity}
              hasStatuses={distinctStatuses().length > 0}
              mappingStage={mappingStage}
              setMappingStage={setMappingStage}
              startPreview={startPreview}
              t={t}
            />
            <Button
              disabled={busy}
              onClick={() => setMappingDraft(null)}
              size="sm"
              type="button"
              variant="secondary"
            >
              {t("cancel")}
            </Button>
          </div>
        </div>
      )}

      <Input
        accept=".csv,.tsv,.xlsx,.xls"
        className="hidden"
        onChange={onFile}
        ref={fileRef}
        type="file"
      />
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button
          icon="upload"
          loading={busy}
          onClick={() => fileRef.current?.click()}
          size="sm"
          type="button"
          variant="secondary"
        >
          {t("data_io.pick_file")}
        </Button>
        {lastErrors.length > 0 && (
          <Button
            icon="download"
            onClick={downloadErrors}
            size="sm"
            type="button"
            variant="secondary"
          >
            {t("data_io.download_errors", { count: lastErrors.length })}
          </Button>
        )}
        {lastReviewRows.length > 0 && (
          <Button
            icon="download"
            onClick={downloadConfirmedReviewRows}
            size="sm"
            type="button"
            variant="secondary"
          >
            {t("data_io.download_review", { count: lastReviewRows.length })}
          </Button>
        )}
      </div>

      {lastReconciliation && (
        <div className="mt-4 rounded-lg border border-outline-variant p-4">
          <p className="font-medium text-on-surface text-xs">
            {t("data_io.reconciliation_title")}
          </p>
          <div className="mt-2 grid gap-2 text-on-surface-variant text-xs sm:grid-cols-2 lg:grid-cols-3">
            <span>
              {t("data_io.recon_rows_read", {
                count: lastReconciliation.rowsRead,
              })}
            </span>
            <span>
              {t("data_io.recon_customers", {
                created: lastReconciliation.customersCreated,
                reused: lastReconciliation.customersReused,
              })}
            </span>
            <span>
              {t("data_io.recon_stock_units", {
                count: lastReconciliation.totalStockUnits,
              })}
            </span>
            <span>
              {t("data_io.recon_error_rows", {
                count: lastReconciliation.errorRows,
              })}
            </span>
            <span>
              {t("data_io.recon_skipped", {
                count: lastReconciliation.skipped,
              })}
            </span>
            <span>
              {t("data_io.recon_sample_rows", {
                rows: lastReconciliation.sampleRowNumbers.join(", "),
              })}
            </span>
          </div>
          {Object.keys(lastReconciliation.openJobsByStatus).length > 0 && (
            <p className="mt-2 text-on-surface-variant text-xs">
              {Object.entries(lastReconciliation.openJobsByStatus)
                .map(([status, count]) => `${status}: ${count}`)
                .join(" · ")}
            </p>
          )}
        </div>
      )}

      {preview && (
        <div className="mt-5 rounded-lg border border-outline-variant p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="font-bold text-on-surface text-sm">
                {t("data_io.preview_title")}
              </p>
              <p className="mt-1 text-on-surface-variant text-xs">
                {preview.fileName}
              </p>
            </div>
            <div className="flex gap-2">
              {preview.result.review > 0 && (
                <Button
                  icon="download"
                  onClick={downloadReviewRows}
                  size="sm"
                  type="button"
                  variant="secondary"
                >
                  {t("data_io.download_review", {
                    count: preview.result.review,
                  })}
                </Button>
              )}
              {preview.result.errors.length > 0 && (
                <Button
                  icon="download"
                  onClick={downloadPreviewErrors}
                  size="sm"
                  type="button"
                  variant="secondary"
                >
                  {t("data_io.download_errors", {
                    count: preview.result.errors.length,
                  })}
                </Button>
              )}
              <Button
                disabled={busy}
                onClick={forgetPreview}
                size="sm"
                type="button"
                variant="secondary"
              >
                {t("cancel")}
              </Button>
              <Button
                disabled={
                  busy || preview.result.created + preview.result.updated === 0
                }
                icon="check"
                loading={busy}
                onClick={confirmImport}
                size="sm"
                type="button"
              >
                {t("data_io.confirm_import")}
              </Button>
            </div>
          </div>

          <div className="mt-4 grid gap-2 text-xs sm:grid-cols-5">
            <span>
              {t("data_io.summary_create", { count: preview.result.created })}
            </span>
            <span>
              {t("data_io.summary_update", { count: preview.result.updated })}
            </span>
            <span>
              {t("data_io.summary_skip", { count: preview.result.skipped })}
            </span>
            <span>
              {t("data_io.summary_review", { count: preview.result.review })}
            </span>
            <span>
              {t("data_io.summary_error", { count: previewErrorRows })}
            </span>
          </div>

          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[620px] text-left text-xs">
              <thead className="text-on-surface-variant">
                <tr>
                  <th className="py-2 pe-3">{t("data_io.row")}</th>
                  <th className="py-2 pe-3">{t("data_io.action")}</th>
                  <th className="py-2 pe-3">{t("data_io.preview_data")}</th>
                  <th className="py-2">{t("data_io.row_status")}</th>
                </tr>
              </thead>
              <tbody>
                {preview.result.rows.slice(0, 20).map((row, index) => {
                  const data = preview.rowsData[index] ?? {};
                  const sample = Object.entries(data)
                    .slice(0, 4)
                    .map(([key, value]) => `${key}: ${String(value)}`)
                    .join(" · ");
                  return (
                    <tr
                      className="border-outline-variant border-t"
                      key={row.row}
                    >
                      <td className="py-2 pe-3 align-top">{row.row}</td>
                      <td className="py-2 pe-3 align-top">
                        {t(IMPORT_ACTION_LABELS[row.action])}
                      </td>
                      <td className="max-w-72 truncate py-2 pe-3 align-top">
                        {sample}
                      </td>
                      <td className="py-2 align-top">
                        {rowStatusText(row, t)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-on-surface-variant text-xs">
            {t("data_io.preview_note")}
          </p>
        </div>
      )}
    </div>
  );
}

function EmbedCard() {
  const { t } = useTranslation();
  const shopSettings = useSettingsStore((s) => s.shopSettings);
  const fetchShopSettings = useSettingsStore((s) => s.fetchShopSettings);
  const saveShopSettings = useSettingsStore((s) => s.saveShopSettings);
  const [copied, setCopied] = useState(false);
  const [origins, setOrigins] = useState<string | null>(null);
  const [savingOrigins, setSavingOrigins] = useState(false);

  useEffect(() => {
    if (!shopSettings) {
      fetchShopSettings();
    }
  }, [shopSettings, fetchShopSettings]);

  // The widget URL must be the shop's PUBLIC address — window.location is
  // wherever staff happen to be (LAN IP, tunnel), which won't resolve for
  // website visitors.
  const baseUrl = (
    shopSettings?.trackingBaseUrl?.replace(TRAILING_SLASHES, "") ||
    window.location.origin
  ).trim();
  const snippet = `<iframe
  src="${baseUrl}/embed/pre-check"
  style="width:100%;max-width:560px;height:720px;border:0;border-radius:12px"
  title="OficinaOS"></iframe>`;
  const isHttps = baseUrl.startsWith("https://");

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error(t("data_io.copy_failed"));
    }
  };

  const saveOrigins = async () => {
    if (origins === null || savingOrigins || !shopSettings) {
      return;
    }
    setSavingOrigins(true);
    try {
      await saveShopSettings({
        shopName: shopSettings.shopName,
        embedAllowedOrigins: origins,
      });
      toast.success(t("data_io.embed_origins_saved"));
    } catch {
      toast.error(t("data_io.embed_origins_failed"));
    } finally {
      setSavingOrigins(false);
    }
  };

  return (
    <div className="rounded-xl bg-surface-container-lowest p-5 sm:col-span-2">
      <div className="flex items-center justify-between">
        <p className="font-bold text-on-surface text-sm">
          {t("data_io.embed_title")}
        </p>
        <Button
          icon={copied ? "check" : "content_copy"}
          onClick={copy}
          size="sm"
          type="button"
          variant="secondary"
        >
          {copied ? t("data_io.copied") : t("data_io.copy")}
        </Button>
      </div>
      <p className="mt-1 text-on-surface-variant text-xs">
        {t("data_io.embed_desc")}
      </p>
      {!isHttps && (
        <p className="mt-2 flex items-start gap-1.5 text-warning text-xs">
          <Icon className="shrink-0" name="warning" size="sm" />
          <span>{t("data_io.embed_https_warn")}</span>
        </p>
      )}
      <Textarea
        className="mt-3 font-mono text-xs"
        readOnly
        rows={5}
        value={snippet}
      />
      <Field label={t("data_io.embed_origins_label")}>
        <Textarea
          className="font-mono text-xs"
          onChange={(e) => setOrigins(e.target.value)}
          placeholder="https://a-sua-loja.pt"
          rows={2}
          value={origins ?? shopSettings?.embedAllowedOrigins ?? ""}
        />
      </Field>
      <p className="mt-1 text-on-surface-variant text-xs">
        {t("data_io.embed_origins_hint")}
      </p>
      <div className="mt-2 flex justify-end">
        <Button
          disabled={origins === null}
          loading={savingOrigins}
          onClick={saveOrigins}
          size="sm"
          type="button"
          variant="secondary"
        >
          {t("save")}
        </Button>
      </div>
    </div>
  );
}

interface ImportBatchListItem {
  createdAt: string;
  createdCount: number;
  entity: ImportEntity;
  errorCount: number;
  fileName: string;
  id: string;
  reconciliation?: ImportSummary["reconciliation"];
  reviewCount: number;
  skippedCount: number;
  status: string;
  totalRows: number;
  undoneAt?: string | null;
  updatedCount: number;
}

function ImportBatchesCard() {
  const { t } = useTranslation();
  const [batches, setBatches] = useState<ImportBatchListItem[]>([]);
  const [confirmUndo, setConfirmUndo] = useState<ImportBatchListItem | null>(
    null
  );
  const [lastUndoChanged, setLastUndoChanged] = useState<
    { entity: string; rowNo: number; reason?: string }[]
  >([]);
  const [undoingId, setUndoingId] = useState<string | null>(null);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const loadGeneration = useRef(0);
  const firstPagePending = useRef(false);
  const batchesLoadFailedMessage = t("data_io.batches_load_failed");

  const loadBatches = useCallback(
    async (offset = 0) => {
      const generation = beginBatchPageLoad(
        offset,
        loadGeneration,
        firstPagePending
      );
      if (generation === null) {
        return;
      }
      try {
        const res = await api.get("/import/batches", { params: { offset } });
        if (generation !== loadGeneration.current) {
          return;
        }
        const body = res.data as {
          items: ImportBatchListItem[];
          nextOffset: number | null;
        };
        setBatches((current) => {
          if (offset === 0) {
            return body.items;
          }
          const knownIds = new Set(current.map((batch) => batch.id));
          return [
            ...current,
            ...body.items.filter((batch) => !knownIds.has(batch.id)),
          ];
        });
        setNextOffset(body.nextOffset);
      } catch {
        if (generation !== loadGeneration.current) {
          return;
        }
        if (offset === 0) {
          setBatches([]);
          setNextOffset(null);
        }
        toast.error(batchesLoadFailedMessage);
      } finally {
        finishBatchFirstPage(
          offset,
          generation,
          loadGeneration,
          firstPagePending
        );
      }
    },
    [batchesLoadFailedMessage]
  );

  useEffect(() => {
    loadBatches();
    const refresh = () => {
      loadBatches();
    };
    window.addEventListener(IMPORT_BATCHES_REFRESH_EVENT, refresh);
    return () => {
      window.removeEventListener(IMPORT_BATCHES_REFRESH_EVENT, refresh);
    };
  }, [loadBatches]);

  const undoBatch = async (batch: ImportBatchListItem) => {
    setConfirmUndo(null);
    setUndoingId(batch.id);
    try {
      const res = await api.post(`/import/batches/${batch.id}/undo`);
      const result = res.data as {
        changed: { entity: string; rowNo: number; reason?: string }[];
        deleted: number;
        partiallyRestored?: number;
        restored: number;
      };
      setLastUndoChanged(result.changed);
      const partiallyRestored = result.partiallyRestored ?? 0;
      toast.success(
        t(
          partiallyRestored > 0
            ? "data_io.undo_done_partial"
            : "data_io.undo_done",
          {
            changed: result.changed.length,
            deleted: result.deleted,
            partiallyRestored,
            restored: result.restored,
          }
        )
      );
      await loadBatches();
    } catch (error) {
      toast.error(getErrorMessage(error, t("data_io.undo_failed")));
    } finally {
      setUndoingId(null);
    }
  };

  return (
    <div className="mt-4 rounded-xl bg-surface-container-lowest p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="font-bold text-on-surface text-sm">
            {t("data_io.batches_title")}
          </p>
          <p className="mt-1 text-on-surface-variant text-xs">
            {t("data_io.batches_desc")}
          </p>
        </div>
        <Button
          onClick={() => loadBatches()}
          size="sm"
          type="button"
          variant="secondary"
        >
          {t("refresh")}
        </Button>
      </div>
      <div className="mt-4 space-y-3">
        {batches.length === 0 && (
          <p className="text-on-surface-variant text-xs">
            {t("data_io.no_batches")}
          </p>
        )}
        {batches.map((batch) => (
          <div
            className="rounded-lg border border-outline-variant p-3"
            key={batch.id}
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="font-medium text-on-surface text-xs">
                  {batch.fileName} · {t(IMPORT_LABELS[batch.entity])}
                </p>
                <p className="mt-1 text-on-surface-variant text-xs">
                  {new Date(batch.createdAt).toLocaleString()} ·{" "}
                  {t(`data_io.batch_status_${batch.status.toLowerCase()}`, {
                    defaultValue: batch.status,
                  })}
                </p>
                <p className="mt-1 text-on-surface-variant text-xs">
                  {t("data_io.batch_counts", {
                    created: batch.createdCount,
                    errors: batch.errorCount,
                    read: batch.totalRows,
                    review: batch.reviewCount,
                    skipped: batch.skippedCount,
                    updated: batch.updatedCount,
                  })}
                </p>
                {batch.reconciliation &&
                  Object.keys(batch.reconciliation.openJobsByStatus).length >
                    0 && (
                    <p className="mt-1 text-on-surface-variant text-xs">
                      {Object.entries(batch.reconciliation.openJobsByStatus)
                        .map(([status, count]) => `${status}: ${count}`)
                        .join(" · ")}
                    </p>
                  )}
                {batch.reconciliation && (
                  <p className="mt-1 text-on-surface-variant text-xs">
                    {t("data_io.recon_sample_rows", {
                      rows: batch.reconciliation.sampleRowNumbers.join(", "),
                    })}
                  </p>
                )}
              </div>
              {batch.status === "COMPLETED" && (
                <Button
                  loading={undoingId === batch.id}
                  onClick={() => setConfirmUndo(batch)}
                  size="sm"
                  type="button"
                  variant="secondary"
                >
                  {t("data_io.undo_batch")}
                </Button>
              )}
            </div>
          </div>
        ))}
        {nextOffset !== null && (
          <Button
            onClick={() => loadBatches(nextOffset)}
            size="sm"
            type="button"
            variant="secondary"
          >
            {t("load_more")}
          </Button>
        )}
        {lastUndoChanged.length > 0 && (
          <div className="rounded-lg border border-outline-variant p-3">
            <p className="font-medium text-on-surface text-xs">
              {t("data_io.undo_changed_title")}
            </p>
            <p className="mt-1 text-on-surface-variant text-xs">
              {lastUndoChanged
                .map(
                  (row) =>
                    `${row.entity} · ${t("data_io.row")} ${row.rowNo}${
                      row.reason === "customer-lineage-purged"
                        ? ` · ${t("data_io.undo_reason_customer_lineage_purged")}`
                        : ""
                    }`
                )
                .join(" · ")}
            </p>
          </div>
        )}
        {confirmUndo && (
          <div className="rounded-lg border border-warning bg-warning/10 p-3">
            <p className="text-on-surface text-xs">
              {t("data_io.undo_confirm", { file: confirmUndo.fileName })}
            </p>
            <div className="mt-2 flex gap-2">
              <Button
                loading={undoingId === confirmUndo.id}
                onClick={() => undoBatch(confirmUndo)}
                size="sm"
                type="button"
              >
                {t("data_io.undo_batch")}
              </Button>
              <Button
                disabled={undoingId === confirmUndo.id}
                onClick={() => setConfirmUndo(null)}
                size="sm"
                type="button"
                variant="secondary"
              >
                {t("cancel")}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

const IMPORT_BATCHES_REFRESH_EVENT = "oficinaos:import-batches-refresh";

const EXPORT_ENTITIES: ExportEntity[] = ["parts", "repairs", "jobs"];
const IMPORT_ENTITIES_ORDER: ImportEntity[] = [
  "customers",
  "jobs-open",
  "parts",
  "repairs",
  "jobs-history",
];

export default function SettingsDataTab() {
  const { t } = useTranslation();
  const [importEntity, setImportEntity] = useState<ImportEntity>("customers");
  const [importBusy, setImportBusy] = useState(false);

  const entityLabel = (e: ImportEntity) => t(IMPORT_LABELS[e]);

  return (
    <div className="space-y-8">
      <section>
        <h2 className="mb-1 font-bold font-headline text-base text-on-surface">
          {t("data_io.export_title")}
        </h2>
        <p className="mb-4 text-on-surface-variant text-sm">
          {t("data_io.export_hint")}
        </p>
        <div className="grid gap-4 sm:grid-cols-3">
          {EXPORT_ENTITIES.map((e) => (
            <ExportCard entity={e} key={e} />
          ))}
        </div>
      </section>

      <section>
        <h2 className="mb-1 font-bold font-headline text-base text-on-surface">
          {t("data_io.import_title")}
        </h2>
        <p className="mb-4 text-on-surface-variant text-sm">
          {t("data_io.import_hint")}
        </p>
        <div className="mb-4 max-w-xs">
          <Select
            aria-label={t("data_io.import_what")}
            disabled={importBusy}
            onChange={(e) => setImportEntity(e.target.value as ImportEntity)}
            value={importEntity}
          >
            {IMPORT_ENTITIES_ORDER.map((e) => (
              <option key={e} value={e}>
                {entityLabel(e)}
              </option>
            ))}
          </Select>
        </div>
        <ImportCard
          busy={importBusy}
          entity={importEntity}
          key={importEntity}
          setBusy={setImportBusy}
        />
        <ImportBatchesCard />
      </section>

      <section>
        <h2 className="mb-1 font-bold font-headline text-base text-on-surface">
          {t("data_io.embed_section")}
        </h2>
        <div className="grid gap-4">
          <EmbedCard />
        </div>
        <div className="mt-3 flex items-start gap-2 text-on-surface-variant text-xs">
          <Icon name="info" size="sm" />
          <span>{t("data_io.embed_note")}</span>
        </div>
      </section>

      <section>
        <h2 className="mb-1 font-bold font-headline text-base text-on-surface">
          {t("duplicates.section")}
        </h2>
        <SettingsDuplicatesSection />
      </section>
    </div>
  );
}
