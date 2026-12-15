import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useSearchParams } from "react-router";
import SaleInvoiceAction from "@/components/modules/invoicing/sale-invoice-action";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { TableSkeleton } from "@/components/ui/skeleton";
import { useCan } from "@/hooks/use-can";
import { useFormatCurrency } from "@/hooks/use-format-currency";
import api from "@/lib/api";
import { fetchInvoicingStatus } from "@/lib/api-invoicing";

const PAGE_SIZE = 50;

interface SaleListItem {
  createdAt: string;
  customer?: { id: string; name: string; phone: string } | null;
  id: string;
  invoiceDocId: string | null;
  invoiceNumber: string | null;
  invoiceOutcomeUnknown?: boolean;
  saleCode: string;
  total: number | string;
}

interface SalesListResponse {
  defaultFrom?: string;
  invoicingInactive?: boolean;
  nextCursor: string | null;
  sales: SaleListItem[];
  total?: number;
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

function invoiceState(
  sale: SaleListItem
): "invoiced" | "unknown" | "uninvoiced" {
  if (sale.invoiceDocId || sale.invoiceNumber) {
    return "invoiced";
  }
  return sale.invoiceOutcomeUnknown ? "unknown" : "uninvoiced";
}

function InvoiceStateBadge({ sale }: { sale: SaleListItem }) {
  const { t } = useTranslation();
  const state = invoiceState(sale);
  if (state === "invoiced") {
    return <Badge variant="success">{t("sales.status_invoiced")}</Badge>;
  }
  if (state === "unknown") {
    return <Badge variant="tertiary">{t("sales.status_unknown")}</Badge>;
  }
  return <Badge variant="error">{t("sales.status_uninvoiced")}</Badge>;
}

function SaleAction({
  canIssue,
  onChanged,
  onOutcomeUnknown,
  sale,
}: {
  canIssue: boolean;
  onChanged: () => void;
  onOutcomeUnknown: (saleId: string) => void;
  sale: SaleListItem;
}) {
  if (sale.invoiceDocId || !canIssue) {
    return null;
  }
  return (
    <SaleInvoiceAction
      onChanged={onChanged}
      onOutcomeUnknown={() => onOutcomeUnknown(sale.id)}
      outcomeUnknown={sale.invoiceOutcomeUnknown}
      saleId={sale.id}
    />
  );
}

function DesktopSalesTable({
  canIssue,
  formatDate,
  fmt,
  onChanged,
  onOutcomeUnknown,
  sales,
  t,
}: {
  canIssue: boolean;
  formatDate: (value: string) => string;
  fmt: (value: number) => string;
  onChanged: () => void;
  onOutcomeUnknown: (saleId: string) => void;
  sales: SaleListItem[];
  t: Translate;
}) {
  const headerClass =
    "px-5 py-4 text-start font-bold text-on-surface-variant text-xs uppercase tracking-wide";
  return (
    <div className="hidden overflow-hidden rounded-2xl bg-surface-container-low md:block">
      <table className="w-full border-collapse text-start">
        <thead>
          <tr className="bg-surface-container-high/50">
            <th className={headerClass}>{t("sales.col_sale")}</th>
            <th className={headerClass}>{t("customer")}</th>
            <th className={`${headerClass} text-end`}>{t("total_label")}</th>
            <th className={headerClass}>{t("status_label")}</th>
            <th className={`${headerClass} text-end`}>{t("actions")}</th>
          </tr>
        </thead>
        <tbody>
          {sales.map((sale) => (
            <tr
              className="transition-colors hover:bg-surface-container-lowest"
              key={sale.id}
            >
              <td className="px-5 py-4">
                <Link
                  className="font-bold text-on-surface text-sm hover:underline"
                  to={`/sales/${sale.id}`}
                >
                  {sale.saleCode}
                </Link>
                <p className="mt-1 text-on-surface-variant text-xs">
                  {formatDate(sale.createdAt)}
                </p>
              </td>
              <td className="px-5 py-4 text-on-surface-variant text-sm">
                {sale.customer?.name ?? t("sales.walk_in_customer")}
              </td>
              <td className="px-5 py-4 text-end font-semibold text-on-surface text-sm">
                {fmt(Number(sale.total))}
              </td>
              <td className="px-5 py-4">
                <InvoiceStateBadge sale={sale} />
              </td>
              <td className="px-5 py-4">
                <div className="flex items-center justify-end gap-2">
                  <SaleAction
                    canIssue={canIssue}
                    onChanged={onChanged}
                    onOutcomeUnknown={onOutcomeUnknown}
                    sale={sale}
                  />
                  <Link
                    aria-label={t("sales.open_sale")}
                    className="inline-flex min-h-8 items-center rounded-md px-2 text-link hover:bg-primary-soft"
                    to={`/sales/${sale.id}`}
                  >
                    <Icon name="chevron_right" size="sm" />
                  </Link>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function MobileSalesCards({
  canIssue,
  formatDate,
  fmt,
  onChanged,
  onOutcomeUnknown,
  sales,
  t,
}: {
  canIssue: boolean;
  formatDate: (value: string) => string;
  fmt: (value: number) => string;
  onChanged: () => void;
  onOutcomeUnknown: (saleId: string) => void;
  sales: SaleListItem[];
  t: Translate;
}) {
  return (
    <div className="space-y-3 md:hidden">
      {sales.map((sale) => (
        <div className="rounded-2xl bg-surface-container-low p-4" key={sale.id}>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <Link
                className="font-bold text-on-surface text-sm hover:underline"
                to={`/sales/${sale.id}`}
              >
                {sale.saleCode}
              </Link>
              <p className="mt-1 text-on-surface-variant text-xs">
                {formatDate(sale.createdAt)}
              </p>
              <p className="mt-2 text-on-surface-variant text-sm">
                {sale.customer?.name ?? t("sales.walk_in_customer")}
              </p>
            </div>
            <InvoiceStateBadge sale={sale} />
          </div>
          <div className="mt-4 flex items-center justify-between gap-3">
            <span className="font-bold text-on-surface">
              {fmt(Number(sale.total))}
            </span>
            <SaleAction
              canIssue={canIssue}
              onChanged={onChanged}
              onOutcomeUnknown={onOutcomeUnknown}
              sale={sale}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

function SalesResults({
  canIssue,
  error,
  invoicingInactive,
  formatDate,
  fmt,
  loading,
  loadingMore,
  loadMore,
  nextCursor,
  onChanged,
  onOutcomeUnknown,
  sales,
  t,
  uninvoicedOnly,
}: {
  canIssue: boolean;
  error: boolean;
  invoicingInactive: boolean;
  formatDate: (value: string) => string;
  fmt: (value: number) => string;
  loading: boolean;
  loadingMore: boolean;
  loadMore: () => void;
  nextCursor: string | null;
  onChanged: () => void;
  onOutcomeUnknown: (saleId: string) => void;
  sales: SaleListItem[];
  t: Translate;
  uninvoicedOnly: boolean;
}) {
  if (loading) {
    return <TableSkeleton columns={5} rows={7} />;
  }
  if (error) {
    return (
      <EmptyState
        action={
          <Button onClick={onChanged} variant="secondary">
            {t("retry")}
          </Button>
        }
        description={t("sales.load_failed_desc")}
        icon="error"
        title={t("sales.load_failed")}
      />
    );
  }
  if (invoicingInactive) {
    return (
      <EmptyState
        description={t("sales.invoice_module_inactive_desc")}
        icon="receipt_long"
        title={t("sales.invoicing_inactive")}
      />
    );
  }
  if (sales.length === 0) {
    return (
      <EmptyState
        description={
          uninvoicedOnly
            ? t("sales.empty_uninvoiced_desc")
            : t("sales.empty_desc")
        }
        icon="receipt_long"
        title={uninvoicedOnly ? t("sales.empty_uninvoiced") : t("sales.empty")}
      />
    );
  }
  return (
    <>
      <DesktopSalesTable
        canIssue={canIssue}
        fmt={fmt}
        formatDate={formatDate}
        onChanged={onChanged}
        onOutcomeUnknown={onOutcomeUnknown}
        sales={sales}
        t={t}
      />
      <MobileSalesCards
        canIssue={canIssue}
        fmt={fmt}
        formatDate={formatDate}
        onChanged={onChanged}
        onOutcomeUnknown={onOutcomeUnknown}
        sales={sales}
        t={t}
      />
      {nextCursor && (
        <div className="mt-5 flex justify-center">
          <Button loading={loadingMore} onClick={loadMore} variant="secondary">
            {t("sales.load_more")}
          </Button>
        </div>
      )}
    </>
  );
}

export default function SalesPage() {
  const { i18n, t } = useTranslation();
  const fmt = useFormatCurrency();
  const canCreateSales = useCan({ sales: ["create"] });
  const [searchParams, setSearchParams] = useSearchParams();
  const uninvoicedOnly = searchParams.get("invoiced") === "false";
  const [from, setFrom] = useState("");
  const [serverDefaultFrom, setServerDefaultFrom] = useState("");
  const serverDefaultFromRef = useRef("");
  const [to, setTo] = useState("");
  const [sales, setSales] = useState<SaleListItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(false);
  const [invoicingActive, setInvoicingActive] = useState(false);
  const [invoicingInactive, setInvoicingInactive] = useState(false);
  const [invoicingStatusError, setInvoicingStatusError] = useState(false);

  const markSaleOutcomeUnknown = (saleId: string) => {
    setSales((current) =>
      current.map((sale) =>
        sale.id === saleId ? { ...sale, invoiceOutcomeUnknown: true } : sale
      )
    );
  };

  const loadInvoicingStatus = useCallback((onSuccess?: () => void) => {
    setInvoicingStatusError(false);
    fetchInvoicingStatus()
      .then((status) => {
        setInvoicingActive(Boolean(status.enabled && status.module));
        onSuccess?.();
      })
      .catch(() => {
        setInvoicingActive(false);
        setInvoicingStatusError(true);
      });
  }, []);

  useEffect(() => {
    loadInvoicingStatus();
  }, [loadInvoicingStatus]);

  const effectiveFrom = from || serverDefaultFrom;
  const invalidDateRange = Boolean(
    uninvoicedOnly && effectiveFrom && to && effectiveFrom > to
  );
  const salesRequestGeneration = useRef(0);

  const fetchSales = useCallback(
    async (cursor?: string) => {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (uninvoicedOnly) {
        params.set("invoiced", "false");
        const queryFrom = from || serverDefaultFromRef.current;
        if (queryFrom) {
          params.set("from", queryFrom);
        }
        if (to) {
          params.set("to", to);
        }
      }
      if (cursor) {
        params.set("cursor", cursor);
      }
      const response = await api.get(`/sales?${params.toString()}`);
      return response.data as SalesListResponse;
    },
    [from, to, uninvoicedOnly]
  );

  const reload = useCallback(() => {
    const generation = ++salesRequestGeneration.current;
    setLoadingMore(false);
    if (invalidDateRange) {
      setLoading(false);
      setError(false);
      return;
    }
    setLoading(true);
    setError(false);
    fetchSales()
      .then((data) => {
        if (generation !== salesRequestGeneration.current) {
          return;
        }
        if (data.defaultFrom) {
          serverDefaultFromRef.current = data.defaultFrom;
          setServerDefaultFrom(data.defaultFrom);
        }
        setInvoicingInactive(Boolean(data.invoicingInactive));
        setSales(data.sales);
        setNextCursor(data.nextCursor);
        setTotal(data.total ?? null);
      })
      .catch(() => {
        if (generation === salesRequestGeneration.current) {
          setError(true);
        }
      })
      .finally(() => {
        if (generation === salesRequestGeneration.current) {
          setLoading(false);
        }
      });
  }, [fetchSales, invalidDateRange]);

  useEffect(() => {
    reload();
  }, [reload]);

  const loadMore = () => {
    if (!nextCursor || loadingMore || invalidDateRange) {
      return;
    }
    const generation = salesRequestGeneration.current;
    const cursor = nextCursor;
    setLoadingMore(true);
    fetchSales(cursor)
      .then((data) => {
        if (generation !== salesRequestGeneration.current) {
          return;
        }
        setSales((current) => [...current, ...data.sales]);
        setNextCursor(data.nextCursor);
        setTotal(data.total ?? null);
      })
      .catch(() => {
        if (generation === salesRequestGeneration.current) {
          setError(true);
        }
      })
      .finally(() => {
        if (generation === salesRequestGeneration.current) {
          setLoadingMore(false);
        }
      });
  };

  const setFilter = (value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value === "uninvoiced") {
      next.set("invoiced", "false");
    } else {
      next.delete("invoiced");
    }
    setSearchParams(next);
  };

  const formatDate = (value: string) =>
    new Intl.DateTimeFormat(i18n.language, {
      dateStyle: "short",
      timeStyle: "short",
    }).format(new Date(value));

  const countLabel =
    uninvoicedOnly && total !== null
      ? t("sales.uninvoiced_count", { count: total })
      : null;

  return (
    <>
      <div className="mb-6 flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <h2 className="font-extrabold font-headline text-2xl text-on-surface tracking-tight md:text-3xl">
            {t("sales.title")}
          </h2>
          <p className="mt-1 font-body font-medium text-on-surface-variant text-sm md:text-base">
            {countLabel ?? t("sales.subtitle")}
          </p>
        </div>
      </div>

      <div className="mb-4 grid gap-3 rounded-2xl bg-surface-container-low p-4 md:grid-cols-[220px_1fr_1fr]">
        <Field label={t("sales.filter_label")}>
          <Select
            id="sales-filter"
            onChange={(event) => setFilter(event.target.value)}
            value={uninvoicedOnly ? "uninvoiced" : "all"}
          >
            <option value="all">{t("sales.filter_all")}</option>
            <option value="uninvoiced">{t("sales.filter_uninvoiced")}</option>
          </Select>
        </Field>
        {uninvoicedOnly && (
          <>
            <Field label={t("sales.from_date")}>
              <Input
                id="sales-from-date"
                onChange={(event) => setFrom(event.target.value)}
                type="date"
                value={effectiveFrom}
              />
            </Field>
            <Field
              error={
                invalidDateRange
                  ? t("validations.invalid_date_range")
                  : undefined
              }
              label={t("sales.to_date")}
            >
              <Input
                id="sales-to-date"
                onChange={(event) => setTo(event.target.value)}
                type="date"
                value={to}
              />
            </Field>
          </>
        )}
        {invoicingStatusError && (
          <div className="flex flex-wrap items-center gap-3 md:col-span-3">
            <p className="text-on-surface-variant text-sm">
              {t("sales.invoice_status_failed")}
            </p>
            <Button
              onClick={() => loadInvoicingStatus(reload)}
              size="sm"
              variant="secondary"
            >
              {t("retry")}
            </Button>
          </div>
        )}
      </div>

      <SalesResults
        canIssue={canCreateSales && invoicingActive}
        error={error}
        fmt={fmt}
        formatDate={formatDate}
        invoicingInactive={invoicingInactive}
        loading={loading}
        loadingMore={loadingMore}
        loadMore={loadMore}
        nextCursor={nextCursor}
        onChanged={reload}
        onOutcomeUnknown={markSaleOutcomeUnknown}
        sales={sales}
        t={t}
        uninvoicedOnly={uninvoicedOnly}
      />
    </>
  );
}
