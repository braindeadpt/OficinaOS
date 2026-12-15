// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-router", () => ({
  Link: ({
    children,
    className,
    to,
  }: {
    children: ReactNode;
    className?: string;
    to: string;
  }) => (
    <a className={className} href={to}>
      {children}
    </a>
  ),
}));

vi.mock("react-i18next", () => {
  const t = (key: string, opts?: Record<string, unknown>) =>
    opts?.references ? `${key}:${String(opts.references)}` : key;
  return { useTranslation: () => ({ t }) };
});

const PENDING_REFERENCES_TEXT =
  /errors\.invoicing_pending_issuance_refs:VND-1, REP-2/;

const mocks = vi.hoisted(() => ({
  delete: vi.fn(),
  demoMode: false,
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
}));
vi.mock("@/lib/demo", () => ({ useDemoMode: () => mocks.demoMode }));
vi.mock("@/lib/api", () => ({
  default: {
    delete: mocks.delete,
    get: mocks.get,
    post: mocks.post,
    put: mocks.put,
  },
  getErrorMessage: (err: unknown, fallback: string) =>
    (err as { message?: string } | null)?.message ?? fallback,
  isResponselessRequestError: (err: unknown) =>
    (err as { code?: unknown } | null)?.code === "ECONNABORTED" ||
    (err as { code?: unknown } | null)?.code === "ERR_NETWORK",
}));

import SettingsInvoicingSection from "../settings-invoicing-section";

function invoicingStatusData(status = "connected", provider = "invoicexpress") {
  return {
    account: status === "disconnected" ? null : "conta",
    capabilities: { sendEmail: provider !== "moloni" },
    enabled: status === "connected",
    fiscalRegion: "CONTINENTE",
    hasApiKey: true,
    module: true,
    normalRatePercent: 23,
    provider,
    status,
    taxExternalId: null,
    taxName: "IVA23",
    tradeInAutoPurgeYears: 5,
  };
}

