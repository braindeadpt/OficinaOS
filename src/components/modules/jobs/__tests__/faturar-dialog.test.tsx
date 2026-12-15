// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
  apiGet: vi.fn(),
  fetchInvoicingSettings: vi.fn().mockResolvedValue(true),
  invoicingSettings: { normalRatePercent: 23 } as Record<string, unknown>,
  fetchParts: vi.fn().mockResolvedValue({}),
  fetchPayments: vi.fn().mockResolvedValue({ payments: [] }),
}));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    Link: ({
      children,
      to,
      ...props
    }: {
      children: React.ReactNode;
      to: string;
    }) => (
      <a href={to} {...props}>
        {children}
      </a>
    ),
  };
});

vi.mock("@/stores/settings", () => ({
  useSettingsStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) =>
      selector({
        fetchInvoicingSettings: mocks.fetchInvoicingSettings,
        invoicingSettings: mocks.invoicingSettings,
      }),
    {
      getState: () => ({ error: null }),
    }
  ),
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
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    default: { get: mocks.apiGet },
  };
});

vi.mock("@/lib/api-invoicing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-invoicing")>();
  return {
    ...actual,
    fetchInvoicingStatus: vi.fn().mockResolvedValue({
      emailAvailable: true,
      enabled: true,
      module: true,
    }),
    issueJobInvoice: vi.fn(),
    sendInvoiceEmail: vi.fn(),
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

import { issueJobInvoice } from "@/lib/api-invoicing";
import FaturarDialog from "../faturar-dialog";

const INVOICE_FIELD_DOCUMENT_SET_TEXT = /invoice_field_error\.documentSet/;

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

function blankWindow(): Window {
  const win = {
    closed: false,
    location: { href: "about:blank" },
    opener: null,
  } as {
    closed: boolean;
    close?: () => void;
    location: { href: string };
    opener: null;
  };
  win.close = vi.fn(() => {
    win.closed = true;
  });
  return win as unknown as Window;
}

function pdfResponse() {
  return {
    data: new Blob(["pdf"], { type: "application/pdf" }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.apiGet.mockReset();
  mocks.fetchInvoicingSettings.mockResolvedValue(true);
  mocks.invoicingSettings = { normalRatePercent: 23 };
  vi.spyOn(window, "open").mockReturnValue(null);
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn().mockReturnValue("blob:invoice"),
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: vi.fn(),
  });
});

