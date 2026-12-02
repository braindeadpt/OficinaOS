// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TradeIn, TradeInListResponse } from "@/lib/api-trade-ins";

const mocks = vi.hoisted(() => ({
  fetchMargins: vi.fn(),
  fetchTradeIns: vi.fn(),
  t: (key: string) => key,
}));

vi.mock("@/lib/api-trade-ins", () => ({
  fetchTradeInMargins: (...args: unknown[]) => mocks.fetchMargins(...args),
  fetchTradeIns: (...args: unknown[]) => mocks.fetchTradeIns(...args),
}));
vi.mock("@/hooks/use-can", () => ({ useCan: () => false }));
vi.mock("@/hooks/use-format-currency", () => ({
  useFormatCurrency: () => (value: number) => `€${value}`,
}));
vi.mock("@/components/modules/tasks/record-workflow", () => ({
  RecordWorkflow: () => null,
}));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: mocks.t }),
}));

import TradeInsPage from "../trade-ins/index";

function item(code: string): TradeIn {
  return {
    code,
    condition: "GOOD",
    customer: { name: "Cliente", phone: "1" },
    deviceBrand: "Apple",
    deviceModel: "iPhone",
    id: code,
    imei: null,
    purchasePrice: "1.00",
    resalePrice: "2.00",
    status: "PURCHASED",
  } as TradeIn;
}

function pageWith(code: string): TradeInListResponse {
  return { items: [item(code)], limit: 20, page: 1, total: 1 };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("TradeInsPage list ordering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchMargins.mockResolvedValue(null);
  });

  it("runs the initial load once with the stable translation function", async () => {
    mocks.fetchTradeIns.mockResolvedValue(pageWith("RET-1"));

    render(<TradeInsPage />);

    expect(await screen.findByText("RET-1")).toBeInTheDocument();
    expect(mocks.fetchTradeIns).toHaveBeenCalledTimes(1);
  });

  it("ignores an older response that finishes after the newest one", async () => {
    const first = deferred<TradeInListResponse>();
    const second = deferred<TradeInListResponse>();
    mocks.fetchTradeIns
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    render(<TradeInsPage />);
    fireEvent.click(
      await screen.findByRole("button", { name: "tradeins.status_purchased" })
    );
    await waitFor(() => expect(mocks.fetchTradeIns).toHaveBeenCalledTimes(2));

    second.resolve(pageWith("RET-NEW"));
    first.resolve(pageWith("RET-OLD"));
    await waitFor(() => {
      expect(document.body.textContent).toContain("RET-NEW");
    });
    expect(document.body.textContent).not.toContain("RET-OLD");
  });
});
