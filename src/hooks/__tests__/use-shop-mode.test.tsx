// @vitest-environment jsdom

import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import api from "@/lib/api";
import { useShopModeStore } from "@/stores/shop-mode";
import { useShopMode } from "../use-shop-mode";

vi.mock("@/lib/api", () => ({
  default: { get: vi.fn() },
}));

const get = vi.mocked(api.get);

describe("useShopMode", () => {
  beforeEach(() => {
    get.mockReset();
    useShopModeStore.setState({ error: false, shopMode: null });
  });

  it("resolve o modo quando o pedido corre bem", async () => {
    get.mockResolvedValue({ data: { shopMode: "ponto_only" } });
    const { result } = renderHook(() => useShopMode());

    await waitFor(() => expect(result.current.isPontoOnly).toBe(true));
    expect(result.current.isLoading).toBe(false);
  });

  it("fail-closed: erro transitório mantém isLoading — nunca assume repair_shop", async () => {
    get.mockRejectedValue(new Error("rede em baixo"));
    const { result } = renderHook(() => useShopMode());

    await waitFor(() => expect(useShopModeStore.getState().error).toBe(true));
    // O erro não liberta a UI de oficina: continua a carregar.
    expect(result.current.isLoading).toBe(true);
    expect(result.current.isPontoOnly).toBe(false);
  });

  it("tenta de novo automaticamente e recupera quando a API volta", async () => {
    get.mockRejectedValueOnce(new Error("falha transitória"));
    const { result } = renderHook(() => useShopMode());

    await waitFor(() => expect(useShopModeStore.getState().error).toBe(true));
    expect(result.current.isLoading).toBe(true);

    get.mockResolvedValue({ data: { shopMode: "repair_shop" } });
    // o retry corre num intervalo de 4 s — o waitFor cobre esse tempo
    await waitFor(() => expect(result.current.isLoading).toBe(false), {
      timeout: 6000,
    });
    expect(result.current.shopMode).toBe("repair_shop");
  }, 10_000);
});