describe("FaturarDialog — fatura pendente", () => {
  it("mostra pendente e transforma a ação em Tentar de novo", async () => {
    vi.mocked(issueJobInvoice).mockRejectedValueOnce({
      code: "INVOICING_OUTCOME_UNKNOWN",
    });
    mocks.fetchPayments.mockResolvedValueOnce({
      payments: [{ amount: 123, id: "p1", method: "CASH" }],
    });
    render(
      <FaturarDialog
        job={{ ...job, balanceDue: 0 }}
        onChanged={vi.fn()}
        onClose={vi.fn()}
        open
      />
    );

    const issueButton = await screen.findByRole("button", {
      name: "faturar.issue_button",
    });
    await waitFor(() => expect(issueButton).toBeEnabled());
    fireEvent.click(issueButton);

    expect(
      await screen.findByText("errors.invoice_outcome_unknown")
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "invoicing.retry_pending" })
    ).toBeInTheDocument();
  });

  it.each([
    "ECONNABORTED",
    "ERR_NETWORK",
  ])("um erro sem resposta (%s) também fica pendente", async (code) => {
    vi.mocked(issueJobInvoice).mockRejectedValueOnce({ code });
    mocks.fetchPayments.mockResolvedValueOnce({
      payments: [{ amount: 123, id: "p1", method: "CASH" }],
    });
    render(
      <FaturarDialog
        job={{ ...job, balanceDue: 0 }}
        onChanged={vi.fn()}
        onClose={vi.fn()}
        open
      />
    );

    const issueButton = await screen.findByRole("button", {
      name: "faturar.issue_button",
    });
    await waitFor(() => expect(issueButton).toBeEnabled());
    fireEvent.click(issueButton);

    expect(
      await screen.findByText("errors.invoice_outcome_unknown")
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "invoicing.retry_pending" })
    ).toBeInTheDocument();
  });

  it("mostra a linha traduzida do campo recusado e nunca texto do fornecedor", async () => {
    vi.mocked(issueJobInvoice).mockRejectedValueOnce({
      code: "INVOICING_PROVIDER_FAILED",
      details: { fields: ["customer_tax_id"], kind: "validation" },
      message: "texto interno do fornecedor que nao pode aparecer",
    });
    mocks.fetchPayments.mockResolvedValueOnce({
      payments: [{ amount: 123, id: "p1", method: "CASH" }],
    });
    render(
      <FaturarDialog
        job={{ ...job, balanceDue: 0 }}
        onChanged={vi.fn()}
        onClose={vi.fn()}
        open
      />
    );

    const issueButton = await screen.findByRole("button", {
      name: "faturar.issue_button",
    });
    await waitFor(() => expect(issueButton).toBeEnabled());
    fireEvent.click(issueButton);

    expect(
      await screen.findByText("invoice_field_error.customer_tax_id")
    ).toBeInTheDocument();
    expect(
      screen.queryByText("texto interno do fornecedor que nao pode aparecer")
    ).not.toBeInTheDocument();
  });

  it("mostra configuração desatualizada com ação para definições e sem campos de fornecedor", async () => {
    vi.mocked(issueJobInvoice).mockRejectedValueOnce({
      code: "INVOICING_CONFIG_STALE",
      details: { fields: ["documentSet", "tax"] },
      message: "texto interno do serviço que não pode aparecer",
    });
    mocks.fetchPayments.mockResolvedValueOnce({
      payments: [{ amount: 123, id: "p1", method: "CASH" }],
    });
    render(
      <FaturarDialog
        job={{ ...job, balanceDue: 0 }}
        onChanged={vi.fn()}
        onClose={vi.fn()}
        open
      />
    );

    const issueButton = await screen.findByRole("button", {
      name: "faturar.issue_button",
    });
    await waitFor(() => expect(issueButton).toBeEnabled());
    fireEvent.click(issueButton);

    expect(
      await screen.findByText(
        "invoicing.config_stale_title invoicing.config_stale_document_set invoicing.config_stale_tax invoicing.config_stale_retry"
      )
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "invoicing.config_stale_open_settings" })
    ).toHaveAttribute("href", "/settings?tab=cloud");
    expect(
      screen.queryByText(INVOICE_FIELD_DOCUMENT_SET_TEXT)
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("texto interno do serviço que não pode aparecer")
    ).not.toBeInTheDocument();
  });

  it("mantém o aviso pendente quando o retry falha com outro erro", async () => {
    vi.mocked(issueJobInvoice)
      .mockRejectedValueOnce({ code: "INVOICING_OUTCOME_UNKNOWN" })
      .mockRejectedValueOnce(new Error("falha definitiva"));
    mocks.fetchPayments.mockResolvedValueOnce({
      payments: [{ amount: 123, id: "p1", method: "CASH" }],
    });
    render(
      <FaturarDialog
        job={{ ...job, balanceDue: 0 }}
        onChanged={vi.fn()}
        onClose={vi.fn()}
        open
      />
    );

    const issueButton = await screen.findByRole("button", {
      name: "faturar.issue_button",
    });
    await waitFor(() => expect(issueButton).toBeEnabled());
    fireEvent.click(issueButton);

    const retryButton = await screen.findByRole("button", {
      name: "invoicing.retry_pending",
    });
    await waitFor(() => expect(retryButton).toBeEnabled());
    fireEvent.click(retryButton);

    await waitFor(() => expect(issueJobInvoice).toHaveBeenCalledTimes(2));
    expect(
      screen.getByText("errors.invoice_outcome_unknown")
    ).toBeInTheDocument();
    expect(screen.queryByText("faturar.issue_failed")).not.toBeInTheDocument();
  });

  it("uma recusa stale validada no retry substitui o aviso pendente", async () => {
    vi.mocked(issueJobInvoice)
      .mockRejectedValueOnce({ code: "INVOICING_OUTCOME_UNKNOWN" })
      .mockRejectedValueOnce({
        code: "INVOICING_CONFIG_STALE",
        details: { fields: ["tax"] },
        message: "texto interno do serviço que não pode aparecer",
      });
    mocks.fetchPayments.mockResolvedValueOnce({
      payments: [{ amount: 123, id: "p1", method: "CASH" }],
    });
    render(
      <FaturarDialog
        job={{ ...job, balanceDue: 0 }}
        onChanged={vi.fn()}
        onClose={vi.fn()}
        open
      />
    );

    const issueButton = await screen.findByRole("button", {
      name: "faturar.issue_button",
    });
    await waitFor(() => expect(issueButton).toBeEnabled());
    fireEvent.click(issueButton);

    const retryButton = await screen.findByRole("button", {
      name: "invoicing.retry_pending",
    });
    await waitFor(() => expect(retryButton).toBeEnabled());
    fireEvent.click(retryButton);

    await waitFor(() => expect(issueJobInvoice).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByText(
        "invoicing.config_stale_title invoicing.config_stale_tax invoicing.config_stale_retry"
      )
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "invoicing.config_stale_open_settings" })
    ).toHaveAttribute("href", "/settings?tab=cloud");
    expect(
      screen.queryByText("errors.invoice_outcome_unknown")
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "invoicing.retry_pending" })
    ).not.toBeInTheDocument();
  });
});

