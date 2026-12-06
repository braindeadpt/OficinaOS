import type {
  PontoActExportResponse,
  PontoHoursResponse,
} from "@shared/types/ponto";
import type { TFunction } from "i18next";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import InsecureDownloadNote from "@/components/ui/insecure-download-note";
import { Select } from "@/components/ui/select";
import { useClearPdfFallbackOnChange } from "@/hooks/use-clear-pdf-fallback";
import api from "@/lib/api";
import { openPdfBlob, replacePdfObjectUrl } from "@/lib/open-pdf";
import { useUsersStore } from "@/stores/users";
import { downloadActPdf, downloadActXlsx } from "./act-export";
import {
  formatClock,
  formatMinutes,
  shopToday,
  useShopTz,
  ymdAddDays,
  ymdDaysAgo,
} from "./shared";

function exportHeaders(t: TFunction): string[] {
  return [
    t("ponto.pdf_col_date"),
    t("ponto.pdf_col_user"),
    t("ponto.pdf_col_worked"),
    t("ponto.pdf_col_first"),
    t("ponto.pdf_col_last"),
    t("ponto.pdf_col_missing_exit"),
    t("ponto.pdf_col_late"),
    t("ponto.pdf_col_early"),
    t("ponto.pdf_col_corrected"),
    t("ponto.pdf_col_photos"),
  ];
}

function exportBody(
  data: PontoHoursResponse,
  timeZone: string | undefined,
  locale: string,
  t: TFunction
): string[][] {
  const time = (iso: string | null) =>
    iso ? formatClock(iso, locale, timeZone) : "—";
  const photos = (isos: string[] | undefined) =>
    (isos ?? [])
      .map((iso) =>
        t("ponto.photo_sent_short", {
          time: formatClock(iso, locale, timeZone),
        })
      )
      .join("\n");

  return data.days.map((d) => [
    d.date,
    d.userName,
    formatMinutes(d.hours.workedMinutes),
    time(d.hours.firstEntradaAt),
    time(d.hours.lastSaidaAt),
    d.hours.missingExit ? "!" : "",
    d.hours.lateMinutes > 0 ? `${d.hours.lateMinutes}m` : "",
    d.hours.earlyExitMinutes > 0 ? `${d.hours.earlyExitMinutes}m` : "",
    d.hours.hasCorrection || d.hours.recusadoCount > 0 ? "X" : "",
    photos(d.hours.photoSentAts),
  ]);
}

