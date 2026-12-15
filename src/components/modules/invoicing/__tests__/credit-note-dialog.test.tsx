// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  canManageStock: { value: true },
  createSaleCreditNote: vi.fn(),
  fetchCreditNotesOfDocument: vi.fn(),
  fetchInvoiceDocument: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: {
    error: mocks.toastError,
    success: mocks.toastSuccess,
    warning: mocks.toastWarning,
  },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock("@/hooks/use-can", () => ({
  useCan: (permissions: { parts?: string[] }) =>
    permissions.parts?.includes("manageCatalog")
      ? mocks.canManageStock.value
      : true,
}));

vi.mock("@/hooks/use-format-currency", () => ({
  useFormatCurrency: () => (value: number) => `€${value.toFixed(2)}`,
}));

vi.mock("@/hooks/use-modal-effects", () => ({
  useModalEffects: vi.fn(),
}));

vi.mock("@/lib/api-invoicing", () => ({
  createJobCreditNote: vi.fn(),
  createSaleCreditNote: mocks.createSaleCreditNote,
  fetchCreditNotesOfDocument: mocks.fetchCreditNotesOfDocument,
  fetchInvoiceDocument: mocks.fetchInvoiceDocument,
}));

import CreditNoteDialog from "../credit-note-dialog";

const baseProps = {
  docId: "doc-1",
  docType: "FR" as const,
  entityId: "sale-1",
  entityKind: "sale" as const,
  onChanged: vi.fn(),
  onClose: vi.fn(),
  open: true,
  payments: [
    { amount: 30, method: "CASH" },
    { amount: 20, method: "CARD" },
  ],
};

describe("CreditNoteDialog — PR A", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canManageStock.value = true;
    mocks.createSaleCreditNote.mockResolvedValue({
      creditDocNumber: "NC 1",
      status: "issued",
    });
    mocks.fetchCreditNotesOfDocument.mockResolvedValue([]);
    mocks.fetchInvoiceDocument.mockResolvedValue({
      lines: [
        {
          description: "Serviço",
          quantity: 1,
          taxRateValue: 0,
          unitPriceNet: 30,
        },
        {
          description: "Equipamento",
          quantity: 1,
          taxRateValue: 0,
          unitPriceNet: 70,
        },
      ],
      netTotal: 100,
      taxTotal: 0,
    });
  });

  it("mostra antes de confirmar o reembolso estimado quando há dinheiro a devolver", async () => {
    render(<CreditNoteDialog {...baseProps} />);

    expect(
      await screen.findByText("credit_note.refund_preview")
    ).toBeInTheDocument();
  });

  it("mostra antes de confirmar quando não há reembolso e a dívida desce", async () => {
    render(
      <CreditNoteDialog
        {...baseProps}
        payments={[{ amount: 20, method: "CASH" }]}
      />
    );
    fireEvent.click(await screen.findByLabelText("Serviço"));

    expect(
      await screen.findByText("credit_note.no_refund_preview")
    ).toBeInTheDocument();
  });

  it("pergunta o método do reembolso quando a venda foi paga por mais de um método", async () => {
    render(<CreditNoteDialog {...baseProps} />);

    const select = (await screen.findByLabelText(
      "credit_note.refund_method"
    )) as HTMLSelectElement;
    expect(select.value).toBe("CASH");

    fireEvent.change(
      screen.getByPlaceholderText("credit_note.reason_placeholder"),
      {
        target: { value: "Devolução" },
      }
    );
    fireEvent.click(screen.getByText("credit_note.confirm"));

    await waitFor(() =>
      expect(mocks.createSaleCreditNote).toHaveBeenCalledWith(
        "sale-1",
        expect.objectContaining({ refundMethod: "CASH" })
      )
    );
    await waitFor(() => expect(baseProps.onClose).toHaveBeenCalled());
  });

  it("o método por omissão é o líquido — numerário já reembolsado não conta", async () => {
    render(
      <CreditNoteDialog
        {...baseProps}
        payments={[
          { amount: 60, method: "CASH" },
          { amount: 40, method: "CARD" },
          { amount: -60, method: "CASH" },
        ]}
      />
    );

    const select = (await screen.findByLabelText(
      "credit_note.refund_method"
    )) as HTMLSelectElement;
    expect(select.value).toBe("CARD");
  });

  it("agregados inválidos escondem a pré-visualização monetária", async () => {
    mocks.fetchInvoiceDocument.mockResolvedValue({
      lines: [
        {
          description: "Serviço",
          quantity: 1,
          taxRateValue: 23,
          unitPriceNet: 100,
        },
      ],
      netTotal: " ",
      taxTotal: 23,
    });
    render(<CreditNoteDialog {...baseProps} />);

    // As linhas carregam e a seleção funciona, mas sem totais fiáveis não
    // se mostra reembolso nem saldo — o servidor falha fechado igualmente.
    await screen.findByText("Serviço");
    expect(screen.queryByText("credit_note.refund_preview")).toBeNull();
    expect(screen.queryByText("credit_note.no_refund_preview")).toBeNull();
  });

  it("mostra configuração desatualizada com ação para definições", async () => {
    mocks.createSaleCreditNote.mockRejectedValueOnce({
      code: "INVOICING_CONFIG_STALE",
      details: { fields: ["paymentMethod"] },
      message: "texto interno do serviço que não pode aparecer",
    });
    render(<CreditNoteDialog {...baseProps} />);

    fireEvent.change(
      await screen.findByPlaceholderText("credit_note.reason_placeholder"),
      { target: { value: "Devolução" } }
    );
    fireEvent.click(screen.getByText("credit_note.confirm"));

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.toastError).toHaveBeenCalledWith(
      "invoicing.config_stale_title invoicing.config_stale_payment_method invoicing.config_stale_retry",
      expect.objectContaining({
        action: expect.objectContaining({
          label: "invoicing.config_stale_open_settings",
        }),
        duration: Number.POSITIVE_INFINITY,
      })
    );
    expect(JSON.stringify(mocks.toastError.mock.calls)).not.toContain(
      "texto interno do serviço que não pode aparecer"
    );
  });

  it("sem permissão de stock a opção fica desativada e explica o motivo", async () => {
    mocks.canManageStock.value = false;
    render(<CreditNoteDialog {...baseProps} />);

    expect(
      await screen.findByText("credit_note.return_stock_no_permission")
    ).toBeInTheDocument();
    const stockCheckbox = screen
      .getAllByRole("checkbox")
      .at(-1) as HTMLInputElement;
    expect(stockCheckbox.disabled).toBe(true);
    expect(stockCheckbox.checked).toBe(false);
  });
});
