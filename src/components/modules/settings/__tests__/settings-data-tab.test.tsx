// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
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
  getErrorMessage: (error: { message?: string }, fallback: string) =>
    error.message || fallback,
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

const OLD_BATCH_TEXT = /antigos\.csv/;
const RECENT_BATCH_TEXT = /recentes\.csv/;
const REFRESHED_BATCH_TEXT = /refrescado\.csv/;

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
  vi.mocked(api.get).mockImplementation((url: string) =>
    Promise.resolve({
      data: url === "/import/batches" ? { items: [], nextOffset: null } : [],
    } as never)
  );
});

describe("SettingsDataTab — aviso de transferência insegura", () => {
  it("mostra a nota junto dos três botões Excel", () => {
    render(<SettingsDataTab />);

    expect(screen.getAllByText("download_insecure_note")).toHaveLength(3);
    expect(screen.getAllByRole("button", { name: "Excel" })).toHaveLength(3);
  });

  it("oferece modelos e aplica o perfil documentado do Moloni", async () => {
    const { container } = render(<SettingsDataTab />);

    expect(screen.getByText("data_io.templates_title")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "XLSX" })).toBeInTheDocument();
    const input = container.querySelector(
      'input[type="file"]'
    ) as HTMLInputElement;
    expect(input.accept).toContain(".xls");

    const file = new File(
      ["Nome;Contribuinte;Telefone\nCliente Teste;123456789;912345678"],
      "moloni-clientes.csv",
      { type: "text/csv" }
    );
    fireEvent.change(input, { target: { files: [file] } });

    const profileSelect = await screen.findByLabelText(
      "data_io.profiles_label"
    );
    expect(
      screen.getByText("data_io.profile_moloni_customers")
    ).toBeInTheDocument();
    fireEvent.change(profileSelect, {
      target: { value: "moloni-customers" },
    });

    expect(screen.getByLabelText("data_io.import_field_taxId")).toHaveValue(
      "contribuinte"
    );
    expect(screen.getByLabelText("data_io.import_field_name")).toHaveValue(
      "nome"
    );
  });

  it("aceita escolher um .xls e explica a conversão necessária", async () => {
    const { container } = render(<SettingsDataTab />);
    const input = container.querySelector(
      'input[type="file"]'
    ) as HTMLInputElement;
    const file = new File(["a;b"], "antigo.xls", {
      type: "application/vnd.ms-excel",
    });

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("data_io.xls_unsupported");
    });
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

  it("carrega lotes antigos com o botão de paginação", async () => {
    const firstBatch = {
      createdAt: "2026-01-02T00:00:00.000Z",
      createdCount: 1,
      entity: "customers",
      errorCount: 0,
      fileName: "recentes.csv",
      id: "batch-1",
      reviewCount: 0,
      skippedCount: 0,
      status: "COMPLETED",
      totalRows: 1,
      updatedCount: 0,
    };
    const oldBatch = { ...firstBatch, fileName: "antigos.csv", id: "batch-2" };
    vi.mocked(api.get).mockImplementation((url: string, config?: unknown) => {
      const offset = (config as { params?: { offset?: number } } | undefined)
        ?.params?.offset;
      if (url !== "/import/batches") {
        return Promise.resolve({ data: [] } as never);
      }
      if (offset) {
        return Promise.resolve({
          data: { items: [oldBatch], nextOffset: null },
        } as never);
      }
      return Promise.resolve({
        data: { items: [firstBatch], nextOffset: 20 },
      } as never);
    });

    render(<SettingsDataTab />);
    fireEvent.click(await screen.findByRole("button", { name: "load_more" }));

    await waitFor(() => {
      expect(screen.getByText(OLD_BATCH_TEXT)).toBeInTheDocument();
    });
    expect(screen.getByText(RECENT_BATCH_TEXT)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "load_more" })).toBeNull();
    expect(api.get).toHaveBeenCalledWith("/import/batches", {
      params: { offset: 20 },
    });
  });

  it("mantém o cursor quando carregar outra página falha", async () => {
    const batch = {
      createdAt: "2026-01-02T00:00:00.000Z",
      createdCount: 1,
      entity: "customers",
      errorCount: 0,
      fileName: "recentes.csv",
      id: "batch-1",
      reviewCount: 0,
      skippedCount: 0,
      status: "COMPLETED",
      totalRows: 1,
      updatedCount: 0,
    };
    vi.mocked(api.get).mockImplementation((url: string, config?: unknown) => {
      if (url !== "/import/batches") {
        return Promise.resolve({ data: [] } as never);
      }
      const offset = (config as { params?: { offset?: number } } | undefined)
        ?.params?.offset;
      if (offset === 20) {
        return Promise.reject(new Error("network") as never);
      }
      return Promise.resolve({
        data: { items: [batch], nextOffset: 20 },
      } as never);
    });

    render(<SettingsDataTab />);
    fireEvent.click(await screen.findByRole("button", { name: "load_more" }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("data_io.batches_load_failed");
    });
    expect(
      screen.getByRole("button", { name: "load_more" })
    ).toBeInTheDocument();
  });

  it("descarta uma página antiga quando a lista é refrescada", async () => {
    const batch = {
      createdAt: "2026-01-02T00:00:00.000Z",
      createdCount: 1,
      entity: "customers",
      errorCount: 0,
      fileName: "recentes.csv",
      id: "batch-1",
      reviewCount: 0,
      skippedCount: 0,
      status: "COMPLETED",
      totalRows: 1,
      updatedCount: 0,
    };
    const refreshed = { ...batch, fileName: "refrescado.csv", id: "batch-3" };
    const oldPage = { ...batch, fileName: "antigos.csv", id: "batch-2" };
    let firstPageCalls = 0;
    let resolveOldPage: ((value: { data: unknown }) => void) | undefined;
    vi.mocked(api.get).mockImplementation((url: string, config?: unknown) => {
      if (url !== "/import/batches") {
        return Promise.resolve({ data: [] } as never);
      }
      const offset = (config as { params?: { offset?: number } } | undefined)
        ?.params?.offset;
      if (offset === 20) {
        return new Promise((resolve) => {
          resolveOldPage = resolve as (value: { data: unknown }) => void;
        }) as never;
      }
      firstPageCalls += 1;
      return Promise.resolve({
        data: {
          items: [firstPageCalls === 1 ? batch : refreshed],
          nextOffset: 20,
        },
      } as never);
    });

    render(<SettingsDataTab />);
    fireEvent.click(await screen.findByRole("button", { name: "load_more" }));
    fireEvent.click(screen.getByRole("button", { name: "refresh" }));
    await screen.findByText(REFRESHED_BATCH_TEXT);
    resolveOldPage?.({ data: { items: [oldPage], nextOffset: null } });

    await waitFor(() => {
      expect(screen.queryByText(OLD_BATCH_TEXT)).toBeNull();
    });
    expect(screen.getByText(REFRESHED_BATCH_TEXT)).toBeInTheDocument();
  });

  it("bloqueia uma página antiga enquanto o refresh está pendente", async () => {
    const batch = {
      createdAt: "2026-01-02T00:00:00.000Z",
      createdCount: 1,
      entity: "customers",
      errorCount: 0,
      fileName: "recentes.csv",
      id: "batch-1",
      reviewCount: 0,
      skippedCount: 0,
      status: "COMPLETED",
      totalRows: 1,
      updatedCount: 0,
    };
    const refreshed = { ...batch, fileName: "refrescado.csv", id: "batch-3" };
    let firstPageCalls = 0;
    let appendCalls = 0;
    let resolveRefresh: ((value: { data: unknown }) => void) | undefined;
    vi.mocked(api.get).mockImplementation((url: string, config?: unknown) => {
      if (url !== "/import/batches") {
        return Promise.resolve({ data: [] } as never);
      }
      const offset = (config as { params?: { offset?: number } } | undefined)
        ?.params?.offset;
      if (offset === 20) {
        appendCalls += 1;
        return Promise.resolve({
          data: { items: [], nextOffset: null },
        } as never);
      }
      firstPageCalls += 1;
      if (firstPageCalls === 1) {
        return Promise.resolve({
          data: { items: [batch], nextOffset: 20 },
        } as never);
      }
      return new Promise((resolve) => {
        resolveRefresh = resolve as (value: { data: unknown }) => void;
      }) as never;
    });

    render(<SettingsDataTab />);
    await screen.findByText(RECENT_BATCH_TEXT);
    fireEvent.click(screen.getByRole("button", { name: "refresh" }));
    fireEvent.click(screen.getByRole("button", { name: "load_more" }));

    expect(appendCalls).toBe(0);
    resolveRefresh?.({ data: { items: [refreshed], nextOffset: 20 } });
    await screen.findByText(REFRESHED_BATCH_TEXT);
    fireEvent.click(screen.getByRole("button", { name: "load_more" }));

    await waitFor(() => {
      expect(appendCalls).toBe(1);
    });
  });

  it("mostra o erro traduzido quando um lote mais recente bloqueia o undo", async () => {
    const batch = {
      createdAt: "2026-01-01T00:00:00.000Z",
      createdCount: 1,
      entity: "parts",
      errorCount: 0,
      fileName: "artigos.csv",
      id: "batch-1",
      reviewCount: 0,
      skippedCount: 0,
      status: "COMPLETED",
      totalRows: 1,
      updatedCount: 0,
    };
    vi.mocked(api.get).mockImplementation((url: string) =>
      Promise.resolve({
        data:
          url === "/import/batches" ? { items: [batch], nextOffset: null } : [],
      } as never)
    );
    vi.mocked(api.post).mockRejectedValue({
      code: "IMPORT_UNDO_NEWER_FIRST",
      message: "errors.import_undo_newer_first",
    } as never);

    render(<SettingsDataTab />);
    fireEvent.click(
      (await screen.findAllByRole("button", { name: "data_io.undo_batch" }))[0]
    );
    fireEvent.click(
      (await screen.findAllByRole("button", { name: "data_io.undo_batch" })).at(
        -1
      ) as HTMLElement
    );

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        "errors.import_undo_newer_first"
      );
    });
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
