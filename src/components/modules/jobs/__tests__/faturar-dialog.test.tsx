// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => undefined },
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));
vi.mock("@/i18n", () => ({ default: { t: (key: string) => key } }));

vi.mock("@/hooks/use-format-currency", () => ({
  useFormatCurrency: () => (value: number) => `€${value.toFixed(2)}`,
}));
vi.mock("@/hooks/use-modal-effects", () => ({
  useModalEffects: () => undefined,
}));

const mocks = vi.hoisted(() => ({
  fetchInvoicingSettings: vi.fn().mockResolvedValue({}),
  fetchParts: vi.fn().mockResolvedValue({}),
  fetchPayments: vi.fn().mockResolvedValue({ payments: [] }),
}));

vi.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      fetchInvoicingSettings: mocks.fetchInvoicingSettings,
      invoicingSettings: { normalRatePercent: 23 },
    }),
}));
vi.mock("@/stores/parts-catalog", () => ({
  usePartsCatalogStore: () => ({
    fetchParts: mocks.fetchParts,
    parts: [],
  }),
}));
vi.mock("@/stores/jobs", () => ({
  useJobsStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector({}),
    {
      getState: () => ({
        fetchPayments: mocks.fetchPayments,
      }),
    }
  ),
}));
vi.mock("@/lib/api-invoicing", () => ({
  downloadInvoicePdf: vi.fn(),
  issueJobInvoice: vi.fn(),
  sendInvoiceEmail: vi.fn(),
}));

import FaturarDialog from "../faturar-dialog";

const job = {
  balanceDue: 123,
  customerEmail: null,
  customerName: "Cliente",
  depositAmount: 0,
  deviceModel: "iPhone 12",
  id: "job-1",
  jobCode: "R-1",
  lines: [
    {
      kind: "repair" as const,
      name: "Ecrã",
      quantity: 1,
      total: 123,
      unitPrice: 123,
    },
  ],
  status: "DONE",
};

describe("FaturarDialog — teto do desconto absoluto", () => {
  it("mostra o aviso e pré-visualiza o desconto truncado ao total sem IVA", () => {
    render(
      <FaturarDialog job={job} onChanged={vi.fn()} onClose={vi.fn()} open />
    );

    fireEvent.change(screen.getByLabelText("faturar.discount_title"), {
      target: { value: "absolute" },
    });
    fireEvent.change(screen.getByPlaceholderText("5,00"), {
      target: { value: "110" },
    });

    expect(screen.getByText("faturar.discount_capped_net")).toBeInTheDocument();
    expect(screen.getByText("−€100.00")).toBeInTheDocument();
    // 123 € brutos − 100 € de desconto → saldo de 23 €.
    expect(screen.getByText("€23.00")).toBeInTheDocument();
  });
});
