// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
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

vi.mock("@/components/modules/invoicing/sale-invoice-action", () => ({
  default: ({ outcomeUnknown }: { outcomeUnknown?: boolean }) => (
    <button type="button">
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

import SalesPage from "../sales/index";

const FROM_DATE_QUERY = /from=\d{4}-\d{2}-\d{2}/;
const ISO_DATE_VALUE = /^\d{4}-\d{2}-\d{2}$/;

function sale(overrides: Record<string, unknown>) {
  return {
    createdAt: "2026-03-10T10:00:00Z",
    customer: { id: "c1", name: "Ana", phone: "910000000" },
    id: "s1",
    invoiceDocId: null,
    invoiceNumber: null,
    saleCode: "VND-1",
    total: 25,
    ...overrides,
  };
}

function renderPage(initialEntry = "/sales") {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <SalesPage />
    </MemoryRouter>
  );
}

describe("Sales list", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchInvoicingStatus.mockResolvedValue({
      emailAvailable: true,
      enabled: true,
      module: true,
    });
  });

  it("renders uninvoiced, unknown and invoiced states distinctly", async () => {
    mocks.get.mockResolvedValue({
      data: {
        nextCursor: null,
        sales: [
          sale({ id: "s-uninvoiced", saleCode: "VND-OPEN" }),
          sale({
            id: "s-unknown",
            invoiceOutcomeUnknown: true,
            saleCode: "VND-UNKNOWN",
          }),
          sale({
            id: "s-invoiced",
            invoiceDocId: "doc-1",
            invoiceNumber: "FR 2026/1",
            saleCode: "VND-DONE",
          }),
        ],
      },
    });

    renderPage();

    expect(
      await screen.findAllByText("sales.status_uninvoiced")
    ).not.toHaveLength(0);
    expect(screen.getAllByText("sales.status_unknown")).not.toHaveLength(0);
    expect(screen.getAllByText("sales.status_invoiced")).not.toHaveLength(0);
    expect(
      screen.getAllByRole("button", { name: "sales.issue_invoice" })
    ).toHaveLength(2); // desktop + mobile row for the same sale
    expect(
      screen.getAllByRole("button", { name: "sales.verify_invoice" })
    ).toHaveLength(2);
  });

  it("uses the server-side uninvoiced filter with a visible 30-day default", async () => {
    mocks.get.mockResolvedValue({
      data: { nextCursor: null, sales: [], total: 0 },
    });

    renderPage("/sales?invoiced=false");

    await waitFor(() => expect(mocks.get).toHaveBeenCalled());
    const url = mocks.get.mock.calls[0][0] as string;
    expect(url).toContain("invoiced=false");
    expect(url).toMatch(FROM_DATE_QUERY);
    expect(await screen.findByLabelText("sales.filter_label")).toHaveValue(
      "uninvoiced"
    );
    expect(screen.getByLabelText("sales.from_date")).toBeInTheDocument();
    expect(screen.getByLabelText("sales.to_date")).toBeInTheDocument();
  });

  it("keeps the visible default from-date when the input is cleared", async () => {
    mocks.get.mockResolvedValue({
      data: { nextCursor: null, sales: [], total: 0 },
    });

    renderPage("/sales?invoiced=false");

    const input = await screen.findByLabelText("sales.from_date");
    fireEvent.change(input, { target: { value: "" } });

    await waitFor(() =>
      expect((input as HTMLInputElement).value).toMatch(ISO_DATE_VALUE)
    );
  });

  it("shows the empty state for the uninvoiced filter", async () => {
    mocks.get.mockResolvedValue({
      data: { nextCursor: null, sales: [], total: 0 },
    });

    renderPage("/sales?invoiced=false");

    expect(
      await screen.findByText("sales.empty_uninvoiced")
    ).toBeInTheDocument();
  });

  it("hides invoice actions when the invoicing module is inactive", async () => {
    mocks.fetchInvoicingStatus.mockResolvedValue({
      emailAvailable: false,
      enabled: false,
      module: false,
    });
    mocks.get.mockResolvedValue({
      data: { nextCursor: null, sales: [sale({})] },
    });

    renderPage();

    expect((await screen.findAllByText("VND-1")).length).toBeGreaterThan(0);
    expect(
      screen.queryByRole("button", { name: "sales.issue_invoice" })
    ).not.toBeInTheDocument();
  });
});