describe("FaturarDialog — teto do desconto absoluto", () => {
  it("mostra o aviso e pré-visualiza o desconto truncado ao total sem IVA", async () => {
    render(
      <FaturarDialog job={job} onChanged={vi.fn()} onClose={vi.fn()} open />
    );

    fireEvent.change(screen.getByLabelText("faturar.discount_title"), {
      target: { value: "absolute" },
    });
    fireEvent.change(screen.getByPlaceholderText("5,00"), {
      target: { value: "110" },
    });

    // o aviso só aparece depois do refresh das definições desta abertura
    // concluir — enquanto está pendente, o desconto absoluto fica bloqueado
    expect(
      await screen.findByText("faturar.discount_capped_net")
    ).toBeInTheDocument();
    expect(screen.getByText("−€100.00")).toBeInTheDocument();
    // 123 € brutos − 100 € de desconto → saldo de 23 €.
    expect(screen.getByText("€23.00")).toBeInTheDocument();
  });

  it("bloqueia o desconto absoluto enquanto o refresh da taxa não conclui", async () => {
    mocks.fetchInvoicingSettings.mockReturnValueOnce(new Promise(() => null));
    render(
      <FaturarDialog job={job} onChanged={vi.fn()} onClose={vi.fn()} open />
    );

    fireEvent.change(screen.getByLabelText("faturar.discount_title"), {
      target: { value: "absolute" },
    });

    // mesmo com taxa em cache na store, o refresh pendente desta abertura
    // bloqueia o desconto absoluto — a taxa em cache não é prova de frescura
    expect(
      await screen.findByText("faturar.discount_rate_unavailable")
    ).toBeInTheDocument();
  });

  it("ignora um refresh ultrapassado e bloqueia pagamentos com taxa por confirmar", async () => {
    const first = deferred<boolean>();
    const second = deferred<boolean>();
    mocks.fetchInvoicingSettings
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    render(
      <FaturarDialog job={job} onChanged={vi.fn()} onClose={vi.fn()} open />
    );

    fireEvent.change(screen.getByLabelText("faturar.discount_title"), {
      target: { value: "absolute" },
    });
    fireEvent.change(screen.getByPlaceholderText("5,00"), {
      target: { value: "110" },
    });
    fireEvent.change(screen.getByPlaceholderText("23,00"), {
      target: { value: "20" },
    });
    expect(
      await screen.findByText("faturar.discount_rate_unavailable")
    ).toBeInTheDocument();
    expect(screen.getByText("faturar.payment_register")).toBeDisabled();

    fireEvent.click(screen.getByText("retry"));
    await act(async () => first.resolve(false));
    // A resposta ultrapassada não marca esta abertura como válida enquanto
    // o segundo refresh ainda está pendente.
    expect(
      screen.getByText("faturar.discount_rate_unavailable")
    ).toBeInTheDocument();
    expect(screen.getByText("faturar.payment_register")).toBeDisabled();

    await act(async () => second.resolve(true));
    await waitFor(() =>
      expect(
        screen.queryByText("faturar.discount_rate_unavailable")
      ).not.toBeInTheDocument()
    );
    expect(screen.getByText("faturar.payment_register")).toBeEnabled();
  });
});

