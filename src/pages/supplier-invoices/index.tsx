import type { PartCategoryType } from "@shared/constants";
import {
  parseSupplierInvoiceQr,
  validateSupplierInvoiceHeader,
} from "@shared/supplier-invoice-qr";
import {
  calculateSupplierInvoiceLine,
  reconcileSupplierInvoice,
} from "@shared/supplier-invoice-totals";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { useCan } from "@/hooks/use-can";
import api from "@/lib/api";
import { formatCurrency } from "@/lib/format";
import {
  extractQrFromImage,
  extractQrFromPdf,
} from "@/lib/supplier-invoice-qr";

interface VatRow {
  base: string;
  id: string;
  rate: string;
  region: string;
  tax: string;
}

interface LineRow {
  category: PartCategoryType;
  defaultPrice: string;
  discountPercent: string;
  id: string;
  isShipping: boolean;
  newPartName: string;
  partId: string;
  partName: string;
  quantity: string;
  suggestion: string;
  supplierReference: string;
  unitCost: string;
  vatRate: string;
}

interface HeaderState {
  atcud: string;
  buyerTaxId: string;
  documentDate: string;
  documentNumber: string;
  documentStatus: string;
  documentType: string;
  issuerTaxId: string;
  notSubjectAmount: string;
  rawQr: string | null;
  stampTax: string;
  supplierName: string;
  totalDocument: string;
  totalTax: string;
  withholdingTax: string;
}

interface AttachmentState {
  mime: string;
  name: string;
  path: string;
}

const DOC_TYPES = ["FT", "FR", "FS", "NC"];
const CATEGORIES: PartCategoryType[] = [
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
];

const TAX_ID_RE = /^\d{9,30}$/;
let rowSequence = 0;
const nextRowId = () => {
  rowSequence += 1;
  return `row-${rowSequence}`;
};
const today = () => new Date().toISOString().slice(0, 10);
const numberValue = (value: string) => Number(value.replace(",", ".")) || 0;
const money = (value: number) => formatCurrency(value, "EUR");

function blankVatRow(): VatRow {
  return {
    base: "",
    id: nextRowId(),
    rate: "23",
    region: "PT",
    tax: "",
  };
}

function blankLine(): LineRow {
  return {
    category: "OTHER",
    defaultPrice: "0",
    discountPercent: "0",
    id: nextRowId(),
    isShipping: false,
    newPartName: "",
    partId: "",
    partName: "",
    quantity: "1",
    supplierReference: "",
    suggestion: "",
    unitCost: "",
    vatRate: "23",
  };
}

function blankHeader(): HeaderState {
  return {
    atcud: "",
    buyerTaxId: "",
    documentDate: today(),
    documentNumber: "",
    documentStatus: "N",
    documentType: "FT",
    issuerTaxId: "",
    notSubjectAmount: "0",
    rawQr: null,
    stampTax: "0",
    supplierName: "",
    totalDocument: "",
    totalTax: "0",
    withholdingTax: "0",
  };
}

function payloadLine(line: LineRow) {
  return {
    category: line.category,
    defaultPrice: numberValue(line.defaultPrice),
    discountPercent: numberValue(line.discountPercent),
    isShipping: line.isShipping,
    newPartName: line.partId === "__new" ? line.newPartName.trim() : undefined,
    partId: line.partId && line.partId !== "__new" ? line.partId : undefined,
    quantity: Math.trunc(numberValue(line.quantity)),
    supplierReference: line.supplierReference.trim() || undefined,
    unitCost: numberValue(line.unitCost),
    vatRate: numberValue(line.vatRate),
  };
}

function errorPayload(error: unknown): {
  code?: string;
  details?: Record<string, unknown>;
} {
  if (typeof error === "object" && error !== null && "response" in error) {
    const response = (error as { response?: { data?: unknown } }).response;
    const data = response?.data as
      | { code?: string; details?: Record<string, unknown> }
      | undefined;
    return { code: data?.code, details: data?.details };
  }
  return {};
}

