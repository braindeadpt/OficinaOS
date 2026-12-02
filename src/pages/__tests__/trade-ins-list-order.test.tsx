// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  TradeIn,
  TradeInListResponse,
  TradeInStatus,
} from "@/lib/api-trade-ins";

const mocks = vi.hoisted(() => ({
  fetchMargins: vi.fn(),
  fetchTradeIns: vi.fn(),
  t: (key: string) => key,
  transition: vi.fn(),
}));

vi.mock("@/lib/api-trade-ins", () => ({
  fetchTradeInMargins: (...args: unknown[]) => mocks.fetchMargins(...args),
  fetchTradeIns: (...args: unknown[]) => mocks.fetchTradeIns(...args),
  transitionTradeIn: (...args: unknown[]) => mocks.transition(...args),
}));
vi.mock("@/hooks/use-can", () => ({
  useCan: (perm: { tradeins?: string[] }) =>
    perm.tradeins?.includes("edit") === true,
}));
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

function item(code: string, status: TradeInStatus = "PURCHASED"): TradeIn {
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
    status,
  } as TradeIn;
}

function pageWith(
  code: string,
  status: TradeInStatus = "PURCHASED"
): TradeInListResponse {
  return { items: [item(code, status)], limit: 20, page: 1, total: 1 };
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
    vi.resetAllMocks();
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

  it("uses the current filter when refreshing after a transition", async () => {
    const transition = deferred<TradeIn>();
    const filterLoad = deferred<TradeInListResponse>();
    const refreshLoad = deferred<TradeInListResponse>();
    mocks.transition.mockReturnValue(transition.promise);
    mocks.fetchTradeIns
      .mockResolvedValueOnce(pageWith("RET-OFFERED", "OFFERED"))
      .mockReturnValueOnce(filterLoad.promise)
      .mockReturnValueOnce(refreshLoad.promise);

    render(<TradeInsPage />);
    fireEvent.click(
      await screen.findByRole("button", { name: "tradeins.action_purchase" })
    );
    fireEvent.click(
      screen.getByRole("button", { name: "tradeins.confirm_yes" })
    );
    expect(mocks.transition).toHaveBeenCalledWith("RET-OFFERED", "PURCHASED");

    fireEvent.click(
      screen.getByRole("button", { name: "tradeins.status_purchased" })
    );
    await waitFor(() => expect(mocks.fetchTradeIns).toHaveBeenCalledTimes(2));

    transition.resolve(item("RET-OFFERED", "PURCHASED"));
    await waitFor(() => expect(mocks.fetchTradeIns).toHaveBeenCalledTimes(3));
    expect(mocks.fetchTradeIns).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ limit: 20, page: 1, status: "PURCHASED" })
    );

    refreshLoad.resolve(pageWith("RET-REFRESHED", "PURCHASED"));
    await waitFor(() => {
      expect(document.body.textContent).toContain("RET-REFRESHED");
    });
  });
});