function downloadBlob(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

export async function downloadPdf(
  data: PontoHoursResponse,
  title: string,
  timeZone: string | undefined,
  locale: string,
  t: TFunction
) {
  const { default: jsPDF } = await import("jspdf");
  const { default: autoTable } = await import("jspdf-autotable");

  const doc = new jsPDF({ orientation: "landscape" });
  doc.setFontSize(14);
  doc.text(title, 14, 16);
  doc.setFontSize(9);
  doc.text(`${data.from} → ${data.to}`, 14, 23);
  doc.text(
    `${t("ponto.pdf_corrected_legend")} ${t("ponto.pdf_missing_legend")}`,
    14,
    28
  );

  autoTable(doc, {
    body: exportBody(data, timeZone, locale, t),
    head: [exportHeaders(t)],
    startY: 33,
    styles: { fontSize: 8 },
  });

  return openPdfBlob(doc.output("blob"));
}

export async function downloadXlsx(
  data: PontoHoursResponse,
  timeZone: string | undefined,
  locale: string,
  t: TFunction
) {
  const { default: writeXlsxFile } = await import("write-excel-file/browser");
  const rows = [exportHeaders(t), ...exportBody(data, timeZone, locale, t)].map(
    (row) => row.map((value) => ({ type: String, value }))
  );
  const blob = await writeXlsxFile(rows, { sheet: "ponto" }).toBlob();
  downloadBlob(`ponto-${data.from}_${data.to}.xlsx`, blob);
}

function monthRange(offset: 0 | -1, tz: string): { from: string; to: string } {
  const today = shopToday(tz);
  const [year = 0, month = 1] = today.split("-").map(Number);
  const first = new Date(Date.UTC(year, month - 1 + offset, 1))
    .toISOString()
    .slice(0, 10);
  const nextMonth = new Date(Date.UTC(year, month + offset, 1))
    .toISOString()
    .slice(0, 10);
  return { from: first, to: ymdAddDays(nextMonth, -1) };
}

export default function ExportTab() {
  const { i18n, t } = useTranslation();
  const shopTz = useShopTz();
  const tz = shopTz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [from, setFrom] = useState(() => ymdDaysAgo(30, tz));
  const [to, setTo] = useState(() => ymdDaysAgo(0, tz));
  const [data, setData] = useState<PontoHoursResponse | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actBusy, setActBusy] = useState<"pdf" | "xlsx" | null>(null);
  const [actError, setActError] = useState(false);
  const [pdfFallbackUrl, setPdfFallbackUrl] = useState<string | null>(null);
  const [actPdfFallbackUrl, setActPdfFallbackUrl] = useState<string | null>(
    null
  );
  const [actUserId, setActUserId] = useState("");
  const actDatesValid = from <= to;
  const hoursDataCurrent =
    data !== null && data.from === from && data.to === to;
  const storeUsers = useUsersStore((state) => state.users);
  const fetchAllUsers = useUsersStore((state) => state.fetchAllUsers);
  const allUsersLoaded = useUsersStore((state) => state.allUsersLoaded);

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams({ from, to });
      const res = await api.get<PontoHoursResponse>(`/ponto/hours?${params}`);
      setData(res.data);
      setError(false);
    } catch {
      setError(true);
    }
  }, [from, to]);

  useEffect(() => {
    load().catch(() => undefined);
    if (!allUsersLoaded) {
      fetchAllUsers().catch(() => undefined);
    }
  }, [load, allUsersLoaded, fetchAllUsers]);

  const setMonth = (offset: 0 | -1) => {
    const range = monthRange(offset, tz);
    setFrom(range.from);
    setTo(range.to);
  };

  const pdfSelection = `${from}|${to}|${actUserId}`;
  useClearPdfFallbackOnChange(pdfSelection, setPdfFallbackUrl);
  useClearPdfFallbackOnChange(pdfSelection, setActPdfFallbackUrl);

  const exportAct = async (format: "pdf" | "xlsx") => {
    setActBusy(format);
    setActError(false);
    if (format === "pdf") {
      setActPdfFallbackUrl((current) => replacePdfObjectUrl(current, null));
    }
    try {
      const params = new URLSearchParams({ from, to });
      if (actUserId) {
        params.set("userId", actUserId);
      }
      const res = await api.get<PontoActExportResponse>(
        `/ponto/act-export?${params}`
      );
      if (format === "pdf") {
        const result = await downloadActPdf(res.data, i18n.language, t);
        setActPdfFallbackUrl((current) =>
          replacePdfObjectUrl(current, result.opened ? null : result.url)
        );
      } else {
        await downloadActXlsx(res.data, i18n.language, t);
      }
    } catch {
      setActError(true);
    } finally {
      setActBusy(null);
    }
  };

  const exportPdf = async () => {
    if (!hoursDataCurrent) {
      return;
    }
    setBusy(true);
    setPdfFallbackUrl((current) => replacePdfObjectUrl(current, null));
    try {
      const result = await downloadPdf(
        data,
        t("ponto.export_title"),
        shopTz,
        i18n.language,
        t
      );
      setPdfFallbackUrl((current) =>
        replacePdfObjectUrl(current, result.opened ? null : result.url)
      );
    } finally {
      setBusy(false);
    }
  };

  const exportExcel = async () => {
    if (!hoursDataCurrent) {
      return;
    }
    setBusy(true);
    try {
      await downloadXlsx(data, shopTz, i18n.language, t);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label={t("ponto.from")}>
          <Input
            onChange={(e) => setFrom(e.target.value)}
            type="date"
            value={from}
          />
        </Field>
        <Field label={t("ponto.to")}>
          <Input
            onChange={(e) => setTo(e.target.value)}
            type="date"
            value={to}
          />
        </Field>
        <Button icon="refresh" onClick={load} size="sm" variant="secondary">
          {t("refresh")}
        </Button>
        <Button
          onClick={() => setMonth(0)}
          size="sm"
          type="button"
          variant="secondary"
        >
          {t("ponto.act_month_current")}
        </Button>
        <Button
          onClick={() => setMonth(-1)}
          size="sm"
          type="button"
          variant="secondary"
        >
          {t("ponto.act_month_previous")}
        </Button>
        <Button
          disabled={busy || !hoursDataCurrent || data?.days.length === 0}
          icon="download"
          onClick={exportPdf}
        >
          {t("ponto.export_pdf")}
        </Button>
        <div className="flex flex-col gap-1">
          <Button
            disabled={busy || !hoursDataCurrent || data?.days.length === 0}
            icon="download"
            onClick={exportExcel}
            variant="secondary"
          >
            {t("ponto.export_excel")}
          </Button>
          <InsecureDownloadNote className="max-w-64" />
        </div>
        {pdfFallbackUrl && (
          <a
            className="inline-flex min-h-11 items-center rounded-xl border border-outline px-4 font-medium text-primary text-sm"
            href={pdfFallbackUrl}
            rel="noopener noreferrer"
            target="_blank"
          >
            {t("faturar.pdf_open_link")}
          </a>
        )}
      </div>

      {error && (
        <div className="rounded-2xl bg-error-container p-4 text-center text-on-error-container text-sm">
          {t("ponto.load_failed")}
          <Button className="ms-3" onClick={load} size="sm" variant="secondary">
            {t("retry")}
          </Button>
        </div>
      )}
      {!(error || data) && (
        <div className="h-48 animate-pulse rounded-xl bg-surface-container-low" />
      )}
      {data && data.days.length === 0 && (
        <div className="rounded-2xl bg-surface-container-low p-8 text-center text-on-surface-variant text-sm">
          {t("ponto.hours_empty")}
        </div>
      )}
      {data && data.days.length > 0 && (
        <p className="text-on-surface-variant text-sm">
          {t("ponto.export_preview", {
            count: data.days.length,
            from: data.from,
            to: data.to,
          })}
        </p>
      )}

      <section className="rounded-2xl bg-surface-container-lowest p-5">
        <h2 className="font-bold text-on-surface text-sm">
          {t("ponto.act_title")}
        </h2>
        <p className="mt-1 text-on-surface-variant text-xs">
          {t("ponto.act_desc")}
        </p>
        <div className="mt-4 flex flex-wrap items-end gap-3">
          <Field label={t("ponto.user_filter")}>
            <Select
              onChange={(e) => setActUserId(e.target.value)}
              value={actUserId}
            >
              <option value="">{t("ponto.all_users")}</option>
              {storeUsers.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.name || user.username}
                </option>
              ))}
            </Select>
          </Field>
          <Button
            disabled={actBusy !== null || !actDatesValid}
            icon="download"
            onClick={() => exportAct("pdf")}
          >
            {actBusy === "pdf" ? t("loading") : t("ponto.act_export_pdf")}
          </Button>
          <div className="flex flex-col gap-1">
            <Button
              disabled={actBusy !== null || !actDatesValid}
              icon="download"
              onClick={() => exportAct("xlsx")}
              variant="secondary"
            >
              {actBusy === "xlsx" ? t("loading") : t("ponto.act_export_excel")}
            </Button>
            <InsecureDownloadNote className="max-w-64" />
          </div>
          {actPdfFallbackUrl && (
            <a
              className="inline-flex min-h-11 items-center rounded-xl border border-outline px-4 font-medium text-primary text-sm"
              href={actPdfFallbackUrl}
              rel="noopener noreferrer"
              target="_blank"
            >
              {t("faturar.pdf_open_link")}
            </a>
          )}
        </div>
        {!actDatesValid && (
          <p className="mt-2 text-error text-xs" role="alert">
            {t("ponto.dates_invalid")}
          </p>
        )}
        {actError && (
          <p className="mt-3 text-error text-sm">{t("ponto.act_failed")}</p>
        )}
      </section>
    </div>
  );
}
