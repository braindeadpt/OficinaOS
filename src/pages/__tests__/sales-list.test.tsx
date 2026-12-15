// @vitest-environment jsdom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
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

import SalesPage from "../sales/index";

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

  it("uses the server-side uninvoiced filter with a visible shop-date default", async () => {
    mocks.get.mockResolvedValue({
      data: {
        defaultFrom: "2026-02-14",
        nextCursor: null,
        sales: [],
        total: 0,
      },
    });

    renderPage("/sales?invoiced=false");

    await waitFor(() => expect(mocks.get).toHaveBeenCalled());
    const url = mocks.get.mock.calls[0][0] as string;
    expect(url).toContain("invoiced=false");
    expect(url).not.toContain("from=");
    expect(await screen.findByLabelText("sales.filter_label")).toHaveValue(
      "uninvoiced"
    );
    expect(screen.getByLabelText("sales.from_date")).toHaveValue("2026-02-14");
    expect(screen.getByLabelText("sales.to_date")).toBeInTheDocument();
  });

  it("keeps the visible default from-date when the input is cleared", async () => {
    mocks.get.mockResolvedValue({
      data: {
        defaultFrom: "2026-02-14",
        nextCursor: null,
        sales: [],
        total: 0,
      },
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

  it("marks every action and badge as unknown when issuance becomes ambiguous", async () => {
    mocks.get.mockResolvedValue({
      data: { nextCursor: null, sales: [sale({})] },
    });

    renderPage();

    const actions = await screen.findAllByRole("button", {
      name: "sales.issue_invoice",
    });
    fireEvent.click(actions[0]);

    expect(await screen.findAllByText("sales.status_unknown")).not.toHaveLength(
      0
    );
    expect(
      screen.getAllByRole("button", { name: "sales.verify_invoice" })
    ).toHaveLength(2);
  });

  it("shows the date-range error without calling the API", async () => {
    mocks.get.mockResolvedValue({
      data: { nextCursor: null, sales: [], total: 0 },
    });

    renderPage("/sales?invoiced=false");

    const fromInput = await screen.findByLabelText("sales.from_date");
    const toInput = screen.getByLabelText("sales.to_date");
    fireEvent.change(fromInput, { target: { value: "2026-03-10" } });
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
    mocks.get.mockClear();

    fireEvent.change(toInput, { target: { value: "2026-03-01" } });

    expect(
      await screen.findByText("validations.invalid_date_range")
    ).toBeInTheDocument();
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it("does not paginate while the date range is invalid", async () => {
    mocks.get.mockResolvedValue({
      data: { nextCursor: "cursor-1", sales: [sale({})], total: 1 },
    });

    renderPage("/sales?invoiced=false");

    expect(
      await screen.findByRole("button", { name: "sales.load_more" })
    ).toBeInTheDocument();
    const fromInput = screen.getByLabelText("sales.from_date");
    const toInput = screen.getByLabelText("sales.to_date");
    fireEvent.change(fromInput, { target: { value: "2026-03-10" } });
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
    mocks.get.mockClear();

    fireEvent.change(toInput, { target: { value: "2026-03-01" } });
    expect(
      await screen.findByText("validations.invalid_date_range")
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "sales.load_more" }));

    expect(mocks.get).not.toHaveBeenCalled();
  });

  it("ignores a response from before the current filter", async () => {
    let resolveFirst: ((value: { data: unknown }) => void) | undefined;
    let resolveSecond: ((value: { data: unknown }) => void) | undefined;
    mocks.get
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          })
      );

    renderPage();

    const filter = await screen.findByLabelText("sales.filter_label");
    fireEvent.change(filter, { target: { value: "uninvoiced" } });
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));

    await act(async () => {
      resolveSecond?.({
        data: {
          nextCursor: null,
          sales: [sale({ id: "s-new", saleCode: "VND-NEW" })],
          total: 1,
        },
      });
      await Promise.resolve();
    });
    expect((await screen.findAllByText("VND-NEW")).length).toBeGreaterThan(0);

    await act(async () => {
      resolveFirst?.({
        data: {
          nextCursor: null,
          sales: [sale({ id: "s-old", saleCode: "VND-OLD" })],
        },
      });
      await Promise.resolve();
    });

    expect(screen.queryByText("VND-OLD")).not.toBeInTheDocument();
    expect((await screen.findAllByText("VND-NEW")).length).toBeGreaterThan(0);
  });

  it("shows the inactive-module state instead of an empty uninvoiced result", async () => {
    mocks.get.mockResolvedValue({
      data: { invoicingInactive: true, nextCursor: null, sales: [] },
    });

    renderPage("/sales?invoiced=false");

    expect(
      await screen.findByText("sales.invoicing_inactive")
    ).toBeInTheDocument();
    expect(
      screen.queryByText("sales.empty_uninvoiced")
    ).not.toBeInTheDocument();
  });

  it("keeps a status failure separate and retries it", async () => {
    mocks.fetchInvoicingStatus.mockRejectedValueOnce(new Error("offline"));
    mocks.get.mockResolvedValue({
      data: { nextCursor: null, sales: [sale({})] },
    });

    renderPage();

    expect(
      await screen.findByText("sales.invoice_status_failed")
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "retry" }));

    await waitFor(() =>
      expect(mocks.fetchInvoicingStatus).toHaveBeenCalledTimes(2)
    );
    expect(
      screen.queryByText("sales.invoice_status_failed")
    ).not.toBeInTheDocument();
  });

  it("reloads sales after a successful status retry", async () => {
    mocks.fetchInvoicingStatus.mockRejectedValueOnce(new Error("offline"));
    mocks.get
      .mockResolvedValueOnce({
        data: { invoicingInactive: true, nextCursor: null, sales: [] },
      })
      .mockResolvedValueOnce({
        data: {
          nextCursor: null,
          sales: [sale({ id: "s-recovered", saleCode: "VND-RECOVERED" })],
          total: 1,
        },
      });

    renderPage("/sales?invoiced=false");

    expect(
      await screen.findByText("sales.invoicing_inactive")
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "retry" }));

    expect(
      (await screen.findAllByText("VND-RECOVERED")).length
    ).toBeGreaterThan(0);
    expect(
      screen.queryByText("sales.invoicing_inactive")
    ).not.toBeInTheDocument();
    expect(mocks.get).toHaveBeenCalledTimes(2);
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
