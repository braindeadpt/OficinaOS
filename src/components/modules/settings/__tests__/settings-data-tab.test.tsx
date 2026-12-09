// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import SettingsDataTab, {
  physicalImportErrorRow,
} from "@/components/modules/settings/settings-data-tab";
import api from "@/lib/api";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/lib/api", () => ({
  default: { get: vi.fn(), post: vi.fn() },
}));

vi.mock("@/lib/is-insecure-lan", () => ({
  isInsecureLanHttp: () => true,
}));

vi.mock("@/components/modules/settings/settings-duplicates-section", () => ({
  default: () => <div />,
}));

const fetchShopSettings = vi.fn();
const saveShopSettings = vi.fn();

vi.mock("@/stores/settings", () => ({
  useSettingsStore: (
    selector: (state: {
      fetchShopSettings: typeof fetchShopSettings;
      saveShopSettings: typeof saveShopSettings;
      shopSettings: null;
    }) => unknown
  ) =>
    selector({
      fetchShopSettings,
      saveShopSettings,
      shopSettings: null,
    }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.get).mockImplementation(() =>
    Promise.resolve({ data: [] } as never)
  );
});

describe("SettingsDataTab — aviso de transferência insegura", () => {
  it("mostra a nota junto dos três botões Excel", () => {
    render(<SettingsDataTab />);

    expect(screen.getAllByText("download_insecure_note")).toHaveLength(3);
    expect(screen.getAllByRole("button", { name: "Excel" })).toHaveLength(3);
  });

  it("omite colunas excluídas ao guardar um mapeamento", async () => {
    vi.mocked(api.post).mockResolvedValue({ data: {} } as never);
    const { container } = render(<SettingsDataTab />);
    const input = container.querySelector(
      'input[type="file"]'
    ) as HTMLInputElement;
    const file = new File(
      ["name;phone\nCliente Teste;912345678"],
      "clientes.csv",
      {
        type: "text/csv",
      }
    );
    fireEvent.change(input, { target: { files: [file] } });

    const nameSelect = await screen.findByLabelText(
      "data_io.import_field_name"
    );
    fireEvent.change(nameSelect, { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("data_io.mapping_name"), {
      target: { value: "Clientes antigos" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "data_io.save_mapping" })
    );

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        "/import/mappings",
        expect.objectContaining({
          mapping: expect.not.objectContaining({ name: "" }),
        })
      );
    });
    const payload = vi.mocked(api.post).mock.calls[0]?.[1] as {
      mapping: Record<string, string>;
    };
    expect(payload.mapping.phone).toBe("phone");
    expect(payload.mapping.name).toBeUndefined();
  });

  it("desativa as opções de importação enquanto uma operação está pendente", async () => {
    vi.mocked(api.post).mockImplementation(
      () => new Promise(() => undefined) as never
    );
    const { container } = render(<SettingsDataTab />);
    const input = container.querySelector(
      'input[type="file"]'
    ) as HTMLInputElement;
    const file = new File(
      ["name;phone\nCliente Teste;912345678"],
      "clientes.csv",
      { type: "text/csv" }
    );

    fireEvent.change(input, { target: { files: [file] } });

    const previewButton = await screen.findByRole("button", {
      name: "data_io.preview_import",
    });
    fireEvent.click(previewButton);

    await waitFor(() => {
      expect(screen.getByLabelText("data_io.duplicate_policy")).toBeDisabled();
      expect(screen.getByLabelText("data_io.import_what")).toBeDisabled();
    });
  });
});

describe("physicalImportErrorRow", () => {
  it("maps the logical row to the physical file line after multiline CSV fields", () => {
    expect(physicalImportErrorRow({ row: 3 }, [2, 4])).toBe(4);
    expect(physicalImportErrorRow({ row: 3 }, undefined)).toBe(3);
    expect(physicalImportErrorRow({}, [2, 4])).toBeUndefined();
  });
});
