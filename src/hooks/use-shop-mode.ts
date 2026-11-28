import { useEffect } from "react";
import { useShopModeStore } from "@/stores/shop-mode";

/**
 * Modo da instância, carregado uma vez por sessão. `null` significa ainda
 * desconhecido — os ecrãs que dependem dele devem esperar em vez de assumir
 * erradamente repair_shop.
 */
export function useShopMode() {
  const shopMode = useShopModeStore((s) => s.shopMode);
  const error = useShopModeStore((s) => s.error);
  const fetchShopMode = useShopModeStore((s) => s.fetchShopMode);

  useEffect(() => {
    if (!(shopMode || error)) {
      fetchShopMode().catch(() => undefined);
    }
  }, [shopMode, error, fetchShopMode]);

  // Fail-closed: enquanto o modo for desconhecido a UI nunca assume
  // repair_shop — uma falha transitória de /ponto/mode não pode libertar
  // a superfície completa de oficina numa instância só-ponto. Tenta de
  // novo a cada 4 s até resolver; com a API em baixo nada funcionaria
  // de qualquer forma.
  useEffect(() => {
    if (shopMode || !error) {
      return;
    }
    const timer = setInterval(() => {
      fetchShopMode().catch(() => undefined);
    }, 4000);
    return () => clearInterval(timer);
  }, [shopMode, error, fetchShopMode]);

  return {
    isLoading: shopMode === null,
    isPontoOnly: shopMode === "ponto_only",
    shopMode,
  };
}
