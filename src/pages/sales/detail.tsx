import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useParams } from "react-router";
import CreditNotesSection from "@/components/modules/invoicing/credit-notes-section";
import SaleInvoiceAction from "@/components/modules/invoicing/sale-invoice-action";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { CardSkeleton } from "@/components/ui/skeleton";
import { useCan } from "@/hooks/use-can";
import { useFormatCurrency } from "@/hooks/use-format-currency";
import api, { type ApiError } from "@/lib/api";
import { fetchInvoicingStatus } from "@/lib/api-invoicing";

interface SaleDetail {
  createdAt: string;
  createdBy?: { id: string; name: string } | null;
  customer?: { id: string; name: string; phone: string } | null;
  id: string;
  invoiceDocId: string | null;
  invoiceDocType: "FR" | "FS" | null;
  invoicedAt: string | null;
  invoiceNumber: string | null;
  invoiceOutcomeUnknown?: boolean;
  invoicePermalink: string | null;
  items: {
    id: string;
    lineTotal: number | string;
    name: string;
    quantity: number;
    unitPrice: number | string;
  }[];
  payments: {
    amount: number | string;
    id: string;
    method: string;
    reference?: string | null;
  }[];
  saleCode: string;
  total: number | string;
}

type SaleInvoiceState = "invoiced" | "unknown" | "uninvoiced";

function invoiceState(sale: SaleDetail): SaleInvoiceState {
  if (sale.invoiceDocId || sale.invoiceNumber) {
    return "invoiced";
  }
  return sale.invoiceOutcomeUnknown ? "unknown" : "uninvoiced";
}

function SaleStateBadge({ state }: { state: SaleInvoiceState }) {
  const { t } = useTranslation();
  if (state === "invoiced") {
    return <Badge variant="success">{t("sales.status_invoiced")}</Badge>;
  }
  if (state === "unknown") {
    return <Badge variant="tertiary">{t("sales.status_unknown")}</Badge>;
  }
  return <Badge variant="error">{t("sales.status_uninvoiced")}</Badge>;
}

function missingInvoiceMessage(
  state: SaleInvoiceState,
  invoicingActive: boolean,
  t: (key: string) => string
): string {
  if (state === "unknown") {
    return t("sales.invoice_unknown_desc");
  }
  if (invoicingActive) {
    return t("sales.invoice_missing_desc");
  }
  return t("sales.invoice_module_inactive_desc");
}

