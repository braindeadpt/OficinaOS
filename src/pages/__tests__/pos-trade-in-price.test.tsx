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
import type { TradeIn } from "@/lib/api-trade-ins";

const mocks = vi.hoisted(() => ({
  fetchParts: vi.fn(),
  fetchTradeIns: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
  toastDismiss: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  default: {
    get: (...args: unknown[]) => mocks.get(...args),
    post: (...args: unknown[]) => mocks.post(...args),
  },
  getErrorMessage: (_err: unknown, fallback: string) => fallback,
}));

vi.mock("@/lib/api-invoicing", () => ({
  fetchInvoicingStatus: vi
    .fn()
    .mockResolvedValue({ enabled: false, module: false }),
  issueSaleInvoice: vi.fn(),
}));

vi.mock("@/lib/api-trade-ins", () => ({
  fetchAllPurchasedTradeIns: (...args: unknown[]) =>
    mocks.fetchTradeIns(...args),
}));

vi.mock("@/lib/print", () => ({
  printSaleReceipt: vi.fn(),
  usesThermalPrinter: () => true,
}));

vi.mock("@/hooks/use-can", () => ({
  useCan: () => true,
}));

vi.mock("@/hooks/use-format-currency", () => ({
  useFormatCurrency: () => (value: number) => `€${value}`,
}));

vi.mock("@/stores/parts-catalog", () => {
  const usePartsCatalogStore = Object.assign(
    () => ({
      fetchParts: mocks.fetchParts,
      isLoading: false,
      parts: [],
    }),
    {
      getState: () => ({ fetchParts: mocks.fetchParts }),
    }
  );
  return { usePartsCatalogStore };
});

vi.mock("sonner", () => ({
  toast: {
    dismiss: mocks.toastDismiss,
    error: mocks.toastError,
    success: mocks.toastSuccess,
    warning: mocks.toastWarning,
  },
}));

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: translate }),
}));

function translate(key: string, options?: Record<string, unknown>) {
  const translations: Record<string, string> = {
    cancel: "Cancelar",
    "errors.trade_in_resale_price_changed":
      "O preço desta retoma foi alterado — confirme o novo preço",
    "pos.add_payment_line": "Adicionar pagamento",
    "pos.checkout": "Finalizar",
    "pos.complete_sale": "Concluir venda",
    "pos.uninvoiced_sales_warning": "{{count}} vendas por faturar",
    close_modal: "Fechar",
  };
  const template = translations[key] ?? key;
  return template.replace(/\{\{(\w+)\}\}/g, (_, name) =>
    String(options?.[name] ?? "")
  );
}

import { fetchInvoicingStatus, issueSaleInvoice } from "@/lib/api-invoicing";
import { useSalesStore } from "@/stores/sales";
import PosPage from "../pos";

function tradeIn(resalePrice: string): TradeIn {
  return {
    code: "RET-2026-000001",
    deviceBrand: "Apple",
    deviceModel: "iPhone 12",
    id: "ti-1",
    resalePrice,
  } as TradeIn;
}

function renderPos() {
  return render(
    <MemoryRouter>
      <PosPage />
    </MemoryRouter>
  );
}

