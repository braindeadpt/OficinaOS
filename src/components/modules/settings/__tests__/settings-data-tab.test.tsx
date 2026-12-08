// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import SettingsDataTab, {
  physicalImportErrorRow,
} from "@/components/modules/settings/settings-data-tab";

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

describe("SettingsDataTab — aviso de transferência insegura", () => {
  it("mostra a nota junto dos três botões Excel", () => {
    render(<SettingsDataTab />);

    expect(screen.getAllByText("download_insecure_note")).toHaveLength(3);
    expect(screen.getAllByRole("button", { name: "Excel" })).toHaveLength(3);
  });
});

describe("physicalImportErrorRow", () => {
  it("maps the logical row to the physical file line after multiline CSV fields", () => {
    expect(physicalImportErrorRow({ row: 3 }, [2, 4])).toBe(4);
    expect(physicalImportErrorRow({ row: 3 }, undefined)).toBe(3);
    expect(physicalImportErrorRow({}, [2, 4])).toBeUndefined();
  });
});
