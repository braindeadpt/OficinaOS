// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import api from "@/lib/api";
import SettingsTradeTab from "../settings-trade-tab";

vi.mock("react-i18next", () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn(() => Promise.resolve("data:image/png;base64,qr")),
  },
}));

vi.mock("@/lib/api", () => ({
  default: {
    delete: vi.fn(),
    get: vi.fn(),
    post: vi.fn(),
  },
  getErrorMessage: (_err: unknown, fallback: string) => fallback,
}));

const disconnectedStatus = {
  clientId: null,
  connectedAt: null,
  linked: false,
  nifMasked: null,
  scopes: [],
  sellerName: null,
};

const linkedStatus = {
  clientId: "client-1",
  connectedAt: "2026-01-02T10:00:00.000Z",
  linked: true,
  nifMasked: "***1234",
  scopes: ["read", "publish"],
  sellerName: "Loja Trade",
};

const pairing = {
  deviceCode: "dc_test_device_code",
  expiresIn: 600,
  interval: 0,
  userCode: "ABCD2345",
  verificationUri: "https://trade.oficinaos.app/ligar",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function renderTab(onToast = vi.fn()) {
  render(<SettingsTradeTab onToast={onToast} />);
  return onToast;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("SettingsTradeTab", () => {
  it("starts device-code linking and shows the user code and QR", async () => {
    vi.mocked(api.get).mockResolvedValue({ data: disconnectedStatus });
    vi.mocked(api.post).mockResolvedValue({ data: pairing });
    renderTab();

    fireEvent.click(
      await screen.findByRole("button", { name: "trade_connect_button" })
    );

    expect(await screen.findByText("ABCD2345")).toBeInTheDocument();
    expect(await screen.findByAltText("trade_qr_alt")).toHaveAttribute(
      "src",
      "data:image/png;base64,qr"
    );
    expect(screen.getByText("trade_waiting_approval")).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith("/settings/trade/connect/start");
  });

  it("polls until linked and replaces the pairing view with the account state", async () => {
    const onToast = vi.fn();
    const poll = deferred<{
      data: { state: "linked"; status: typeof linkedStatus };
    }>();
    vi.mocked(api.get).mockResolvedValue({ data: disconnectedStatus });
    vi.mocked(api.post).mockImplementation((url: string) => {
      if (url === "/settings/trade/connect/start") {
        return Promise.resolve({ data: pairing });
      }
      return poll.promise;
    });
    renderTab(onToast);

    fireEvent.click(
      await screen.findByRole("button", { name: "trade_connect_button" })
    );
    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith("/settings/trade/connect/poll", {
        deviceCode: pairing.deviceCode,
      });
    });
    await act(async () => {
      poll.resolve({ data: { state: "linked", status: linkedStatus } });
      await Promise.resolve();
    });

    expect(await screen.findByText("trade_connected")).toBeInTheDocument();
    expect(screen.getAllByText("Loja Trade").length).toBeGreaterThan(0);
    expect(screen.getByText("***1234")).toBeInTheDocument();
    expect(screen.getByText("trade_scope_read")).toBeInTheDocument();
    expect(screen.getByText("trade_scope_publish")).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith("/settings/trade/connect/poll", {
      deviceCode: pairing.deviceCode,
    });
    expect(onToast).toHaveBeenCalledWith("trade_connect_success", "success");
  });

  it.each([
    "linked",
    "pending",
  ] as const)("waits on Cancel and reconciles a %s poll", async (state) => {
    const poll = deferred<{
      data: { state: typeof state; status: typeof linkedStatus };
    }>();
    vi.mocked(api.get).mockResolvedValue({ data: disconnectedStatus });
    vi.mocked(api.post)
      .mockResolvedValueOnce({ data: pairing })
      .mockReturnValueOnce(poll.promise);
    const { rerender } = render(<SettingsTradeTab onToast={vi.fn()} />);

    fireEvent.click(
      await screen.findByRole("button", { name: "trade_connect_button" })
    );
    await waitFor(() => {
      expect(api.post).toHaveBeenCalledTimes(2);
    });
    rerender(<SettingsTradeTab onToast={vi.fn()} />);
    fireEvent.click(
      screen.getByRole("button", { name: "trade_cancel_pairing" })
    );

    expect(
      screen.queryByRole("button", { name: "trade_connect_button" })
    ).not.toBeInTheDocument();
    await act(async () => {
      poll.resolve({ data: { state, status: linkedStatus } });
      await poll.promise;
    });

    expect(
      screen.getByRole("button", {
        name: state === "linked" ? "trade_disconnect" : "trade_connect_button",
      })
    ).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledTimes(2);
  });

  it("keeps the newest status when reads finish out of order", async () => {
    const stale = deferred<{ data: typeof disconnectedStatus }>();
    vi.mocked(api.get)
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ data: linkedStatus });
    const { rerender } = render(<SettingsTradeTab onToast={vi.fn()} />);
    rerender(<SettingsTradeTab onToast={vi.fn()} />);

    expect(await screen.findByText("trade_connected")).toBeInTheDocument();
    await act(async () => {
      stale.resolve({ data: disconnectedStatus });
      await stale.promise;
    });

    expect(screen.getByText("trade_connected")).toBeInTheDocument();
  });

  it("ignores a status read that predates a disconnect", async () => {
    const stale = deferred<{ data: typeof linkedStatus }>();
    const disconnect = deferred<{
      data: { ok: true; remoteRevoked: boolean };
    }>();
    vi.mocked(api.get)
      .mockResolvedValueOnce({ data: linkedStatus })
      .mockReturnValueOnce(stale.promise);
    vi.mocked(api.delete).mockReturnValueOnce(disconnect.promise);
    const { rerender } = render(<SettingsTradeTab onToast={vi.fn()} />);
    const button = await screen.findByRole("button", {
      name: "trade_disconnect",
    });
    rerender(<SettingsTradeTab onToast={vi.fn()} />);

    fireEvent.click(button);
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "trade_disconnect",
      })
    );
    await act(async () => {
      stale.resolve({ data: { ...linkedStatus, sellerName: "Stale seller" } });
      await stale.promise;
    });
    expect(screen.queryByText("Stale seller")).not.toBeInTheDocument();

    await act(async () => {
      disconnect.resolve({ data: { ok: true, remoteRevoked: false } });
      await disconnect.promise;
    });
    expect(
      screen.getByRole("button", { name: "trade_connect_button" })
    ).toBeInTheDocument();
  });

  it("shows the expired message when the Trade refuses the device code", async () => {
    vi.mocked(api.get).mockResolvedValue({ data: disconnectedStatus });
    vi.mocked(api.post).mockImplementation((url: string) => {
      if (url === "/settings/trade/connect/start") {
        return Promise.resolve({ data: pairing });
      }
      return Promise.resolve({ data: { state: "expired" } });
    });
    renderTab();

    fireEvent.click(
      await screen.findByRole("button", { name: "trade_connect_button" })
    );

    expect(
      await screen.findByText("trade_pairing_expired")
    ).toBeInTheDocument();
  });

  it("confirms before disconnecting and clears the linked account locally", async () => {
    const onToast = vi.fn();
    const deleteRequest = deferred<{
      data: { ok: true; remoteRevoked: boolean };
    }>();
    vi.mocked(api.get).mockResolvedValue({ data: linkedStatus });
    vi.mocked(api.delete).mockImplementation(() => deleteRequest.promise);
    renderTab(onToast);

    fireEvent.click(
      await screen.findByRole("button", { name: "trade_disconnect" })
    );
    expect(screen.getByText("trade_disconnect_confirm")).toBeInTheDocument();

    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "trade_disconnect",
      })
    );

    await waitFor(() => {
      expect(api.delete).toHaveBeenCalledWith("/settings/trade");
    });
    await act(async () => {
      deleteRequest.resolve({ data: { ok: true, remoteRevoked: false } });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith(
        "trade_disconnect_local_only",
        "success"
      );
    });
    expect(
      await screen.findByRole("button", { name: "trade_connect_button" })
    ).toBeInTheDocument();
  });

  it("surfaces a failed pairing start without exposing implementation details", async () => {
    const onToast = vi.fn();
    vi.mocked(api.get).mockResolvedValue({ data: disconnectedStatus });
    vi.mocked(api.post).mockRejectedValue(new Error("network down"));
    renderTab(onToast);

    fireEvent.click(
      await screen.findByRole("button", { name: "trade_connect_button" })
    );

    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith("trade_connect_failed", "error");
    });
  });
});