describe("POS trade-in price refresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    act(() => {
      useSalesStore.getState().clearCart();
    });
  });

  it("re-reads the resale price before checkout and blocks a stale price", async () => {
    mocks.fetchTradeIns
      .mockResolvedValueOnce([tradeIn("220.00")])
      .mockResolvedValueOnce([tradeIn("249.00")]);
    act(() => {
      useSalesStore.getState().addTradeInItem({
        name: "Apple iPhone 12 (RET-2026-000001)",
        seenResalePrice: 220,
        tradeInId: "ti-1",
        unitPrice: 220,
      });
    });

    renderPos();
    fireEvent.click(await screen.findByRole("button", { name: "Finalizar" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Adicionar pagamento" })
    );
    fireEvent.click(screen.getByRole("button", { name: "Concluir venda" }));

    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith(
        "O preço desta retoma foi alterado — confirme o novo preço"
      );
    });
    expect(mocks.fetchTradeIns).toHaveBeenCalledTimes(2);
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("does not re-read trade-ins before checkout without trade-in lines", async () => {
    mocks.fetchTradeIns.mockResolvedValue([]);
    let tradeInCallsAtPost = -1;
    mocks.post.mockImplementation(() => {
      tradeInCallsAtPost = mocks.fetchTradeIns.mock.calls.length;
      return Promise.resolve({
        data: { id: "sale-1", saleCode: "SALE-2026-000001" },
      });
    });
    mocks.get.mockResolvedValue({
      data: { id: "sale-1", saleCode: "SALE-2026-000001" },
    });
    act(() => {
      useSalesStore.getState().addCustomItem({
        name: "Capa",
        quantity: 1,
        unitPrice: 10,
      });
    });

    renderPos();
    await waitFor(() => {
      expect(mocks.fetchTradeIns).toHaveBeenCalledTimes(1);
    });
    mocks.fetchTradeIns.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Finalizar" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Adicionar pagamento" })
    );
    fireEvent.click(screen.getByRole("button", { name: "Concluir venda" }));

    await waitFor(() => {
      expect(mocks.post).toHaveBeenCalled();
    });
    expect(tradeInCallsAtPost).toBe(0);
  });

  it("does not submit a sale canceled while prices are being re-read", async () => {
    mocks.fetchTradeIns.mockResolvedValueOnce([tradeIn("220.00")]);
    let resolveRefresh: ((items: TradeIn[]) => void) | undefined;
    mocks.fetchTradeIns.mockImplementationOnce(
      () =>
        new Promise<TradeIn[]>((resolve) => {
          resolveRefresh = resolve;
        })
    );
    act(() => {
      useSalesStore.getState().addTradeInItem({
        name: "Apple iPhone 12 (RET-2026-000001)",
        seenResalePrice: 220,
        tradeInId: "ti-1",
        unitPrice: 220,
      });
    });

    renderPos();
    fireEvent.click(await screen.findByRole("button", { name: "Finalizar" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Adicionar pagamento" })
    );
    fireEvent.click(screen.getByRole("button", { name: "Concluir venda" }));
    await waitFor(() => {
      expect(mocks.fetchTradeIns).toHaveBeenCalledTimes(2);
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));

    await act(async () => {
      resolveRefresh?.([tradeIn("220.00")]);
      await Promise.resolve();
    });

    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("com o modal de venda concluída aberto, um clique na ação emite a fatura", async () => {
    vi.mocked(fetchInvoicingStatus).mockResolvedValue({
      emailAvailable: true,
      enabled: true,
      module: true,
    });
    vi.mocked(issueSaleInvoice).mockResolvedValue({
      docId: "doc-1",
      docType: "FR",
      emailRefused: false,
      number: "FR 1",
      permalink: null,
      settled: true,
    });
    mocks.fetchTradeIns.mockResolvedValue([]);
    mocks.post.mockResolvedValue({
      data: { id: "sale-1", saleCode: "SALE-2026-000001" },
    });
    mocks.get.mockResolvedValue({
      data: {
        id: "sale-1",
        saleCode: "SALE-2026-000001",
        total: 10,
      },
    });
    act(() => {
      useSalesStore.getState().addCustomItem({
        name: "Capa",
        quantity: 1,
        unitPrice: 10,
      });
    });

    renderPos();
    fireEvent.click(await screen.findByRole("button", { name: "Finalizar" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Adicionar pagamento" })
    );
    fireEvent.click(screen.getByRole("button", { name: "Concluir venda" }));

    const title = await screen.findByText("pos.sale_completed");
    const overlay = title
      .closest('[role="dialog"]')
      ?.querySelector('button[aria-label="Fechar"]');
    expect(overlay).toHaveClass("pointer-events-none");

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    const saleToast = mocks.toastSuccess.mock.calls.find(
      ([message]) => message === "pos.sale_completed"
    );
    const options = saleToast?.[1] as {
      action?: { onClick: (event: { preventDefault: () => void }) => void };
    };
    options?.action?.onClick({ preventDefault: vi.fn() });

    await waitFor(() => expect(issueSaleInvoice).toHaveBeenCalledTimes(1));
  });

  it("mostra configuração desatualizada na venda com ação persistente para definições", async () => {
    vi.mocked(fetchInvoicingStatus).mockResolvedValue({
      emailAvailable: true,
      enabled: true,
      module: true,
    });
    vi.mocked(issueSaleInvoice).mockRejectedValue({
      code: "INVOICING_CONFIG_STALE",
      details: { fields: ["paymentMethod"] },
      message: "texto interno do serviço que não pode aparecer",
    });
    mocks.fetchTradeIns.mockResolvedValue([]);
    mocks.post.mockResolvedValue({
      data: { id: "sale-1", saleCode: "SALE-2026-000001" },
    });
    mocks.get.mockResolvedValue({
      data: { id: "sale-1", saleCode: "SALE-2026-000001" },
    });
    act(() => {
      useSalesStore.getState().addCustomItem({
        name: "Capa",
        quantity: 1,
        unitPrice: 10,
      });
    });

    renderPos();
    fireEvent.click(await screen.findByRole("button", { name: "Finalizar" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Adicionar pagamento" })
    );
    fireEvent.click(screen.getByRole("button", { name: "Concluir venda" }));

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    const saleToast = mocks.toastSuccess.mock.calls.find(
      ([message]) => message === "pos.sale_completed"
    );
    const options = saleToast?.[1] as {
      action?: { onClick: (event: { preventDefault: () => void }) => void };
    };
    options?.action?.onClick({ preventDefault: vi.fn() });

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "invoicing.config_stale_title invoicing.config_stale_payment_method invoicing.config_stale_retry",
        expect.objectContaining({
          action: expect.objectContaining({
            label: "invoicing.config_stale_open_settings",
          }),
          duration: Number.POSITIVE_INFINITY,
          id: "sale-invoice-pending-sale-1",
        })
      )
    );
    expect(JSON.stringify(mocks.toastError.mock.calls)).not.toContain(
      "texto interno do serviço que não pode aparecer"
    );
  });

  it("mantém o retry de uma fatura pendente sem expiração automática", async () => {
    vi.mocked(fetchInvoicingStatus).mockResolvedValue({
      emailAvailable: true,
      enabled: true,
      module: true,
    });
    vi.mocked(issueSaleInvoice).mockRejectedValue({
      code: "INVOICING_OUTCOME_UNKNOWN",
    });
    mocks.fetchTradeIns.mockResolvedValue([]);
    mocks.post.mockResolvedValue({
      data: { id: "sale-1", saleCode: "SALE-2026-000001" },
    });
    mocks.get.mockResolvedValue({
      data: { id: "sale-1", saleCode: "SALE-2026-000001" },
    });
    act(() => {
      useSalesStore.getState().addCustomItem({
        name: "Capa",
        quantity: 1,
        unitPrice: 10,
      });
    });

    renderPos();
    fireEvent.click(await screen.findByRole("button", { name: "Finalizar" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Adicionar pagamento" })
    );
    fireEvent.click(screen.getByRole("button", { name: "Concluir venda" }));

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalled());
    const saleToast = mocks.toastSuccess.mock.calls.find(
      ([message]) => message === "pos.sale_completed"
    );
    const options = saleToast?.[1] as {
      action?: { onClick: (event: { preventDefault: () => void }) => void };
    };
    options?.action?.onClick({ preventDefault: vi.fn() });

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "pos.invoice_pending",
        expect.objectContaining({
          duration: Number.POSITIVE_INFINITY,
          id: "sale-invoice-pending-sale-1",
        })
      )
    );
    const pendingOptions = mocks.toastError.mock.calls.find(
      ([message]) => message === "pos.invoice_pending"
    )?.[1] as {
      action?: { onClick: (event: { preventDefault: () => void }) => void };
    };
    const event = { preventDefault: vi.fn() };
    pendingOptions?.action?.onClick(event);
    expect(event.preventDefault).toHaveBeenCalled();
  });

  it("mostra o aviso discreto no POS quando há vendas por faturar", async () => {
    vi.mocked(fetchInvoicingStatus).mockResolvedValue({
      emailAvailable: true,
      enabled: true,
      module: true,
    });
    mocks.fetchTradeIns.mockResolvedValue([]);
    mocks.get.mockImplementation((url: string) => {
      if (url.includes("invoiced=false")) {
        return Promise.resolve({ data: { sales: [{}], total: 3 } });
      }
      return Promise.resolve({ data: {} });
    });

    renderPos();

    const warning = await screen.findByText("3 vendas por faturar");
    expect(warning.closest("a")).toHaveAttribute(
      "href",
      "/sales?invoiced=false"
    );
  });

  it("ignora uma contagem antiga que chega depois da contagem atual", async () => {
    vi.mocked(fetchInvoicingStatus).mockResolvedValue({
      emailAvailable: true,
      enabled: true,
      module: true,
    });
    mocks.fetchTradeIns.mockResolvedValue([]);
    mocks.post.mockResolvedValue({
      data: { id: "sale-1", saleCode: "SALE-2026-000001" },
    });
    let countRequests = 0;
    let resolveFirstCount:
      | ((value: { data: { sales: unknown[]; total: number } }) => void)
      | undefined;
    mocks.get.mockImplementation((url: string) => {
      if (url.includes("invoiced=false")) {
        countRequests += 1;
        if (countRequests === 1) {
          return new Promise((resolve) => {
            resolveFirstCount = resolve;
          });
        }
        return Promise.resolve({ data: { sales: [{}], total: 1 } });
      }
      return Promise.resolve({
        data: { id: "sale-1", saleCode: "SALE-2026-000001" },
      });
    });
    act(() => {
      useSalesStore.getState().addCustomItem({
        name: "Capa",
        quantity: 1,
        unitPrice: 10,
      });
    });

    renderPos();
    await waitFor(() => expect(countRequests).toBe(1));
    fireEvent.click(await screen.findByRole("button", { name: "Finalizar" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Adicionar pagamento" })
    );
    fireEvent.click(screen.getByRole("button", { name: "Concluir venda" }));

    expect(await screen.findByText("1 vendas por faturar")).toBeInTheDocument();
    expect(countRequests).toBe(2);

    await act(async () => {
      resolveFirstCount?.({ data: { sales: [], total: 0 } });
      await Promise.resolve();
    });

    expect(screen.getByText("1 vendas por faturar")).toBeInTheDocument();
    expect(screen.queryByText("0 vendas por faturar")).not.toBeInTheDocument();
  });

  it("mantém a última contagem conhecida quando a atualização falha", async () => {
    vi.mocked(fetchInvoicingStatus).mockResolvedValue({
      emailAvailable: true,
      enabled: true,
      module: true,
    });
    mocks.fetchTradeIns.mockResolvedValue([]);
    mocks.post.mockResolvedValue({
      data: { id: "sale-1", saleCode: "SALE-2026-000001" },
    });
    let countRequests = 0;
    mocks.get.mockImplementation((url: string) => {
      if (url.includes("invoiced=false")) {
        countRequests += 1;
        return countRequests === 1
          ? Promise.resolve({ data: { sales: [{}], total: 3 } })
          : Promise.reject(new Error("offline"));
      }
      return Promise.resolve({
        data: { id: "sale-1", saleCode: "SALE-2026-000001" },
      });
    });
    act(() => {
      useSalesStore.getState().addCustomItem({
        name: "Capa",
        quantity: 1,
        unitPrice: 10,
      });
    });

    renderPos();
    expect(await screen.findByText("3 vendas por faturar")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Finalizar" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Adicionar pagamento" })
    );
    fireEvent.click(screen.getByRole("button", { name: "Concluir venda" }));

    await waitFor(() => expect(countRequests).toBe(2));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByText("3 vendas por faturar")).toBeInTheDocument();
  });

  it("não mostra aviso no POS quando não há vendas por faturar", async () => {
    vi.mocked(fetchInvoicingStatus).mockResolvedValue({
      emailAvailable: true,
      enabled: true,
      module: true,
    });
    mocks.fetchTradeIns.mockResolvedValue([]);
    mocks.get.mockImplementation((url: string) => {
      if (url.includes("invoiced=false")) {
        return Promise.resolve({ data: { sales: [], total: 0 } });
      }
      return Promise.resolve({ data: {} });
    });

    renderPos();

    await waitFor(() =>
      expect(mocks.get).toHaveBeenCalledWith("/sales?invoiced=false&limit=1")
    );
    expect(
      screen.queryByText("pos.uninvoiced_sales_warning")
    ).not.toBeInTheDocument();
  });
});