function InvoiceSection({
  formatDate,
  invoicingActive,
  invoicingStatusError,
  onChanged,
  sale,
  state,
}: {
  formatDate: (value: string) => string;
  invoicingActive: boolean;
  invoicingStatusError: boolean;
  onChanged: () => void;
  sale: SaleDetail;
  state: SaleInvoiceState;
}) {
  const { t } = useTranslation();

  return (
    <section className="rounded-2xl bg-surface-container-low p-5">
      <h3 className="font-bold font-headline text-lg text-on-surface">
        {t("sales.invoice_section")}
      </h3>
      {sale.invoiceDocId ? (
        <div className="mt-4 space-y-4">
          <dl className="grid gap-4 sm:grid-cols-3">
            <div>
              <dt className="font-medium text-on-surface-variant text-xs uppercase tracking-wide">
                {t("sales.invoice_number")}
              </dt>
              <dd className="mt-1 font-semibold text-on-surface">
                {sale.invoiceNumber ?? sale.invoiceDocId}
              </dd>
            </div>
            <div>
              <dt className="font-medium text-on-surface-variant text-xs uppercase tracking-wide">
                {t("sales.invoice_type")}
              </dt>
              <dd className="mt-1 font-semibold text-on-surface">
                {sale.invoiceDocType ?? "—"}
              </dd>
            </div>
            <div>
              <dt className="font-medium text-on-surface-variant text-xs uppercase tracking-wide">
                {t("sales.invoiced_at")}
              </dt>
              <dd className="mt-1 font-semibold text-on-surface">
                {sale.invoicedAt ? formatDate(sale.invoicedAt) : "—"}
              </dd>
            </div>
          </dl>
          {sale.invoicePermalink && (
            <a
              className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-outline px-4 font-semibold text-link text-sm hover:bg-primary-soft"
              href={sale.invoicePermalink}
              rel="noopener noreferrer"
              target="_blank"
            >
              <Icon name="open_in_new" size="sm" />
              {t("sales.open_invoice_document")}
            </a>
          )}
          {sale.invoiceDocType && (
            <CreditNotesSection
              docId={sale.invoiceDocId}
              docType={sale.invoiceDocType}
              entityId={sale.id}
              entityKind="sale"
              onChanged={onChanged}
              payments={sale.payments}
            />
          )}
        </div>
      ) : (
        <div className="mt-4 rounded-xl bg-surface-container-lowest p-4">
          {invoicingStatusError ? (
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-on-surface-variant text-sm">
                {t("sales.invoice_status_failed")}
              </p>
              <Button onClick={onChanged} size="sm" variant="secondary">
                {t("retry")}
              </Button>
            </div>
          ) : (
            <p className="text-on-surface-variant text-sm">
              {missingInvoiceMessage(state, invoicingActive, t)}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function ItemsSection({ sale }: { sale: SaleDetail }) {
  const { t } = useTranslation();
  const fmt = useFormatCurrency();

  return (
    <section className="rounded-2xl bg-surface-container-low p-5">
      <h3 className="font-bold font-headline text-lg text-on-surface">
        {t("sales.items_section")}
      </h3>
      <div className="mt-4 space-y-3">
        {sale.items.map((item) => (
          <div
            className="flex items-start justify-between gap-4 rounded-xl bg-surface-container-lowest p-3"
            key={item.id}
          >
            <div className="min-w-0">
              <p className="font-semibold text-on-surface text-sm">
                {item.name}
              </p>
              <p className="mt-1 text-on-surface-variant text-xs">
                {t("sales.item_quantity_price", {
                  price: fmt(Number(item.unitPrice)),
                  quantity: item.quantity,
                })}
              </p>
            </div>
            <p className="shrink-0 font-bold text-on-surface text-sm">
              {fmt(Number(item.lineTotal))}
            </p>
          </div>
        ))}
      </div>
      <div className="mt-4 flex justify-between border-outline-variant border-t pt-4">
        <span className="font-bold text-on-surface">{t("total_label")}</span>
        <span className="font-extrabold font-headline text-on-surface text-xl">
          {fmt(Number(sale.total))}
        </span>
      </div>
    </section>
  );
}

function CustomerSection({ sale }: { sale: SaleDetail }) {
  const { t } = useTranslation();

  return (
    <section className="rounded-2xl bg-surface-container-low p-5">
      <h3 className="font-bold font-headline text-lg text-on-surface">
        {t("customer")}
      </h3>
      {sale.customer ? (
        <div className="mt-3">
          <Link
            className="font-semibold text-link hover:underline"
            to={`/customers/${sale.customer.id}`}
          >
            {sale.customer.name}
          </Link>
          <p className="mt-1 font-mono text-on-surface-variant text-sm">
            {sale.customer.phone}
          </p>
        </div>
      ) : (
        <p className="mt-3 text-on-surface-variant text-sm">
          {t("sales.walk_in_customer")}
        </p>
      )}
    </section>
  );
}

function PaymentsSection({ sale }: { sale: SaleDetail }) {
  const { t } = useTranslation();
  const fmt = useFormatCurrency();

  return (
    <section className="rounded-2xl bg-surface-container-low p-5">
      <h3 className="font-bold font-headline text-lg text-on-surface">
        {t("sales.payments_section")}
      </h3>
      <div className="mt-3 space-y-2">
        {sale.payments.map((payment) => (
          <div
            className="flex items-center justify-between gap-3 rounded-xl bg-surface-container-lowest p-3"
            key={payment.id}
          >
            <div className="min-w-0">
              <p className="font-semibold text-on-surface text-sm">
                {t(`payment_method.${payment.method}`)}
              </p>
              {payment.reference && (
                <p className="truncate text-on-surface-variant text-xs">
                  {payment.reference}
                </p>
              )}
            </div>
            <p className="font-bold text-on-surface text-sm">
              {fmt(Number(payment.amount))}
            </p>
          </div>
        ))}
      </div>
    </section>
  );
}

export default function SaleDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { i18n, t } = useTranslation();
  const canIssue = useCan({ sales: ["create"] });
  const [sale, setSale] = useState<SaleDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [invoicingActive, setInvoicingActive] = useState(false);
  const [invoicingStatusError, setInvoicingStatusError] = useState(false);

  const load = useCallback(() => {
    if (!id) {
      return;
    }
    setLoading(true);
    setNotFound(false);
    setLoadError(false);
    setInvoicingStatusError(false);
    Promise.all([
      api.get(`/sales/${id}`),
      fetchInvoicingStatus().then(
        (status) => ({ failed: false, status }),
        () => ({ failed: true, status: null })
      ),
    ])
      .then(([saleResponse, invoicing]) => {
        setSale(saleResponse.data as SaleDetail);
        setInvoicingActive(
          Boolean(
            !invoicing.failed &&
              invoicing.status?.enabled &&
              invoicing.status.module
          )
        );
        setInvoicingStatusError(invoicing.failed);
      })
      .catch((err: unknown) => {
        setSale(null);
        if ((err as ApiError).code === "SALE_NOT_FOUND") {
          setNotFound(true);
        } else {
          setLoadError(true);
        }
      })
      .finally(() => setLoading(false));
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  const formatDate = (value: string) =>
    new Intl.DateTimeFormat(i18n.language, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(value));

  if (loading) {
    return (
      <div className="space-y-4">
        <CardSkeleton />
        <CardSkeleton />
      </div>
    );
  }

  if (loadError) {
    return (
      <EmptyState
        action={
          <Button onClick={load} variant="secondary">
            {t("retry")}
          </Button>
        }
        description={t("sales.load_failed_desc")}
        icon="error"
        title={t("sales.load_failed")}
      />
    );
  }

  if (!sale || notFound) {
    return (
      <EmptyState
        action={
          <Link to="/sales">
            <Button variant="secondary">{t("sales.back_to_sales")}</Button>
          </Link>
        }
        description={t("sales.not_found_desc")}
        icon="receipt_long"
        title={t("sales.not_found")}
      />
    );
  }

  const state = invoiceState(sale);

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <Link
            className="inline-flex items-center gap-1 font-medium text-link text-sm hover:underline"
            to="/sales"
          >
            <Icon name="arrow_back" size="sm" />
            {t("sales.back_to_sales")}
          </Link>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <h2 className="font-extrabold font-headline text-2xl text-on-surface tracking-tight md:text-3xl">
              {sale.saleCode}
            </h2>
            <SaleStateBadge state={state} />
          </div>
          <p className="mt-1 text-on-surface-variant text-sm">
            {formatDate(sale.createdAt)}
            {sale.createdBy?.name ? ` · ${sale.createdBy.name}` : ""}
          </p>
        </div>
        {!sale.invoiceDocId && invoicingActive && canIssue && (
          <SaleInvoiceAction
            onChanged={load}
            onOutcomeUnknown={() =>
              setSale((current) =>
                current ? { ...current, invoiceOutcomeUnknown: true } : current
              )
            }
            outcomeUnknown={sale.invoiceOutcomeUnknown}
            saleId={sale.id}
            size="md"
          />
        )}
      </div>

      <InvoiceSection
        formatDate={formatDate}
        invoicingActive={invoicingActive}
        invoicingStatusError={invoicingStatusError}
        onChanged={load}
        sale={sale}
        state={state}
      />

      <div className="grid gap-5 lg:grid-cols-[1fr_320px]">
        <ItemsSection sale={sale} />
        <div className="space-y-5">
          <CustomerSection sale={sale} />
          <PaymentsSection sale={sale} />
        </div>
      </div>
    </div>
  );
}