describe("FaturarDialog — imposto de faturação em falta", () => {
  it("desativa Emitir e liga o motivo a Definições → Faturação", async () => {
    mocks.invoicingSettings = {
      enabled: true,
      module: true,
      normalRatePercent: 23,
      provider: "moloni",
      status: "connected",
      taxExternalId: "",
    };
    mocks.fetchPayments.mockResolvedValueOnce({
      payments: [{ amount: 123, id: "p1", method: "CASH" }],
    });
    render(
      <FaturarDialog
        job={{ ...job, balanceDue: 0 }}
        onChanged={vi.fn()}
        onClose={vi.fn()}
        open
      />
    );

    const issueButton = await screen.findByRole("button", {
      name: "faturar.issue_button",
    });
    expect(issueButton).toBeDisabled();
    const links = screen.getAllByRole("link", {
      name: "errors.invoicing_tax_not_selected",
    });
    expect(links[0]).toHaveAttribute("href", "/settings?tab=cloud");
  });

  it("o erro do servidor mostra a mensagem com link para a secção", async () => {
    vi.mocked(issueJobInvoice).mockRejectedValueOnce({
      code: "INVOICING_TAX_NOT_SELECTED",
      message: "errors.invoicing_tax_not_selected",
    });
    mocks.fetchPayments.mockResolvedValueOnce({
      payments: [{ amount: 123, id: "p1", method: "CASH" }],
    });
    render(
      <FaturarDialog
        job={{ ...job, balanceDue: 0 }}
        onChanged={vi.fn()}
        onClose={vi.fn()}
        open
      />
    );

    const issueButton = await screen.findByRole("button", {
      name: "faturar.issue_button",
    });
    await waitFor(() => expect(issueButton).toBeEnabled());
    fireEvent.click(issueButton);

    const link = await screen.findByRole("link", {
      name: "errors.invoicing_tax_not_selected",
    });
    expect(link).toHaveAttribute("href", "/settings?tab=cloud");
  });
});

describe("FaturarDialog — PDF da fatura", () => {
  async function renderIssuedPdfButton() {
    vi.mocked(issueJobInvoice).mockResolvedValueOnce({
      docId: "doc-1",
      docType: "FR",
      emailRefused: false,
      number: "FR 1",
      permalink: null,
      settled: true,
    });
    mocks.fetchPayments.mockResolvedValueOnce({
      payments: [{ amount: 123, id: "p1", method: "CASH" }],
    });
    const renderResult = render(
      <FaturarDialog
        job={{ ...job, balanceDue: 0 }}
        onChanged={vi.fn()}
        onClose={vi.fn()}
        open
      />
    );

    const issueButton = await screen.findByRole("button", {
      name: "faturar.issue_button",
    });
    await waitFor(() => expect(issueButton).toBeEnabled());
    fireEvent.click(issueButton);
    const pdfButton = await screen.findByRole("button", {
      name: "faturar.pdf_view",
    });
    return { pdfButton, renderResult };
  }

  it("abre about:blank no clique e navega-a para o blob após o pedido", async () => {
    const win = blankWindow();
    const openSpy = vi.spyOn(window, "open").mockReturnValue(win);
    const pending = deferred<ReturnType<typeof pdfResponse>>();
    mocks.apiGet.mockReturnValueOnce(pending.promise);
    const { pdfButton, renderResult } = await renderIssuedPdfButton();

    fireEvent.click(pdfButton);

    expect(openSpy).toHaveBeenCalledWith("about:blank", "_blank");
    expect(win.location.href).toBe("about:blank");
    pending.resolve(pdfResponse());
    await waitFor(() => expect(win.location.href).toBe("blob:invoice"));
    expect(renderResult.container.querySelector("a[download]")).toBeNull();
  });

  it("fecha a janela about:blank e mostra pdf_failed quando o pedido falha", async () => {
    const win = blankWindow();
    const openSpy = vi.spyOn(window, "open").mockReturnValue(win);
    mocks.apiGet.mockRejectedValueOnce(new Error("provider down"));
    const { pdfButton } = await renderIssuedPdfButton();

    fireEvent.click(pdfButton);

    expect(openSpy).toHaveBeenCalledWith("about:blank", "_blank");
    expect(await screen.findByText("faturar.pdf_failed")).toBeInTheDocument();
    expect(win.close).toHaveBeenCalled();
  });

  it("mostra ligação para o blob quando window.open devolve null", async () => {
    mocks.apiGet.mockResolvedValueOnce(pdfResponse());
    const { pdfButton } = await renderIssuedPdfButton();

    fireEvent.click(pdfButton);

    const link = await screen.findByRole("link", {
      name: "faturar.pdf_open_link",
    });
    expect(link).toHaveAttribute("href", "blob:invoice");
  });

  it("mostra erro de rascunho quando o PDF ainda não está final", async () => {
    mocks.apiGet.mockRejectedValueOnce({
      response: { data: { code: "INVOICING_DOCUMENT_DRAFT" } },
    });
    const { pdfButton } = await renderIssuedPdfButton();

    fireEvent.click(pdfButton);

    expect(
      await screen.findByText("errors.invoicing_document_draft")
    ).toBeInTheDocument();
  });
});
