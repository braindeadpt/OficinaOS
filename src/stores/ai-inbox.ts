import { create } from "zustand";
import api from "@/lib/api";

/**
 * Gate do módulo Pro "ai-inbox" para a UI: a sidebar esconde a entrada e
 * as páginas mostram o estado certo. /api/inbox/status devolve 403 sem
 * permissão inbox:view — também conta como desligado.
 */
interface AiInboxState {
  enabled: boolean | null;
  fetchStatus: () => Promise<boolean>;
}

export const useAiInboxStore = create<AiInboxState>((set) => ({
  enabled: null,
  fetchStatus: async () => {
    try {
      const res = await api.get("/inbox/status");
      const enabled = res.data?.enabled === true;
      set({ enabled });
      return enabled;
    } catch {
      set({ enabled: false });
      return false;
    }
  },
}));
