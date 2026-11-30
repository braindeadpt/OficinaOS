import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useParams } from "react-router";
import { useCan } from "@/hooks/use-can";
import api from "@/lib/api";
import { formatCurrency } from "@/lib/format";

interface InvoiceLine {
  id: string;
  isShipping: boolean;
  lineNet?: string;
  lineTax?: string;
  part?: { name: string } | null;
  partName: string;
  quantity: number;
  supplierReference: string | null;
  unitCost?: string;
  vatRate: string;
}

interface SupplierInvoiceDetail {
  atcud: string | null;
  attachmentPath: string | null;
  documentDate: string;
  documentNumber: string;
  id: string;
  lines: InvoiceLine[];
  shippingNet?: string;
  supplier?: { name: string } | null;
  totalGross?: string;
  totalNet?: string;
  totalTax?: string;
  withholdingTax: string | null;
}

const money = (value: unknown) => formatCurrency(Number(value ?? 0), "EUR");

export default function SupplierInvoiceDetailPage() {
  const { t } = useTranslation();
  const canViewCost = useCan({ parts: ["viewCost"] });
  const { id } = useParams();
  const [invoice, setInvoice] = useState<SupplierInvoiceDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const costValue = (value: unknown) => (canViewCost ? money(value) : "—");

  useEffect(() => {
    api
      .get(`/supplier-invoices/${id}`)
      .then(({ data }) => setInvoice(data.data))
      .catch(() => setMissing(true));
  }, [id]);

  if (missing) {
    return <p className="text-error">{t("errors.not_found")}</p>;
  }
  if (!invoice) {
    return (
      <div className="h-96 animate-pulse rounded-xl bg-surface-container-low" />
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <Link className="text-primary text-sm" to="/supplier-invoices">
          ← {t("supplier_invoices.back")}
        </Link>
        <h1 className="mt-2 font-extrabold font-headline text-3xl">
          {t("supplier_invoices.invoice_title", {
            number: invoice.documentNumber,
          })}
        </h1>
        <p className="text-on-surface-variant">
          {invoice.supplier?.name} ·{" "}
          {new Date(invoice.documentDate).toLocaleDateString("pt-PT")} · ATCUD{" "}
          {invoice.atcud ?? "—"}
        </p>
      </div>

      <section className="grid gap-4 rounded-2xl bg-surface-container-low p-5 md:grid-cols-5">
        <div>
          <p className="text-on-surface-variant text-xs uppercase">
            {t("supplier_invoices.total_net")}
          </p>
          <p className="font-bold text-xl">{costValue(invoice.totalNet)}</p>
        </div>
        <div>
          <p className="text-on-surface-variant text-xs uppercase">
            {t("supplier_invoices.total_tax")}
          </p>
          <p className="font-bold text-xl">{costValue(invoice.totalTax)}</p>
        </div>
        <div>
          <p className="text-on-surface-variant text-xs uppercase">
            {t("supplier_invoices.total_document")}
          </p>
          <p className="font-bold text-xl">{costValue(invoice.totalGross)}</p>
        </div>
        <div>
          <p className="text-on-surface-variant text-xs uppercase">
            {t("supplier_invoices.shipping")}
          </p>
          <p className="font-bold text-xl">{costValue(invoice.shippingNet)}</p>
        </div>
        <div>
          <p className="text-on-surface-variant text-xs uppercase">
            {t("supplier_invoices.withholding_tax")}
          </p>
          <p className="font-bold text-xl">
            {costValue(invoice.withholdingTax)}
          </p>
        </div>
      </section>

      {invoice.attachmentPath && (
        <a
          className="inline-block rounded-xl bg-primary px-4 py-3 font-bold text-on-primary"
          href={`/api/supplier-invoices/${invoice.id}/attachment`}
          rel="noreferrer"
          target="_blank"
        >
          {t("supplier_invoices.attachment_open")}
        </a>
      )}

      <section className="overflow-hidden rounded-2xl bg-surface-container-low">
        <table className="w-full text-sm">
          <thead className="bg-surface-container-high/50 text-left text-on-surface-variant">
            <tr>
              <th className="p-3">{t("supplier_invoices.part")}</th>
              <th className="p-3">
                {t("supplier_invoices.supplier_reference")}
              </th>
              <th className="p-3">{t("quantity")}</th>
              <th className="p-3">{t("supplier_invoices.unit_cost")}</th>
              <th className="p-3">{t("supplier_invoices.vat_rate")}</th>
              <th className="p-3">{t("supplier_invoices.line_net")}</th>
              <th className="p-3">{t("supplier_invoices.line_tax")}</th>
            </tr>
          </thead>
          <tbody>
            {invoice.lines.map((line) => (
              <tr className="border-border border-t" key={line.id}>
                <td className="p-3">
                  {line.isShipping
                    ? t("supplier_invoices.shipping")
                    : (line.part?.name ?? line.partName)}
                </td>
                <td className="p-3">{line.supplierReference ?? "—"}</td>
                <td className="p-3">{line.quantity}</td>
                <td className="p-3">
                  {line.unitCost === undefined ? "—" : money(line.unitCost)}
                </td>
                <td className="p-3">{Number(line.vatRate)}%</td>
                <td className="p-3">{costValue(line.lineNet)}</td>
                <td className="p-3">{costValue(line.lineTax)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
