// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TradeIn } from "@/lib/api-trade-ins";
import TradeInDocumentsModal from "../trade-in-documents-modal";

const mocks = vi.hoisted(() => ({
  canViewPersonal: false,
  fetchTradeInDocuments: vi.fn(),
}));

vi.mock("@/hooks/use-can", () => ({
  useCan: (permissions: { tradeins?: string[] }) =>
    permissions.tradeins?.includes("viewPersonal")
      ? mocks.canViewPersonal
      : true,
}));

vi.mock("@/lib/api-trade-ins", () => ({
  deleteTradeInDocument: vi.fn(),
  fetchTradeInDocuments: mocks.fetchTradeInDocuments,
  uploadTradeInDocument: vi.fn(),
}));

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: translate }),
}));

function translate(key: string) {
  const translations: Record<string, string> = {
    "tradeins.seller_data": "Dados do vendedor",
    "tradeins.seller_data_no_permission": "Dados do vendedor — sem permissão",
  };
  return translations[key] ?? key;
}

const SELLER_ID_RE = /12345678/;
const SELLER_ADDRESS_RE = /Rua das Flores/;

const tradeIn = {
  code: "RET-2026-000001",
  id: "ti-1",
  sellerAddress: "Rua das Flores 10",
  sellerIdNumber: "12345678",
  sellerIdType: "CC",
} as TradeIn;

describe("TradeInDocumentsModal seller data", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canViewPersonal = false;
    mocks.fetchTradeInDocuments.mockReturnValue(new Promise(() => undefined));
  });

  it("shows the no-permission message and hides seller personal data", () => {
    render(<TradeInDocumentsModal onClose={vi.fn()} tradeIn={tradeIn} />);

    expect(
      screen.getByText("Dados do vendedor — sem permissão")
    ).toBeInTheDocument();
    expect(screen.queryByText(SELLER_ID_RE)).not.toBeInTheDocument();
    expect(screen.queryByText(SELLER_ADDRESS_RE)).not.toBeInTheDocument();
  });

  it("shows seller personal data with tradeins:viewPersonal", () => {
    mocks.canViewPersonal = true;
    render(<TradeInDocumentsModal onClose={vi.fn()} tradeIn={tradeIn} />);

    expect(screen.getByText(SELLER_ID_RE)).toBeInTheDocument();
    expect(screen.getByText(SELLER_ADDRESS_RE)).toBeInTheDocument();
    expect(
      screen.queryByText("Dados do vendedor — sem permissão")
    ).not.toBeInTheDocument();
  });
});
