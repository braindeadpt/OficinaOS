// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const mocks = vi.hoisted(() => ({
  delete: vi.fn(),
  demoMode: false,
  get: vi.fn(),
  put: vi.fn(),
}));
vi.mock("@/lib/demo", () => ({ useDemoMode: () => mocks.demoMode }));
vi.mock("@/lib/api", () => ({
  default: { delete: mocks.delete, get: mocks.get, put: mocks.put },
  getErrorMessage: (_err: unknown, fallback: string) => fallback,
}));

import SettingsInvoicingSection from "../settings-invoicing-section";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.demoMode = false;
  mocks.get.mockResolvedValue({
    data: {
      account: "conta",
      enabled: true,
      fiscalRegion: "CONTINENTE",
      hasApiKey: true,
      module: true,
      normalRatePercent: 23,
      provider: "invoicexpress",
      status: "connected",
      taxName: "IVA23",
      tradeInAutoPurgeYears: 5,
    },
  });
});

function mockStatus(status: string) {
  mocks.get.mockResolvedValue({
    data: {
      account: status === "disconnected" ? null : "conta",
      enabled: status === "connected",
      fiscalRegion: "CONTINENTE",
      module: true,
      normalRatePercent: 23,
      provider: "invoicexpress",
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

  it("associa a etiqueta e a ajuda da purga ao input de anos", async () => {
    render(<SettingsInvoicingSection onToast={vi.fn()} />);

    const input = await screen.findByLabelText("invoicing.tradein_auto_purge");
    expect(input).toHaveAttribute("type", "number");
    expect(input).toHaveValue(5);
    expect(input).toHaveAccessibleDescription(
      "invoicing.tradein_auto_purge_hint"
    );
  });
});
