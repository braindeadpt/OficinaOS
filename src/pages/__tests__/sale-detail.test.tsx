// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  creditNotes: vi.fn(),
  fetchInvoicingStatus: vi.fn(),
  get: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  default: { get: (...args: unknown[]) => mocks.get(...args) },
}));

vi.mock("@/lib/api-invoicing", () => ({
  fetchInvoicingStatus: (...args: unknown[]) =>
    mocks.fetchInvoicingStatus(...args),
}));

vi.mock("@/hooks/use-can", () => ({
  useCan: () => true,
}));

vi.mock("@/hooks/use-format-currency", () => ({
  useFormatCurrency: () => (value: number) => `€${value}`,
}));

vi.mock("@/components/modules/invoicing/credit-notes-section", () => ({
  default: (props: unknown) => {
    mocks.creditNotes(props);
    return <div data-testid="credit-notes-section" />;
  },
}));

vi.mock("@/components/modules/invoicing/sale-invoice-action", () => ({
  default: ({
    onOutcomeUnknown,
    outcomeUnknown,
  }: {
    onOutcomeUnknown?: () => void;
    outcomeUnknown?: boolean;
  }) => (
    <button onClick={() => onOutcomeUnknown?.()} type="button">
      {outcomeUnknown ? "sales.verify_invoice" : "sales.issue_invoice"}
    </button>
  ),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    i18n: { language: "en" },
    t: (key: string, options?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(options?.[name] ?? "")),
  }),
}));

import SaleDetailPage from "../sales/detail";

const OPEN_INVOICE_NAME = /sales.open_invoice_document/;

function detail(overrides: Record<string, unknown>) {
  return {
    createdAt: "2026-03-10T10:00:00Z",
    createdBy: { id: "u1", name: "Owner" },
    customer: { id: "c1", name: "Ana", phone: "910000000" },
    id: "s1",
    invoiceDocId: "doc-1",
    invoiceDocType: "FR",
    invoiceNumber: "FR 2026/1",
    invoicePermalink: "https://invoice.example/doc-1",
    invoicedAt: "2026-03-10T10:05:00Z",
    items: [
      {
        id: "i1",
        lineTotal: 25,
        name: "Capa",
        quantity: 1,
        unitPrice: 25,
      },
    ],
    payments: [{ amount: 25, id: "p1", method: "CASH" }],
    saleCode: "VND-1",
    total: 25,
    ...overrides,
  };
}

function renderDetail() {
  return render(
    <MemoryRouter initialEntries={["/sales/s1"]}>
      <Routes>
        <Route element={<SaleDetailPage />} path="/sales/:id" />
      </Routes>
    </MemoryRouter>
  );
}

describe("Sale detail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchInvoicingStatus.mockResolvedValue({
      emailAvailable: true,
      enabled: true,
      module: true,
    });
  });

  it("links the issued document and exposes sale credit notes outside checkout", async () => {
    mocks.get.mockResolvedValue({ data: detail({}) });

    renderDetail();

    expect(await screen.findByText("FR 2026/1")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: OPEN_INVOICE_NAME })
    ).toHaveAttribute("href", "https://invoice.example/doc-1");
    expect(screen.getByTestId("credit-notes-section")).toBeInTheDocument();
    expect(mocks.creditNotes).toHaveBeenCalledWith(
      expect.objectContaining({
        docId: "doc-1",
        docType: "FR",
        entityId: "s1",
        entityKind: "sale",
      })
    );
  });

  it("uses recovery wording and the verification action for an unknown outcome", async () => {
    mocks.get.mockResolvedValue({
      data: detail({
        invoiceDocId: null,
        invoiceDocType: null,
        invoiceNumber: null,
        invoiceOutcomeUnknown: true,
        invoicePermalink: null,
        invoicedAt: null,
      }),
    });

    renderDetail();

    expect(await screen.findByText("sales.status_unknown")).toBeInTheDocument();
    expect(screen.getByText("sales.invoice_unknown_desc")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "sales.verify_invoice" })
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("credit-notes-section")
    ).not.toBeInTheDocument();
  });

  it("turns an uninvoiced sale into the unknown state when issuance becomes ambiguous", async () => {
    mocks.get.mockResolvedValue({
      data: detail({
        invoiceDocId: null,
        invoiceDocType: null,
        invoiceNumber: null,
        invoicePermalink: null,
        invoicedAt: null,
      }),
    });

    renderDetail();

    fireEvent.click(
      await screen.findByRole("button", { name: "sales.issue_invoice" })
    );

    expect(await screen.findByText("sales.status_unknown")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "sales.verify_invoice" })
    ).toBeInTheDocument();
  });

  it("keeps an invoicing-status failure separate from an inactive module and retries it", async () => {
    mocks.fetchInvoicingStatus.mockRejectedValueOnce(new Error("offline"));
    mocks.get.mockResolvedValue({
      data: detail({
        invoiceDocId: null,
        invoiceDocType: null,
        invoiceNumber: null,
        invoicePermalink: null,
        invoicedAt: null,
      }),
    });

    renderDetail();

    expect(
      await screen.findByText("sales.invoice_status_failed")
    ).toBeInTheDocument();
    expect(
      screen.queryByText("sales.invoice_module_inactive_desc")
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "retry" }));

    await waitFor(() =>
      expect(mocks.fetchInvoicingStatus).toHaveBeenCalledTimes(2)
    );
    expect(
      await screen.findByText("sales.invoice_missing_desc")
    ).toBeInTheDocument();
  });

  it("shows a retryable load error instead of not-found for request failures", async () => {
    mocks.get
      .mockRejectedValueOnce({ code: "NETWORK_ERROR" })
      .mockResolvedValueOnce({ data: detail({}) });

    renderDetail();

    expect(await screen.findByText("sales.load_failed")).toBeInTheDocument();
    expect(screen.queryByText("sales.not_found")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "retry" }));

    expect(await screen.findByText("FR 2026/1")).toBeInTheDocument();
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
  });

  it("keeps SALE_NOT_FOUND mapped to the not-found state", async () => {
    mocks.get.mockRejectedValue({ code: "SALE_NOT_FOUND" });

    renderDetail();

    expect(await screen.findByText("sales.not_found")).toBeInTheDocument();
    expect(screen.queryByText("sales.load_failed")).not.toBeInTheDocument();
  });
});
