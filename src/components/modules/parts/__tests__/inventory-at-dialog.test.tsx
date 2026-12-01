// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import api from "@/lib/api";
import InventoryAtDialog from "../inventory-at-dialog";

vi.mock("react-i18next", () => ({
  initReactI18next: { init: () => undefined, type: "3rdParty" },
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock("@/lib/api", () => ({
  default: { get: vi.fn() },
}));

vi.mock("@/hooks/use-can", () => ({
  useCan: () => true,
}));

vi.mock("@/hooks/use-format-currency", () => ({
  useFormatCurrency: () => (value: number) => `€${value}`,
}));

const EXCLUDED_DESCRIPTION_RE = /Peça sem código/;

const preview = {
  endDate: "2025-12-31",
  rows: [
    {
      code: "",
      description: "Peça sem código",
      partId: "p2",
      quantity: 1,
      totalValue: 10,
      unitCost: 10,
      warnings: ["missing_code"],
    },
  ],
  warnings: ["rows_excluded"],
};

describe("InventoryAtDialog", () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === "/parts/inventory-at/preview") {
        return Promise.resolve({ data: preview });
      }
      return Promise.resolve({ data: new Blob(["xml"]) });
    });
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:xml"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });
  });

  it("mostra as linhas excluídas e só exporta com confirmação explícita", async () => {
    render(<InventoryAtDialog onClose={vi.fn()} />);

    expect(await screen.findByText("Peça sem código")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "inventory_at.export_xml" })
    );

    expect(
      await screen.findByText("inventory_at.incomplete_confirm")
    ).toBeInTheDocument();
    expect(screen.getAllByText(EXCLUDED_DESCRIPTION_RE).length).toBeGreaterThan(
      1
    );
    expect(vi.mocked(api.get)).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole("button", {
        name: "inventory_at.confirm_export_anyway",
      })
    );

    await waitFor(() => {
      expect(vi.mocked(api.get)).toHaveBeenCalledWith(
        "/parts/inventory-at/export",
        expect.objectContaining({
          params: expect.objectContaining({ acceptExcluded: "true" }),
        })
      );
    });
  });
});