function defaultTaxes() {
  return [{ externalId: "IVA23", name: "IVA23", value: 23 }];
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.demoMode = false;
  mocks.get.mockImplementation((url: string) => {
    if (url === "/settings/invoicing/taxes") {
      return Promise.resolve({ data: { taxes: defaultTaxes() } });
    }
    return Promise.resolve({ data: invoicingStatusData() });
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function moloniStatus(status: string) {
  return {
    account: status === "disconnected" ? null : "conta",
    capabilities: { sendEmail: false },
    enabled: status === "connected",
    fiscalRegion: "CONTINENTE",
    module: true,
    normalRatePercent: 23,
    provider: "moloni",
    status,
    taxName: "IVA23",
    tradeInAutoPurgeYears: 5,
  };
}

function mockStatus(status: string, provider = "invoicexpress") {
  mocks.get.mockResolvedValue({
    data: {
      account: status === "disconnected" ? null : "conta",
      capabilities: { sendEmail: provider !== "moloni" },
      enabled: status === "connected",
      fiscalRegion: "CONTINENTE",
      module: true,
      normalRatePercent: 23,
      provider,
      status,
      taxName: "IVA23",
      tradeInAutoPurgeYears: 5,
    },
  });
}

describe("SettingsInvoicingSection", () => {
  it.each([
    ["connected", "invoicing.status_connected"],
    ["needs_reauth", "invoicing.status_needs_reauth"],
    ["disconnected", "invoicing.status_disconnected"],
  ])("mostra o estado %s da ligação Cloud", async (status, key) => {
    mockStatus(status);
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    expect(await screen.findByText(key)).toBeInTheDocument();
  });

  it("no modo demonstração aparece desligada e indisponível", async () => {
    mocks.demoMode = true;
    mocks.get.mockResolvedValue({
      data: {
        account: null,
        enabled: false,
        fiscalRegion: "CONTINENTE",
        module: false,
        normalRatePercent: 23,
        provider: "invoicexpress",
        status: "disconnected",
        taxName: "IVA23",
        tradeInAutoPurgeYears: null,
      },
    });

    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    expect(
      await screen.findByText("invoicing.demo_unavailable")
    ).toBeInTheDocument();
    expect(
      screen.getByText("invoicing.status_disconnected")
    ).toBeInTheDocument();
    expect(screen.getByLabelText("invoicing.api_key")).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: "invoicing.disconnect" })
    ).not.toBeInTheDocument();
  });

  it("o botão Desligar chama o DELETE da ligação", async () => {
    mockStatus("connected");
    mocks.delete.mockResolvedValue({ data: { ok: true } });
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    const button = await screen.findByRole("button", {
      name: "invoicing.disconnect",
    });
    button.click();

    expect(mocks.delete).toHaveBeenCalledWith("/settings/invoicing/connection");
  });

  it("Moloni está ativo na escolha do serviço de faturação", async () => {
    mockStatus("disconnected", "moloni");
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    const select = await screen.findByLabelText("invoicing.provider");
    expect(select).toHaveValue("moloni");
    expect(screen.getByRole("option", { name: "Moloni" })).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "invoicing.moloni_connect" })
    ).toBeInTheDocument();
  });

  it("Moloni ligado não repete o botão de ligação", async () => {
    mockStatus("connected", "moloni");
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    expect(
      await screen.findByText("invoicing.status_connected")
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "invoicing.moloni_connect" })
    ).not.toBeInTheDocument();
  });

  it("Ligar ao Moloni chama start e abre o URL de autorização", async () => {
    mockStatus("disconnected", "moloni");
    mocks.post.mockResolvedValue({
      data: { authorizeUrl: "https://moloni.example.test/authorize" },
    });
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    fireEvent.click(
      await screen.findByRole("button", { name: "invoicing.moloni_connect" })
    );

    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith(
        "/settings/invoicing/moloni/start"
      )
    );
    expect(openSpy).toHaveBeenCalledWith(
      "https://moloni.example.test/authorize",
      "_blank",
      "noopener,noreferrer"
    );
    expect(
      await screen.findByRole("button", {
        name: "invoicing.moloni_authorized",
      })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", {
        name: "invoicing.moloni_open_authorization",
      })
    ).toHaveAttribute("href", "https://moloni.example.test/authorize");
    openSpy.mockRestore();
  });

  it("needs_company mostra empresa, série e método com opção única selecionada", async () => {
    mocks.get.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/moloni/companies") {
        return Promise.resolve({
          data: { companies: [{ id: "10", name: "Empresa" }] },
        });
      }
      if (url === "/settings/invoicing/moloni/options") {
        return Promise.resolve({
          data: {
            documentSets: [{ id: "20", name: "Série A" }],
            paymentMethods: [{ id: "30", name: "Numerário" }],
          },
        });
      }
      return Promise.resolve({
        data: {
          account: null,
          capabilities: { sendEmail: false },
          enabled: false,
          fiscalRegion: "CONTINENTE",
          module: true,
          normalRatePercent: 23,
          provider: "moloni",
          status: "needs_company",
          taxName: "IVA23",
          tradeInAutoPurgeYears: 5,
        },
      });
    });

    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByLabelText("invoicing.moloni_company")).toHaveValue(
        "10"
      )
    );
    await waitFor(() =>
      expect(
        screen.getByLabelText("invoicing.moloni_document_set")
      ).toHaveValue("20")
    );
    await waitFor(() =>
      expect(
        screen.getByLabelText("invoicing.moloni_payment_method")
      ).toHaveValue("30")
    );
  });

  it("mostra aviso explícito de configuração Moloni desatualizada e abre os seletores vazios", async () => {
    mocks.get.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/moloni/config-check") {
        return Promise.resolve({
          data: {
            ok: false,
            stale: ["documentSet", "paymentMethod", "tax"],
          },
        });
      }
      if (url === "/settings/invoicing/moloni/companies") {
        return Promise.resolve({
          data: { companies: [{ id: "10", name: "Empresa" }] },
        });
      }
      if (url === "/settings/invoicing/moloni/options") {
        return Promise.resolve({
          data: {
            documentSets: [{ id: "20", name: "Série A" }],
            paymentMethods: [{ id: "30", name: "Numerário" }],
          },
        });
      }
      if (url === "/settings/invoicing/taxes") {
        return Promise.resolve({
          data: {
            taxes: [{ externalId: "101", name: "IVA Normal", value: 23 }],
          },
        });
      }
      return Promise.resolve({
        data: {
          ...moloniStatus("connected"),
          taxExternalId: "999",
          taxName: "IVA antiga",
        },
      });
    });

    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    expect(
      await screen.findByText(
        "invoicing.config_stale_title invoicing.config_stale_document_set invoicing.config_stale_payment_method invoicing.config_stale_tax invoicing.config_stale_retry"
      )
    ).toBeInTheDocument();
    expect(mocks.get).toHaveBeenCalledWith(
      "/settings/invoicing/moloni/config-check",
      { params: { taxId: "999" } }
    );

    fireEvent.click(
      screen.getByRole("button", { name: "invoicing.config_stale_review" })
    );

    const company = await screen.findByLabelText("invoicing.moloni_company");
    await waitFor(() => expect(company).toBeEnabled());
    expect(company).toHaveValue("");
    fireEvent.change(company, { target: { value: "10" } });

    await waitFor(() =>
      expect(
        screen.getByLabelText("invoicing.moloni_document_set")
      ).toBeEnabled()
    );
    expect(screen.getByLabelText("invoicing.moloni_document_set")).toHaveValue(
      ""
    );
    expect(
      screen.getByLabelText("invoicing.moloni_payment_method")
    ).toHaveValue("");
    expect(screen.getByLabelText("invoicing.tax_name")).toHaveValue("");
    expect(screen.getAllByText("invoicing.config_stale_field")).toHaveLength(3);
  });

  it("um segundo clique em Rever seleção não limpa nem bloqueia os seletores", async () => {
    mocks.get.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/moloni/config-check") {
        return Promise.resolve({
          data: {
            ok: false,
            stale: ["documentSet", "paymentMethod", "tax"],
          },
        });
      }
      if (url === "/settings/invoicing/moloni/companies") {
        return Promise.resolve({
          data: { companies: [{ id: "10", name: "Empresa" }] },
        });
      }
      if (url === "/settings/invoicing/moloni/options") {
        return Promise.resolve({
          data: {
            documentSets: [{ id: "20", name: "Série A" }],
            paymentMethods: [{ id: "30", name: "Numerário" }],
          },
        });
      }
      if (url === "/settings/invoicing/taxes") {
        return Promise.resolve({
          data: {
            taxes: [{ externalId: "101", name: "IVA Normal", value: 23 }],
          },
        });
      }
      return Promise.resolve({
        data: {
          ...moloniStatus("connected"),
          taxExternalId: "999",
          taxName: "IVA antiga",
        },
      });
    });

    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    fireEvent.click(
      await screen.findByRole("button", {
        name: "invoicing.config_stale_review",
      })
    );
    const company = await screen.findByLabelText("invoicing.moloni_company");
    await waitFor(() => expect(company).toBeEnabled());
    fireEvent.change(company, { target: { value: "10" } });
    await waitFor(() =>
      expect(
        screen.getByLabelText("invoicing.moloni_document_set")
      ).toBeEnabled()
    );

    fireEvent.click(
      screen.getByRole("button", { name: "invoicing.config_stale_review" })
    );

    // a seleção a meio da correção não pode ser destruída nem ficar inerte
    await waitFor(() => expect(company).toBeEnabled());
    expect(company).toHaveValue("10");
    expect(
      screen.getByLabelText("invoicing.moloni_document_set")
    ).toBeEnabled();
  });

  it.each([
    ["erro da Cloud", () => Promise.reject(new Error("cloud down"))],
    [
      "lista malformed",
      () => Promise.resolve({ data: { ok: false, stale: ["unknown-field"] } }),
    ],
    [
      "resposta explicitamente atualizada",
      () => Promise.resolve({ data: { ok: true, stale: [] } }),
    ],
  ])("não mostra aviso com %s no config-check", async (_label, response) => {
    mocks.get.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/moloni/config-check") {
        return response();
      }
      if (url === "/settings/invoicing/taxes") {
        return Promise.resolve({ data: { taxes: defaultTaxes() } });
      }
      return Promise.resolve({
        data: { ...moloniStatus("connected"), taxExternalId: "999" },
      });
    });

    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    expect(
      await screen.findByText("invoicing.status_connected")
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.get).toHaveBeenCalledWith(
        "/settings/invoicing/moloni/config-check",
        { params: { taxId: "999" } }
      )
    );
    expect(
      screen.queryByRole("button", { name: "invoicing.config_stale_review" })
    ).not.toBeInTheDocument();
  });

  it("não substitui automaticamente uma taxa Moloni gravada que já não existe", async () => {
    mocks.get.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/moloni/config-check") {
        return Promise.resolve({ data: { ok: false, stale: ["tax"] } });
      }
      if (url === "/settings/invoicing/taxes") {
        return Promise.resolve({
          data: {
            taxes: [{ externalId: "101", name: "IVA Normal", value: 23 }],
          },
        });
      }
      return Promise.resolve({
        data: {
          ...moloniStatus("connected"),
          taxExternalId: "999",
          taxName: "IVA antiga",
        },
      });
    });

    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    const select = await screen.findByLabelText("invoicing.tax_name");
    await waitFor(() => expect(select).toBeEnabled());
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "invoicing.config_stale_review" })
      ).toBeInTheDocument()
    );
    expect(select).not.toHaveValue("101");
  });

  it("ignora uma resposta de polling mais antiga que o estado novo", async () => {
    const settingsResponses: Array<{
      resolve: (value: { data: ReturnType<typeof moloniStatus> }) => void;
    }> = [];
    mocks.get.mockImplementation((url: string) => {
      if (url === "/invoicing/pending-settlements") {
        return Promise.resolve({ data: { items: [] } });
      }
      if (url === "/settings/invoicing/moloni/companies") {
        return Promise.resolve({
          data: { companies: [{ id: "10", name: "Empresa" }] },
        });
      }
      if (url === "/settings/invoicing/moloni/options") {
        return Promise.resolve({
          data: {
            documentSets: [{ id: "20", name: "Série A" }],
            paymentMethods: [{ id: "30", name: "Numerário" }],
          },
        });
      }
      const next = deferred<{
        data: ReturnType<typeof moloniStatus>;
      }>();
      settingsResponses.push(next);
      return next.promise;
    });
    mocks.post.mockResolvedValue({
      data: { authorizeUrl: "https://moloni.example.test/authorize" },
    });
    vi.spyOn(window, "open").mockImplementation(() => null);
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    await waitFor(() => expect(settingsResponses).toHaveLength(1));
    settingsResponses[0].resolve({ data: moloniStatus("disconnected") });
    fireEvent.click(
      await screen.findByRole("button", { name: "invoicing.moloni_connect" })
    );
    const authorized = await screen.findByRole("button", {
      name: "invoicing.moloni_authorized",
    });
    await waitFor(() => expect(settingsResponses).toHaveLength(2));

    fireEvent.click(authorized);
    await waitFor(() => expect(settingsResponses).toHaveLength(3));
    settingsResponses[2].resolve({ data: moloniStatus("needs_company") });
    expect(
      await screen.findByText("invoicing.status_needs_company")
    ).toBeInTheDocument();

    settingsResponses[1].resolve({ data: moloniStatus("needs_reauth") });
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "invoicing.moloni_reconnect" })
      ).not.toBeInTheDocument()
    );
    expect(
      screen.getByText("invoicing.status_needs_company")
    ).toBeInTheDocument();
  });

  it("resposta perdida ao gravar empresa fica por confirmar", async () => {
    let connectionStatus = "needs_company";
    mocks.get.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/moloni/companies") {
        return Promise.resolve({
          data: {
            companies: [
              { id: "10", name: "Empresa A" },
              { id: "11", name: "Empresa B" },
            ],
          },
        });
      }
      if (url === "/settings/invoicing/moloni/options") {
        return Promise.resolve({
          data: {
            documentSets: [
              { id: "20", name: "Série A" },
              { id: "21", name: "Série B" },
            ],
            paymentMethods: [
              { id: "30", name: "Numerário" },
              { id: "31", name: "Transferência" },
            ],
          },
        });
      }
      return Promise.resolve({ data: moloniStatus(connectionStatus) });
    });
    mocks.post.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/moloni/company") {
        connectionStatus = "connected";
        return Promise.reject({ code: "ERR_NETWORK" });
      }
      return Promise.resolve({ data: {} });
    });
    const onToast = vi.fn();
    render(<SettingsInvoicingSection onToast={onToast} />);

    const companySelect = await screen.findByLabelText(
      "invoicing.moloni_company"
    );
    await waitFor(() => expect(companySelect).toBeEnabled());
    fireEvent.change(companySelect, {
      target: { value: "10" },
    });
    await waitFor(() =>
      expect(
        screen.getByLabelText("invoicing.moloni_document_set")
      ).toBeEnabled()
    );
    fireEvent.change(screen.getByLabelText("invoicing.moloni_document_set"), {
      target: { value: "20" },
    });
    fireEvent.change(screen.getByLabelText("invoicing.moloni_payment_method"), {
      target: { value: "30" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "invoicing.moloni_company_save" })
    );

    expect(
      await screen.findByText("invoicing.moloni_company_unconfirmed")
    ).toBeInTheDocument();
    expect(
      await screen.findByText("invoicing.status_connected")
    ).toBeInTheDocument();
    expect(onToast).not.toHaveBeenCalledWith(
      "invoicing.moloni_company_saved",
      "success"
    );
  });

  it("rejeição do servidor ao gravar empresa mostra o erro devolvido", async () => {
    mocks.get.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/moloni/companies") {
        return Promise.resolve({
          data: { companies: [{ id: "10", name: "Empresa" }] },
        });
      }
      if (url === "/settings/invoicing/moloni/options") {
        return Promise.resolve({
          data: {
            documentSets: [{ id: "20", name: "Série A" }],
            paymentMethods: [{ id: "30", name: "Numerário" }],
          },
        });
      }
      return Promise.resolve({ data: moloniStatus("needs_company") });
    });
    mocks.post.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/moloni/company") {
        return Promise.reject({
          code: "VALIDATION_ERROR",
          message: "erro devolvido pelo servidor",
        });
      }
      return Promise.resolve({ data: {} });
    });
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByLabelText("invoicing.moloni_company")).toHaveValue(
        "10"
      )
    );
    await waitFor(() =>
      expect(
        screen.getByLabelText("invoicing.moloni_payment_method")
      ).toHaveValue("30")
    );
    fireEvent.click(
      screen.getByRole("button", { name: "invoicing.moloni_company_save" })
    );

    expect(
      await screen.findByText("erro devolvido pelo servidor")
    ).toBeInTheDocument();
    expect(
      screen.queryByText("invoicing.moloni_company_unconfirmed")
    ).not.toBeInTheDocument();
  });

  it("needs_reauth mostra o botão Voltar a ligar", async () => {
    mockStatus("needs_reauth", "moloni");
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    expect(
      await screen.findByRole("button", { name: "invoicing.moloni_reconnect" })
    ).toBeInTheDocument();
  });

  it("503 MOLONI_NOT_CONFIGURED mostra a mensagem traduzida", async () => {
    mockStatus("disconnected", "moloni");
    mocks.post.mockRejectedValue({
      code: "MOLONI_NOT_CONFIGURED",
      message: "errors.moloni_not_configured",
    });
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    fireEvent.click(
      await screen.findByRole("button", { name: "invoicing.moloni_connect" })
    );

    expect(
      await screen.findByText("errors.moloni_not_configured")
    ).toBeInTheDocument();
  });

  it("INVOICING_PENDING_ISSUANCE mostra as referências", async () => {
    mockStatus("disconnected", "moloni");
    mocks.post.mockRejectedValue({
      code: "INVOICING_PENDING_ISSUANCE",
      details: { references: ["VND-1", "REP-2"] },
      message: "errors.invoicing_pending_issuance",
    });
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    fireEvent.click(
      await screen.findByRole("button", { name: "invoicing.moloni_connect" })
    );

    expect(
      await screen.findByText(PENDING_REFERENCES_TEXT)
    ).toBeInTheDocument();
  });

  it("com dois impostos da taxa da região não escolhe automaticamente", async () => {
    mocks.get.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/taxes") {
        return Promise.resolve({
          data: {
            taxes: [
              { externalId: "101", name: "IVA Normal", value: 23 },
              { externalId: "102", name: "Normal (Continente)", value: 23 },
            ],
          },
        });
      }
      return Promise.resolve({ data: invoicingStatusData() });
    });
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    const select = await screen.findByLabelText("invoicing.tax_name");
    await waitFor(() => expect(select).toBeEnabled());
    expect(select).toHaveValue("");
    expect(
      screen.getByRole("option", { name: "IVA Normal" })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "Normal (Continente)" })
    ).toBeInTheDocument();
  });

  it("com um só imposto da taxa fica escolhido e grava o identificador", async () => {
    mocks.get.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/taxes") {
        return Promise.resolve({
          data: {
            taxes: [{ externalId: "101", name: "IVA Normal", value: 23 }],
          },
        });
      }
      return Promise.resolve({ data: invoicingStatusData() });
    });
    mocks.put.mockResolvedValue({ data: {} });
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    const select = await screen.findByLabelText("invoicing.tax_name");
    await waitFor(() => expect(select).toHaveValue("101"));
    fireEvent.click(screen.getByRole("button", { name: "save" }));

    await waitFor(() =>
      expect(mocks.put).toHaveBeenCalledWith(
        "/settings/invoicing",
        expect.objectContaining({
          taxExternalId: "101",
          taxName: "IVA Normal",
        })
      )
    );
  });

  it("sem imposto da taxa da região mostra a mensagem e bloqueia a escolha", async () => {
    mocks.get.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/taxes") {
        return Promise.resolve({
          data: {
            taxes: [{ externalId: "101", name: "IVA Reduzido", value: 6 }],
          },
        });
      }
      return Promise.resolve({ data: invoicingStatusData() });
    });
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    expect(
      await screen.findByText("invoicing.tax_none_for_rate")
    ).toBeInTheDocument();
    expect(screen.getByLabelText("invoicing.tax_name")).toBeDisabled();
  });

  it("permite substituir credenciais sem escolher um imposto da conta antiga", async () => {
    mocks.get.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/taxes") {
        return Promise.resolve({
          data: {
            taxes: [
              { externalId: "101", name: "IVA Normal A", value: 23 },
              { externalId: "102", name: "IVA Normal B", value: 23 },
            ],
          },
        });
      }
      return Promise.resolve({
        data: {
          ...invoicingStatusData(),
          taxExternalId: null,
          taxName: "",
        },
      });
    });
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    await screen.findByLabelText("invoicing.tax_name");
    const saveButton = screen.getByRole("button", { name: "save" });
    await waitFor(() => expect(saveButton).toBeDisabled());
    fireEvent.change(screen.getByLabelText("invoicing.account"), {
      target: { value: "conta-nova" },
    });
    expect(saveButton).toBeEnabled();
  });

  it("ao trocar de conta não reutiliza o imposto antigo se a nova leitura falhar", async () => {
    let account = "conta-a";
    mocks.get.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/taxes") {
        if (account === "conta-a") {
          return Promise.resolve({
            data: {
              taxes: [{ externalId: "101", name: "IVA Normal A", value: 23 }],
            },
          });
        }
        return Promise.reject(new Error("falha"));
      }
      return Promise.resolve({
        data: {
          ...invoicingStatusData(),
          account,
          taxExternalId: null,
          taxName: "",
        },
      });
    });
    mocks.put.mockImplementation(
      (_url: string, payload: { account?: string }) => {
        if (payload.account === "conta-b") {
          account = "conta-b";
        }
        return Promise.resolve({ data: {} });
      }
    );
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    const select = await screen.findByLabelText("invoicing.tax_name");
    await waitFor(() => expect(select).toHaveValue("101"));
    fireEvent.change(screen.getByLabelText("invoicing.account"), {
      target: { value: "conta-b" },
    });
    fireEvent.click(screen.getByRole("button", { name: "save" }));

    expect(
      await screen.findByText("invoicing.taxes_load_failed")
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "save" }));

    await waitFor(() =>
      expect(mocks.put).toHaveBeenLastCalledWith(
        "/settings/invoicing",
        expect.objectContaining({ taxExternalId: "", taxName: "" })
      )
    );
  });

  it("se a leitura dos impostos falhar não apaga a seleção ao gravar", async () => {
    const status = {
      ...invoicingStatusData(),
      taxExternalId: "101",
      taxName: "IVA Normal",
    };
    mocks.get.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/taxes") {
        return Promise.reject(new Error("falha"));
      }
      return Promise.resolve({ data: status });
    });
    mocks.put.mockResolvedValue({ data: {} });
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    expect(
      await screen.findByText("invoicing.taxes_load_failed")
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "save" }));

    await waitFor(() =>
      expect(mocks.put).toHaveBeenCalledWith(
        "/settings/invoicing",
        expect.objectContaining({
          taxExternalId: "101",
          taxName: "IVA Normal",
        })
      )
    );
  });

  it("mudança de conta ligada após gravação ambígua sincroniza o formulário", async () => {
    let account = "contaA";
    mocks.get.mockImplementation((url: string) => {
      if (url === "/settings/invoicing/taxes") {
        return Promise.resolve({ data: { taxes: defaultTaxes() } });
      }
      return Promise.resolve({
        data: {
          ...invoicingStatusData(),
          account,
          taxExternalId: "101",
          taxName: "IVA Normal",
        },
      });
    });
    mocks.put.mockRejectedValue(new Error("falha ambígua"));
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    await screen.findByDisplayValue("contaA");
    // A gravação falha mas a Cloud aplicou a transição para a conta nova:
    // a reconciliação da leitura tem de sincronizar o formulário com ela.
    account = "contaB";
    // O botão fica desativado enquanto os impostos carregam; um clique nessa
    // janela não grava nada (como para um utilizador real) e a reconciliação
    // nunca acontece. Espera pelo estado interativo, não por tempo real.
    const saveButton = screen.getByRole("button", { name: "save" });
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(saveButton);

    await screen.findByDisplayValue("contaB");
  });

  it("falha da lista durável mostra erro e permite retry", async () => {
    let pendingReads = 0;
    mocks.get.mockImplementation((url: string) => {
      if (url === "/invoicing/pending-settlements") {
        pendingReads += 1;
        return Promise.reject(new Error("falha"));
      }
      if (url === "/settings/invoicing/taxes") {
        return Promise.resolve({ data: { taxes: defaultTaxes() } });
      }
      return Promise.resolve({ data: invoicingStatusData() });
    });
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    expect(
      await screen.findByText("invoicing.pending_settlements_load_error")
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "retry" }));

    await waitFor(() => expect(pendingReads).toBe(2));
  });

  it("re-verificações na lista durável são independentes por linha", async () => {
    const first = deferred<{ data: { settled: boolean } }>();
    const second = deferred<{ data: { settled: boolean } }>();
    mocks.get.mockImplementation((url: string) => {
      if (url === "/invoicing/pending-settlements") {
        return Promise.resolve({
          data: {
            items: [
              {
                code: "JOB-1",
                customerName: null,
                docId: "doc-1",
                docType: "FS",
                entity: "job",
                entityId: "job-1",
                invoicedAt: null,
                number: null,
              },
              {
                code: "JOB-2",
                customerName: null,
                docId: "doc-2",
                docType: "FS",
                entity: "job",
                entityId: "job-2",
                invoicedAt: null,
                number: null,
              },
            ],
          },
        });
      }
      if (url === "/settings/invoicing/taxes") {
        return Promise.resolve({ data: { taxes: defaultTaxes() } });
      }
      return Promise.resolve({ data: invoicingStatusData() });
    });
    mocks.post.mockImplementation((url: string) => {
      if (url.includes("/doc-1/")) {
        return first.promise;
      }
      if (url.includes("/doc-2/")) {
        return second.promise;
      }
      return Promise.reject(new Error(`POST inesperado: ${url}`));
    });
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    const buttons = await screen.findAllByRole("button", {
      name: "payments.invoice_settlement_recheck",
    });
    const [firstButton, secondButton] = buttons;
    if (!(firstButton && secondButton)) {
      throw new Error("expected two settlement buttons");
    }
    fireEvent.click(firstButton);
    fireEvent.click(secondButton);
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));

    first.resolve({ data: { settled: false } });
    await waitFor(() => expect(firstButton).toBeEnabled());
    expect(secondButton).toBeDisabled();
    second.resolve({ data: { settled: false } });
  });

  it("associa a etiqueta e a ajuda da purga ao input de anos", async () => {
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    const input = await screen.findByLabelText("invoicing.tradein_auto_purge");
    expect(input).toHaveAttribute("type", "number");
    expect(input).toHaveValue(5);
    expect(input).toHaveAccessibleDescription(
      "invoicing.tradein_auto_purge_hint"
    );
  });

  it("Vendus valida a chave na Cloud e envia caixa/meio/modo sem a persistir localmente", async () => {
    mockStatus("disconnected", "vendus");
    mocks.post.mockResolvedValue({
      data: {
        account: { id: "123", name: "Loja" },
        paymentMethods: [
          { id: "55", status: "on", title: "Numerário" },
          { id: "56", status: "off", title: "Inativo" },
        ],
        registers: [
          { id: "11", mode: "normal", title: "Caixa API", type: "api" },
          { id: "12", mode: "normal", title: "Caixa Loja", type: "pos" },
        ],
      },
    });
    mocks.put.mockResolvedValue({ data: { ok: true } });
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    const providerSelect = await screen.findByLabelText("invoicing.provider");
    expect(providerSelect).toHaveValue("vendus");
    expect(screen.getByRole("option", { name: "Vendus" })).toBeEnabled();

    fireEvent.change(screen.getByLabelText("invoicing.api_key"), {
      target: { value: "vendus-secret-key" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "invoicing.vendus_lookup" })
    );

    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith(
        "/settings/invoicing/vendus/options",
        { apiKey: "vendus-secret-key" }
      )
    );
    const registerSelect = await screen.findByLabelText(
      "invoicing.vendus_register"
    );
    expect(registerSelect).toHaveValue("11");
    expect(screen.queryByRole("option", { name: "Caixa Loja" })).toBeNull();
    const paymentSelect = screen.getByLabelText(
      "invoicing.vendus_payment_method"
    );
    expect(paymentSelect).toHaveValue("55");
    expect(screen.queryByRole("option", { name: "Inativo" })).toBeNull();

    fireEvent.change(screen.getByLabelText("invoicing.vendus_mode"), {
      target: { value: "tests" },
    });
    fireEvent.click(screen.getByRole("button", { name: "save" }));

    await waitFor(() =>
      expect(mocks.put).toHaveBeenCalledWith(
        "/settings/invoicing",
        expect.objectContaining({
          apiKey: "vendus-secret-key",
          provider: "vendus",
          vendusMode: "tests",
          vendusPaymentMethodId: "55",
          vendusRegisterId: "11",
        })
      )
    );
  });

  it("mostra erro claro quando o Vendus rejeita a chave na procura de caixas", async () => {
    mockStatus("disconnected", "vendus");
    mocks.post.mockRejectedValue(new Error("rejeitada"));
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    fireEvent.change(await screen.findByLabelText("invoicing.api_key"), {
      target: { value: "chave-errada" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "invoicing.vendus_lookup" })
    );

    expect(await screen.findByText("rejeitada")).toBeInTheDocument();
    expect(
      screen.queryByLabelText("invoicing.vendus_register")
    ).not.toBeInTheDocument();
  });
});
