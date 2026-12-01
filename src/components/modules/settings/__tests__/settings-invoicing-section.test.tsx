// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const mocks = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock("@/lib/api", () => ({
  default: { get: mocks.get, put: mocks.put },
  getErrorMessage: (_err: unknown, fallback: string) => fallback,
}));

import SettingsInvoicingSection from "../settings-invoicing-section";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.get.mockResolvedValue({
    data: {
      account: "conta",
      enabled: true,
      fiscalRegion: "CONTINENTE",
      hasApiKey: true,
      module: true,
      normalRatePercent: 23,
      taxName: "IVA23",
      tradeInAutoPurgeYears: 5,
    },
  });
});

describe("SettingsInvoicingSection", () => {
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