async function fetchParts(search = "") {
  const { data } = await api.get("/parts", {
    params: { isActive: true, limit: 100, ...(search ? { search } : {}) },
  });
  return data.parts ?? [];
}

function duplicateFromError(details: Record<string, unknown> | undefined) {
  if (!details?.existingInvoiceId) {
    return null;
  }
  return {
    createdAt: String(details.importedAt ?? new Date().toISOString()),
    id: String(details.existingInvoiceId),
  };
}

export default function SupplierInvoicesPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const canManage = useCan({ parts: ["manageCatalog"] });
  const canViewCost = useCan({ parts: ["viewCost"] });
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [invoices, setInvoices] = useState<Record<string, unknown>[]>([]);
  const [parts, setParts] = useState<
    { id: string; name: string; category: PartCategoryType }[]
  >([]);
  const [partSearch, setPartSearch] = useState("");
  const issuerTaxIdRef = useRef("");
  const documentNumberRef = useRef("");
  const [header, setHeader] = useState<HeaderState>(blankHeader);
  const [vatRows, setVatRows] = useState<VatRow[]>([blankVatRow()]);
  const [lines, setLines] = useState<LineRow[]>([blankLine()]);
  const [attachment, setAttachment] = useState<AttachmentState | null>(null);
  const [manualNeeded, setManualNeeded] = useState(false);
  const [fileBusy, setFileBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [validation, setValidation] = useState<{
    duplicate?: { createdAt: string; id: string } | null;
    errors: string[];
    supplier?: { id: string; name: string; taxId: string } | null;
    warnings: string[];
  }>({ errors: [], warnings: [] });

  const load = useCallback(async () => {
    try {
      const [{ data: status }, { data: list }, partsList] = await Promise.all([
        api.get("/supplier-invoices/status"),
        api.get("/supplier-invoices"),
        fetchParts(),
      ]);
      setEnabled(Boolean(status.enabled));
      setInvoices(list.data ?? []);
      setParts(partsList);
    } catch {
      setEnabled(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    issuerTaxIdRef.current = header.issuerTaxId;
    setValidation({ errors: [], warnings: [] });
  }, [header.issuerTaxId]);

  useEffect(() => {
    documentNumberRef.current = header.documentNumber;
  }, [header.documentNumber]);

  useEffect(() => {
    const timer = setTimeout(() => {
      fetchParts(partSearch.trim())
        .then(setParts)
        .catch(() => null);
    }, 250);
    return () => clearTimeout(timer);
  }, [partSearch]);

  const updateHeader = useCallback(
    (patch: Partial<HeaderState>) =>
      setHeader((current) => ({ ...current, ...patch })),
    []
  );
  const updateVatRow = (index: number, patch: Partial<VatRow>) =>
    setVatRows((rows) =>
      rows.map((row, i) => (i === index ? { ...row, ...patch } : row))
    );
  const updateLine = (id: string, patch: Partial<LineRow>) =>
    setLines((rows) =>
      rows.map((row) => (row.id === id ? { ...row, ...patch } : row))
    );

  const validateHeader = useCallback(async () => {
    if (!(TAX_ID_RE.test(header.issuerTaxId) && header.documentNumber)) {
      setValidation({ errors: [], warnings: [] });
      return;
    }
    try {
      const requestedTaxId = header.issuerTaxId;
      const requestedDocumentNumber = header.documentNumber;
      const { data } = await api.post("/supplier-invoices/validate-header", {
        buyerTaxId: header.buyerTaxId || null,
        documentNumber: requestedDocumentNumber,
        documentStatus: header.documentStatus,
        documentType: header.documentType,
        supplierTaxId: requestedTaxId,
      });
      if (
        requestedTaxId !== issuerTaxIdRef.current ||
        requestedDocumentNumber !== documentNumberRef.current
      ) {
        return;
      }
      setValidation(data.data);
      if (data.data.supplier?.name && !header.supplierName) {
        updateHeader({ supplierName: data.data.supplier.name });
      }
    } catch {
      // A confirmação volta a validar no servidor; aqui é só assistência.
    }
  }, [header, updateHeader]);

  useEffect(() => {
    const timer = setTimeout(() => {
      validateHeader();
    }, 500);
    return () => clearTimeout(timer);
  }, [validateHeader]);

  const applyQr = (raw: string) => {
    const parsed = parseSupplierInvoiceQr(raw);
    const nextHeader = {
      ...blankHeader(),
      atcud: parsed.atcud,
      buyerTaxId: parsed.buyerTaxId,
      documentDate: parsed.documentDate,
      documentNumber: parsed.documentNumber,
      documentStatus: parsed.status,
      documentType: parsed.documentType,
      issuerTaxId: parsed.issuerTaxId,
      notSubjectAmount: String(parsed.notSubjectAmount),
      rawQr: parsed.raw,
      stampTax: String(parsed.stampTax),
      totalDocument: String(parsed.totalDocument),
      totalTax: String(parsed.totalTax),
      withholdingTax: String(parsed.withholdingTax),
    };
    setHeader(nextHeader);
    setVatRows(
      parsed.vatRateTotals.map((rate) => ({
        base: String(rate.base),
        id: nextRowId(),
        rate: String(rate.rate),
        region: rate.region,
        tax: String(rate.tax),
      }))
    );
    const localValidation = validateSupplierInvoiceHeader(parsed, null);
    setValidation({
      errors: localValidation.errors,
      warnings: localValidation.warnings,
    });
    setManualNeeded(false);
  };

  const onFile = async (file: File | undefined) => {
    if (!file) {
      return;
    }
    setFileBusy(true);
    try {
      const form = new FormData();
      form.append("file", file);
      const { data: uploaded } = await api.post(
        "/supplier-invoices/attachments",
        form
      );
      setAttachment(uploaded.data);
      setHeader(blankHeader());
      setVatRows([blankVatRow()]);
      setLines([blankLine()]);
      const raw =
        file.type === "application/pdf"
          ? await extractQrFromPdf(file)
          : await extractQrFromImage(file);
      if (raw) {
        try {
          applyQr(raw);
          toast.success(t("supplier_invoices.qr_read"));
        } catch {
          setManualNeeded(true);
          toast.warning(t("supplier_invoices.qr_invalid_manual"));
        }
      } else {
        setManualNeeded(true);
        toast.warning(t("supplier_invoices.qr_not_found_manual"));
      }
    } catch {
      toast.error(t("supplier_invoices.upload_failed"));
    } finally {
      setFileBusy(false);
    }
  };

  const calculatedLines = useMemo(
    () =>
      lines
        .filter((line) => numberValue(line.quantity) > 0)
        .map((line) => payloadLine(line)),
    [lines]
  );
  const expectedRates = useMemo(
    () =>
      vatRows
        .filter((row) => row.base !== "" || row.tax !== "")
        .map((row) => ({
          base: numberValue(row.base),
          rate: numberValue(row.rate),
          region: row.region || "PT",
          tax: numberValue(row.tax),
        })),
    [vatRows]
  );
  const reconciliation = useMemo(
    () =>
      reconcileSupplierInvoice(
        calculatedLines,
        expectedRates,
        numberValue(header.totalDocument),
        {
          notSubjectAmount: numberValue(header.notSubjectAmount),
          stampTax: numberValue(header.stampTax),
        }
      ),
    [
      calculatedLines,
      expectedRates,
      header.notSubjectAmount,
      header.stampTax,
      header.totalDocument,
    ]
  );

  const documentTaxExpected = useMemo(
    () =>
      expectedRates.reduce((total, rate) => total + rate.tax, 0) +
      numberValue(header.stampTax),
    [expectedRates, header.stampTax]
  );
  const totalTaxMatches =
    Math.round(
      Math.abs(numberValue(header.totalTax) - documentTaxExpected) * 100
    ) <= 1;

  const suggestPart = async (line: LineRow) => {
    if (!(line.supplierReference.trim() && header.issuerTaxId)) {
      return;
    }
    try {
      const { data } = await api.get(
        "/supplier-invoices/reference-suggestions",
        {
          params: {
            reference: line.supplierReference.trim(),
            supplierTaxId: header.issuerTaxId,
          },
        }
      );
      const suggestion = data.data;
      if (suggestion?.part) {
        const reference = line.supplierReference.trim();
        const supplierTaxId = header.issuerTaxId;
        setParts((current) =>
          current.some((part) => part.id === suggestion.part.id)
            ? current
            : [...current, suggestion.part]
        );
        setLines((rows) =>
          rows.map((row) =>
            row.id === line.id &&
            !row.partId &&
            row.supplierReference.trim() === reference &&
            supplierTaxId === issuerTaxIdRef.current
              ? {
                  ...row,
                  partId: suggestion.part.id,
                  partName: suggestion.part.name,
                  suggestion: t("supplier_invoices.reference_suggestion", {
                    part: suggestion.part.name,
                  }),
                }
              : row
          )
        );
      }
    } catch {
      // Sugestão é assistência; falhar não bloqueia a digitação manual.
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (fileBusy) {
      return;
    }
    setBusy(true);
    try {
      const { data } = await api.post("/supplier-invoices", {
        attachment: attachment
          ? {
              mime: attachment.mime,
              name: attachment.name,
              path: attachment.path,
            }
          : null,
        atcud: header.atcud || null,
        buyerTaxId: header.buyerTaxId || null,
        documentDate: header.documentDate,
        documentNumber: header.documentNumber,
        documentStatus: header.documentStatus,
        documentType: header.documentType,
        lines: calculatedLines,
        notSubjectAmount: numberValue(header.notSubjectAmount),
        rawQr: header.rawQr,
        stampTax: numberValue(header.stampTax),
        supplierId: validation.supplier?.id ?? null,
        supplierName: header.supplierName || null,
        supplierTaxId: header.issuerTaxId,
        totalDocument: numberValue(header.totalDocument),
        totalTax: numberValue(header.totalTax),
        vatRateTotals: expectedRates,
        withholdingTax: numberValue(header.withholdingTax),
      });
      toast.success(t("supplier_invoices.confirmed"));
      setHeader(blankHeader());
      setVatRows([blankVatRow()]);
      setLines([blankLine()]);
      setAttachment(null);
      await load();
      navigate(`/supplier-invoices/${data.data.id}`);
    } catch (error) {
      const payload = errorPayload(error);
      if (payload.code === "SUPPLIER_INVOICE_DUPLICATE") {
        const duplicate = duplicateFromError(payload.details);
        setValidation((current) => ({ ...current, duplicate }));
        toast.error(t("supplier_invoices.duplicate_blocked"));
      } else if (payload.code === "SUPPLIER_INVOICE_TOTAL_MISMATCH") {
        toast.error(t("supplier_invoices.mismatch_blocked"));
      } else {
        toast.error(t("supplier_invoices.confirm_failed"));
      }
    } finally {
      setBusy(false);
    }
  };

  if (enabled === null) {
    return (
      <div className="h-96 animate-pulse rounded-xl bg-surface-container-low" />
    );
  }
  if (!enabled) {
    return (
      <div className="rounded-2xl bg-surface-container-low p-6">
        <h1 className="font-bold text-2xl">{t("supplier_invoices.title")}</h1>
        <p className="mt-2 text-on-surface-variant">
          {t("supplier_invoices.module_required")}
        </p>
      </div>
    );
  }

  const localHeaderValidation = validateSupplierInvoiceHeader(
    {
      buyerTaxId: header.buyerTaxId,
      documentType: header.documentType,
      status: header.documentStatus,
    },
    null
  );
  const blockingErrors = new Set([
    ...validation.errors,
    ...localHeaderValidation.errors,
  ]);
  const canConfirm =
    canManage &&
    !fileBusy &&
    reconciliation.matches &&
    totalTaxMatches &&
    blockingErrors.size === 0 &&
    !validation.duplicate &&
    calculatedLines.length > 0 &&
    Boolean(
      header.documentNumber &&
        header.issuerTaxId &&
        header.totalDocument &&
        header.totalTax &&
        (validation.supplier || header.supplierName.trim())
    );

  return (
    <div className="space-y-8">
      <div>
        <h1 className="font-extrabold font-headline text-3xl">
          {t("supplier_invoices.title")}
        </h1>
        <p className="mt-1 text-on-surface-variant">
          {t("supplier_invoices.desc")}
        </p>
      </div>

      {canManage && (
        <form className="space-y-6" onSubmit={submit}>
          <section className="rounded-2xl bg-surface-container-low p-5">
            <h2 className="font-bold text-lg">
              {t("supplier_invoices.step_file")}
            </h2>
            <div className="mt-4 grid gap-4 md:grid-cols-2">
              <Field label={t("supplier_invoices.pdf_file")}>
                <Input
                  accept="application/pdf"
                  disabled={fileBusy}
                  onChange={(event) => onFile(event.target.files?.[0])}
                  type="file"
                />
              </Field>
              <Field label={t("supplier_invoices.photo_file")}>
                <Input
                  accept="image/*"
                  capture="environment"
                  disabled={fileBusy}
                  onChange={(event) => onFile(event.target.files?.[0])}
                  type="file"
                />
              </Field>
            </div>
            {manualNeeded && (
              <p className="mt-3 rounded-lg bg-warning-container px-3 py-2 text-on-warning-container text-sm">
                {t("supplier_invoices.manual_warning")}
              </p>
            )}
            {attachment && (
              <p className="mt-3 font-medium text-primary text-sm">
                {attachment.name}
              </p>
            )}
          </section>

          <section className="rounded-2xl bg-surface-container-low p-5">
            <h2 className="font-bold text-lg">
              {t("supplier_invoices.step_header")}
            </h2>
            <div className="mt-4 grid gap-4 md:grid-cols-3">
              <Field label={t("supplier_invoices.issuer_tax_id")} required>
                <Input
                  onChange={(event) =>
                    updateHeader({ issuerTaxId: event.target.value })
                  }
                  required
                  value={header.issuerTaxId}
                />
              </Field>
              <Field label={t("supplier_invoices.buyer_tax_id")}>
                <Input
                  onChange={(event) =>
                    updateHeader({ buyerTaxId: event.target.value })
                  }
                  value={header.buyerTaxId}
                />
              </Field>
              <Field label={t("supplier_invoices.document_type")} required>
                <Select
                  onChange={(event) =>
                    updateHeader({ documentType: event.target.value })
                  }
                  value={header.documentType}
                >
                  {DOC_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {type}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={t("supplier_invoices.document_date")} required>
                <Input
                  onChange={(event) =>
                    updateHeader({ documentDate: event.target.value })
                  }
                  required
                  type="date"
                  value={header.documentDate}
                />
              </Field>
              <Field label={t("supplier_invoices.document_number")} required>
                <Input
                  onChange={(event) =>
                    updateHeader({ documentNumber: event.target.value })
                  }
                  required
                  value={header.documentNumber}
                />
              </Field>
              <Field label={t("supplier_invoices.atcud")}>
                <Input
                  onChange={(event) =>
                    updateHeader({ atcud: event.target.value })
                  }
                  value={header.atcud}
                />
              </Field>
              <Field label={t("supplier_invoices.supplier_name")}>
                <Input
                  onChange={(event) =>
                    updateHeader({ supplierName: event.target.value })
                  }
                  placeholder={validation.supplier?.name ?? ""}
                  value={header.supplierName}
                />
              </Field>
              <Field label={t("supplier_invoices.total_document")} required>
                <Input
                  inputMode="decimal"
                  onChange={(event) =>
                    updateHeader({ totalDocument: event.target.value })
                  }
                  required
                  value={header.totalDocument}
                />
              </Field>
              <Field label={t("supplier_invoices.total_tax")} required>
                <Input
                  inputMode="decimal"
                  onChange={(event) =>
                    updateHeader({ totalTax: event.target.value })
                  }
                  required
                  value={header.totalTax}
                />
              </Field>
              <Field label={t("supplier_invoices.not_subject_amount")}>
                <Input
                  inputMode="decimal"
                  onChange={(event) =>
                    updateHeader({ notSubjectAmount: event.target.value })
                  }
                  value={header.notSubjectAmount}
                />
              </Field>
              <Field label={t("supplier_invoices.stamp_tax")}>
                <Input
                  inputMode="decimal"
                  onChange={(event) =>
                    updateHeader({ stampTax: event.target.value })
                  }
                  value={header.stampTax}
                />
              </Field>
              <Field label={t("supplier_invoices.withholding_tax")}>
                <Input
                  inputMode="decimal"
                  onChange={(event) =>
                    updateHeader({ withholdingTax: event.target.value })
                  }
                  value={header.withholdingTax}
                />
              </Field>
            </div>
            <div className="mt-3 space-y-2 text-sm">
              {validation.supplier ? (
                <p className="text-primary">
                  {t("supplier_invoices.supplier_found", {
                    name: validation.supplier.name,
                  })}
                </p>
              ) : (
                header.issuerTaxId && (
                  <p>{t("supplier_invoices.supplier_create_hint")}</p>
                )
              )}
              {[...validation.warnings, ...validation.errors].map((warning) => (
                <p className="text-error" key={warning}>
                  {t(`supplier_invoices.${warning}`)}
                </p>
              ))}
              {validation.duplicate && (
                <p className="text-error">
                  {t("supplier_invoices.duplicate_message", {
                    date: new Date(
                      validation.duplicate.createdAt
                    ).toLocaleDateString("pt-PT", {
                      day: "2-digit",
                      month: "2-digit",
                    }),
                  })}{" "}
                  <Link
                    className="font-bold text-primary"
                    to={`/supplier-invoices/${validation.duplicate.id}`}
                  >
                    {t("supplier_invoices.open_previous")}
                  </Link>
                </p>
              )}
            </div>
          </section>

          <section className="rounded-2xl bg-surface-container-low p-5">
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-lg">
                {t("supplier_invoices.qr_totals")}
              </h2>
              <Button
                onClick={() => setVatRows((rows) => [...rows, blankVatRow()])}
                type="button"
              >
                {t("supplier_invoices.add_rate")}
              </Button>
            </div>
            <div className="mt-4 space-y-3">
              {vatRows.map((row, index) => (
                <div className="grid gap-3 md:grid-cols-4" key={row.id}>
                  <Field label={t("supplier_invoices.region")}>
                    <Input
                      onChange={(event) =>
                        updateVatRow(index, { region: event.target.value })
                      }
                      value={row.region}
                    />
                  </Field>
                  <Field label={t("supplier_invoices.vat_rate")}>
                    <Input
                      inputMode="decimal"
                      onChange={(event) =>
                        updateVatRow(index, { rate: event.target.value })
                      }
                      value={row.rate}
                    />
                  </Field>
                  <Field label={t("supplier_invoices.base")}>
                    <Input
                      inputMode="decimal"
                      onChange={(event) =>
                        updateVatRow(index, { base: event.target.value })
                      }
                      value={row.base}
                    />
                  </Field>
                  <Field label={t("supplier_invoices.tax")}>
                    <Input
                      inputMode="decimal"
                      onChange={(event) =>
                        updateVatRow(index, { tax: event.target.value })
                      }
                      value={row.tax}
                    />
                  </Field>
                </div>
              ))}
            </div>
          </section>

          <section className="rounded-2xl bg-surface-container-low p-5">
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-lg">
                {t("supplier_invoices.lines")}
              </h2>
              <Button
                onClick={() => setLines((rows) => [...rows, blankLine()])}
                type="button"
              >
                {t("supplier_invoices.add_line")}
              </Button>
            </div>
            <div className="mt-4 max-w-md">
              <Input
                aria-label={t("search_parts_placeholder")}
                onChange={(event) => setPartSearch(event.target.value)}
                placeholder={t("search_parts_placeholder")}
                value={partSearch}
              />
            </div>
            <div className="mt-4 space-y-4">
              {lines.map((line) => {
                const calc = calculateSupplierInvoiceLine(payloadLine(line));
                return (
                  <div
                    className="rounded-xl bg-surface-container-lowest p-4"
                    key={line.id}
                  >
                    <div className="grid gap-3 lg:grid-cols-6">
                      <Field label={t("supplier_invoices.part")}>
                        <Select
                          disabled={line.isShipping}
                          onChange={(event) => {
                            const selected = parts.find(
                              (part) => part.id === event.target.value
                            );
                            updateLine(line.id, {
                              partId: event.target.value,
                              partName: selected?.name ?? "",
                            });
                          }}
                          value={line.partId}
                        >
                          <option value="">
                            {t("supplier_invoices.choose_part")}
                          </option>
                          {parts.map((part) => (
                            <option key={part.id} value={part.id}>
                              {part.name}
                            </option>
                          ))}
                          {line.partId &&
                            line.partName &&
                            !parts.some((part) => part.id === line.partId) && (
                              <option value={line.partId}>
                                {line.partName}
                              </option>
                            )}
                          <option value="__new">
                            {t("supplier_invoices.new_part")}
                          </option>
                        </Select>
                      </Field>
                      <Field label={t("supplier_invoices.supplier_reference")}>
                        <Input
                          disabled={line.isShipping}
                          onBlur={() => suggestPart(line)}
                          onChange={(event) =>
                            updateLine(line.id, {
                              supplierReference: event.target.value,
                            })
                          }
                          value={line.supplierReference}
                        />
                      </Field>
                      <Field label={t("quantity")}>
                        <Input
                          inputMode="numeric"
                          onChange={(event) =>
                            updateLine(line.id, {
                              quantity: event.target.value,
                            })
                          }
                          value={line.quantity}
                        />
                      </Field>
                      <Field label={t("supplier_invoices.unit_cost")}>
                        <Input
                          inputMode="decimal"
                          onChange={(event) =>
                            updateLine(line.id, {
                              unitCost: event.target.value,
                            })
                          }
                          value={line.unitCost}
                        />
                      </Field>
                      <Field label={t("supplier_invoices.discount")}>
                        <Input
                          inputMode="decimal"
                          onChange={(event) =>
                            updateLine(line.id, {
                              discountPercent: event.target.value,
                            })
                          }
                          value={line.discountPercent}
                        />
                      </Field>
                      <Field label={t("supplier_invoices.vat_rate")}>
                        <Input
                          inputMode="decimal"
                          onChange={(event) =>
                            updateLine(line.id, { vatRate: event.target.value })
                          }
                          value={line.vatRate}
                        />
                      </Field>
                    </div>
                    {line.partId === "__new" && !line.isShipping && (
                      <div className="mt-3 grid gap-3 md:grid-cols-3">
                        <Field
                          label={t("supplier_invoices.new_part_name")}
                          required
                        >
                          <Input
                            onChange={(event) =>
                              updateLine(line.id, {
                                newPartName: event.target.value,
                              })
                            }
                            required
                            value={line.newPartName}
                          />
                        </Field>
                        <Field label={t("category")}>
                          <Select
                            onChange={(event) =>
                              updateLine(line.id, {
                                category: event.target
                                  .value as PartCategoryType,
                              })
                            }
                            value={line.category}
                          >
                            {CATEGORIES.map((category) => (
                              <option key={category} value={category}>
                                {t(`part_category.${category}`)}
                              </option>
                            ))}
                          </Select>
                        </Field>
                        <Field
                          label={t("supplier_invoices.default_price")}
                          required
                        >
                          <Input
                            inputMode="decimal"
                            onChange={(event) =>
                              updateLine(line.id, {
                                defaultPrice: event.target.value,
                              })
                            }
                            required
                            value={line.defaultPrice}
                          />
                        </Field>
                      </div>
                    )}
                    <div className="mt-3 flex flex-wrap items-center gap-4 text-sm">
                      <div className="flex items-center gap-2">
                        <Checkbox
                          aria-label={t("supplier_invoices.shipping_line")}
                          checked={line.isShipping}
                          onChange={(event) =>
                            updateLine(line.id, {
                              isShipping: event.target.checked,
                            })
                          }
                        />
                        {t("supplier_invoices.shipping_line")}
                      </div>
                      <span>
                        {t("supplier_invoices.line_net")}: {money(calc.lineNet)}
                      </span>
                      <span>
                        {t("supplier_invoices.line_tax")}: {money(calc.lineTax)}
                      </span>
                      {line.suggestion && (
                        <span className="text-primary">{line.suggestion}</span>
                      )}
                      {lines.length > 1 && (
                        <button
                          className="text-error"
                          onClick={() =>
                            setLines((rows) =>
                              rows.filter((row) => row.id !== line.id)
                            )
                          }
                          type="button"
                        >
                          {t("delete")}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          <section className="rounded-2xl bg-surface-container-low p-5">
            <h2 className="font-bold text-lg">
              {t("supplier_invoices.reconciliation")}
            </h2>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-on-surface-variant">
                    <th className="p-2">{t("supplier_invoices.vat_rate")}</th>
                    <th className="p-2">{t("supplier_invoices.expected")}</th>
                    <th className="p-2">{t("supplier_invoices.actual")}</th>
                    <th className="p-2">{t("supplier_invoices.difference")}</th>
                  </tr>
                </thead>
                <tbody>
                  {reconciliation.differences.map((difference) => (
                    <tr className="border-t" key={difference.rate}>
                      <td className="p-2">{difference.rate}%</td>
                      <td className="p-2">
                        {money(difference.expectedBase)} +{" "}
                        {money(difference.expectedTax)}
                      </td>
                      <td className="p-2">
                        {money(difference.actualBase)} +{" "}
                        {money(difference.actualTax)}
                      </td>
                      <td
                        className={`p-2 ${Math.abs(difference.baseDifference) > 0.01 || Math.abs(difference.taxDifference) > 0.01 ? "text-error" : "text-primary"}`}
                      >
                        {money(difference.baseDifference)} /{" "}
                        {money(difference.taxDifference)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!totalTaxMatches && (
              <p className="mt-3 text-error text-sm">
                {t("supplier_invoices.total_tax_mismatch", {
                  expected: money(documentTaxExpected),
                })}
              </p>
            )}
            <p
              className={`mt-3 font-bold ${reconciliation.matches ? "text-primary" : "text-error"}`}
            >
              {t("supplier_invoices.total_difference")}:{" "}
              {money(reconciliation.totalDifference)}
            </p>
            {!reconciliation.matches && (
              <p className="mt-2 text-error text-sm">
                {t("supplier_invoices.mismatch_hint")}
              </p>
            )}
            <Button
              className="mt-4"
              disabled={!canConfirm || busy || fileBusy}
              loading={busy}
              type="submit"
              variant="primary-gradient"
            >
              {t("supplier_invoices.confirm")}
            </Button>
          </section>
        </form>
      )}

      <section>
        <h2 className="font-bold text-xl">{t("supplier_invoices.recent")}</h2>
        <div className="mt-3 overflow-hidden rounded-2xl bg-surface-container-low">
          {invoices.length === 0 ? (
            <p className="p-5 text-on-surface-variant">
              {t("supplier_invoices.empty")}
            </p>
          ) : (
            invoices.map((invoice) => (
              <Link
                className="flex flex-wrap items-center justify-between gap-2 border-border border-b p-4 last:border-b-0 hover:bg-surface-container"
                key={String(invoice.id)}
                to={`/supplier-invoices/${String(invoice.id)}`}
              >
                <span className="font-bold">
                  {String(invoice.documentNumber)}
                </span>
                <span>
                  {String(
                    (invoice.supplier as { name?: string } | undefined)?.name ??
                      ""
                  )}
                </span>
                <span>
                  {new Date(String(invoice.documentDate)).toLocaleDateString(
                    "pt-PT"
                  )}
                </span>
                <span>
                  {canViewCost ? money(Number(invoice.totalGross)) : "—"}
                </span>
              </Link>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
