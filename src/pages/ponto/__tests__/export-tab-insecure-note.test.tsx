// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import api from "@/lib/api";
import ExportTab from "@/pages/ponto/export-tab";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    i18n: { language: "en" },
    t: (key: string) => key,
  }),
}));

vi.mock("@/lib/api", () => ({
  default: { get: vi.fn() },
}));

vi.mock("@/lib/is-insecure-lan", () => ({
  isInsecureLanHttp: () => true,
}));

vi.mock("@/stores/ponto", () => ({
  usePontoStore: (selector: (state: { tz: string }) => unknown) =>
    selector({ tz: "Europe/Lisbon" }),
}));

vi.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: { shopSettings: null }) => unknown) =>
    selector({ shopSettings: null }),
}));

const fetchAllUsers = vi.fn();

vi.mock("@/stores/users", () => ({
  useUsersStore: (
    selector: (state: {
      allUsersLoaded: boolean;
      fetchAllUsers: typeof fetchAllUsers;
      users: [];
    }) => unknown
  ) =>
    selector({
      allUsersLoaded: true,
      fetchAllUsers,
      users: [],
    }),
}));

describe("ExportTab — aviso de transferência insegura", () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
    vi.mocked(api.get).mockResolvedValue({
      data: { days: [], from: "2026-11-06", to: "2026-12-06" },
    });
  });

  it("mostra a nota junto dos botões Excel de horas e ACT", async () => {
    render(<ExportTab />);

    expect(await screen.findAllByText("download_insecure_note")).toHaveLength(
      2
    );
    expect(screen.getByText("ponto.export_excel")).toBeInTheDocument();
    expect(screen.getByText("ponto.act_export_excel")).toBeInTheDocument();
  });
});
