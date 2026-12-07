// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import api from "@/lib/api";
import { isInsecureLanDownload } from "@/lib/insecure-download";
import InventoryAtDialog from "../inventory-at-dialog";

vi.mock("react-i18next", () => ({
  initReactI18next: { init: () => undefined, type: "3rdParty" },
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock("@/lib/api", () => ({
  default: { defaults: { baseURL: "/api" }, get: vi.fn(), post: vi.fn() },
}));

vi.mock("@/lib/insecure-download", () => ({
  isInsecureLanDownload: vi.fn(() => true),
}));

vi.mock("@/hooks/use-can", () => ({
  useCan: () => true,
}));

vi.mock("@/hooks/use-format-currency", () => ({
  useFormatCurrency: () => (value: number) => `€${value}`,
}));

const EXCLUDED_DESCRIPTION_RE = /Peça sem código/;
const STALE_EXCLUDED_DESCRIPTION_RE = /Linha da data antiga/;
const LATE_EXCLUDED_DESCRIPTION_RE =
  /Peça bloqueada depois da pré-visualização/;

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
  let exportWindow: {
    close: ReturnType<typeof vi.fn>;
    location: { href: string };
  };

  beforeEach(() => {
    api.defaults.baseURL = "/api";
    vi.mocked(isInsecureLanDownload).mockReturnValue(true);
    vi.mocked(api.get).mockReset();
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === "/parts/inventory-at/preview") {
        return Promise.resolve({ data: preview });
      }
      return Promise.resolve({ data: new Blob(["xml"]) });
    });
    vi.mocked(api.post).mockReset();
    vi.mocked(api.post).mockResolvedValue({
      data: { exportId: "export-id" },
    });
    exportWindow = {
      close: vi.fn(),
      location: { href: "" },
    };
    vi.spyOn(window, "open").mockReturnValue(exportWindow as unknown as Window);
  });

  afterEach(() => {
    vi.restoreAllMocks();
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
      expect(vi.mocked(api.post)).toHaveBeenCalledWith(
        "/parts/inventory-at/export/prepare",
        expect.objectContaining({ acceptExcluded: true, date: "2025-12-31" })
      );
      expect(exportWindow.location.href).toBe(
        "/api/parts/inventory-at/export/inline/export-id/inventario-at-2025-12-31.xml"
      );
    });
  });

  it("recupera linhas excluídas de um 409 Blob depois de uma pré-visualização limpa", async () => {
    const excludedRow = {
      code: "",
      description: "Peça bloqueada depois da pré-visualização",
      partId: "p3",
      quantity: 1,
      totalValue: 10,
      unitCost: 10,
      warnings: ["missing_code"],
    };
    const errorBody = new Blob(
      [
        JSON.stringify({
          code: "INVENTORY_AT_ROWS_EXCLUDED",
          details: { excludedRows: [excludedRow] },
          message: "errors.inventory_at_rows_excluded",
        }),
      ],
      { type: "application/json" }
    );
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === "/parts/inventory-at/preview") {
        return Promise.resolve({
          data: { endDate: "2025-12-31", rows: [], warnings: [] },
        });
      }
      return Promise.resolve({ data: new Blob(["xml"]) });
    });
    vi.mocked(api.post).mockRejectedValue({
      response: { data: errorBody, status: 409 },
    });

    render(<InventoryAtDialog onClose={vi.fn()} />);
    await screen.findByText("inventory_at.empty");
    fireEvent.click(
      screen.getByRole("button", { name: "inventory_at.export_xml" })
    );

    expect(
      await screen.findByText("inventory_at.incomplete_confirm")
    ).toBeInTheDocument();
    expect(screen.getByText(LATE_EXCLUDED_DESCRIPTION_RE)).toBeInTheDocument();
    expect(screen.queryByText("inventory_at.export_error")).toBeNull();
  });

  it("fora de HTTP na LAN mantém o download Blob original", async () => {
    vi.mocked(isInsecureLanDownload).mockReturnValue(false);
    const createObjectURL = vi.fn(() => "blob:xml");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(window.URL, "createObjectURL", {
      configurable: true,
      value: createObjectURL,
    });
    Object.defineProperty(window.URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectURL,
    });
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === "/parts/inventory-at/preview") {
        return Promise.resolve({
          data: { endDate: "2025-12-31", rows: [], warnings: [] },
        });
      }
      return Promise.resolve({ data: new Blob(["xml"]) });
    });

    render(<InventoryAtDialog onClose={vi.fn()} />);
    await screen.findByText("inventory_at.empty");
    fireEvent.click(
      screen.getByRole("button", { name: "inventory_at.export_xml" })
    );

    await waitFor(() => {
      expect(vi.mocked(api.get)).toHaveBeenCalledWith(
        "/parts/inventory-at/export",
        expect.objectContaining({ responseType: "blob" })
      );
      expect(createObjectURL).toHaveBeenCalled();
    });
    expect(window.open).not.toHaveBeenCalled();
  });

  it("usa o download Blob quando o popup inline é bloqueado", async () => {
    vi.mocked(window.open).mockReturnValue(null);
    const createObjectURL = vi.fn(() => "blob:xml");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(window.URL, "createObjectURL", {
      configurable: true,
      value: createObjectURL,
    });
    Object.defineProperty(window.URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectURL,
    });
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === "/parts/inventory-at/preview") {
        return Promise.resolve({
          data: { endDate: "2025-12-31", rows: [], warnings: [] },
        });
      }
      return Promise.resolve({ data: new Blob(["xml"]) });
    });

    render(<InventoryAtDialog onClose={vi.fn()} />);
    await screen.findByText("inventory_at.empty");
    fireEvent.click(
      screen.getByRole("button", { name: "inventory_at.export_xml" })
    );

    await waitFor(() => {
      expect(vi.mocked(api.get)).toHaveBeenCalledWith(
        "/parts/inventory-at/export",
        expect.objectContaining({ responseType: "blob" })
      );
      expect(createObjectURL).toHaveBeenCalled();
    });
    expect(vi.mocked(api.post)).not.toHaveBeenCalled();
    expect(screen.queryByText("inventory_at.export_error")).toBeNull();
  });

  it("abre o XML inline na origem same-origin configurada da API", async () => {
    api.defaults.baseURL = `${window.location.origin}/api`;
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === "/parts/inventory-at/preview") {
        return Promise.resolve({
          data: { endDate: "2025-12-31", rows: [], warnings: [] },
        });
      }
      return Promise.resolve({ data: new Blob(["xml"]) });
    });

    render(<InventoryAtDialog onClose={vi.fn()} />);
    await screen.findByText("inventory_at.empty");
    fireEvent.click(
      screen.getByRole("button", { name: "inventory_at.export_xml" })
    );

    await waitFor(() => {
      expect(exportWindow.location.href).toBe(
        `${window.location.origin}/api/parts/inventory-at/export/inline/export-id/inventario-at-2025-12-31.xml`
      );
    });
  });

  it("ignora um 409 de uma data que já foi alterada", async () => {
    let finishDecode: (value: string) => void = () => undefined;
    const decodePromise = new Promise<string>((resolve) => {
      finishDecode = resolve;
    });
    const errorBody = new Blob(["pending"], { type: "application/json" });
    vi.spyOn(errorBody, "text").mockReturnValue(decodePromise);
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === "/parts/inventory-at/preview") {
        return Promise.resolve({
          data: { endDate: "2025-12-31", rows: [], warnings: [] },
        });
      }
      return Promise.resolve({ data: new Blob(["xml"]) });
    });
    vi.mocked(api.post).mockRejectedValue({
      response: { data: errorBody, status: 409 },
    });

    render(<InventoryAtDialog onClose={vi.fn()} />);
    await screen.findByText("inventory_at.empty");
    fireEvent.click(
      screen.getByRole("button", { name: "inventory_at.export_xml" })
    );
    fireEvent.change(screen.getByLabelText("inventory_at.reference_date"), {
      target: { value: "2024-12-31" },
    });

    await act(async () => {
      finishDecode(
        JSON.stringify({
          code: "INVENTORY_AT_ROWS_EXCLUDED",
          details: {
            excludedRows: [
              {
                code: "",
                description: "Linha da data antiga",
                partId: "old",
                quantity: 1,
                totalValue: 10,
                unitCost: 10,
                warnings: ["missing_code"],
              },
            ],
          },
        })
      );
      await decodePromise;
    });

    expect(screen.queryByText("inventory_at.incomplete_confirm")).toBeNull();
    expect(screen.queryByText(STALE_EXCLUDED_DESCRIPTION_RE)).toBeNull();
  });
});
