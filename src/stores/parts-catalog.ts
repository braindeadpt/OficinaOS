import type { PartsCatalog } from "@shared/types";
import { create } from "zustand";
import i18n from "@/i18n";
import api, { getErrorMessage } from "@/lib/api";

interface PartsCatalogState {
  clearError: () => void;
  createPart: (data: {
    code?: string;
    name: string;
    category: string;
    defaultPrice: number;
    supplier?: string;
    supplierId?: string | null;
    listedOnline?: boolean;
    reorderLevel?: number;
    stockQuantity?: number;
  }) => Promise<PartsCatalog>;
  deletePart: (id: string) => Promise<void>;
  error: string | null;
  fetchPartById: (id: string) => Promise<PartsCatalog | null>;
  fetchParts: (params?: {
    cursor?: string;
    limit?: number;
    search?: string;
    category?: string;
    isActive?: boolean;
    needsRestock?: boolean;
  }) => Promise<void>;
  isLoading: boolean;
  isLoadingMore: boolean;
  loadMoreParts: (params?: {
    search?: string;
    category?: string;
    isActive?: boolean;
    needsRestock?: boolean;
  }) => Promise<void>;
  nextCursor: string | null;
  parts: PartsCatalog[];
  stockValuation?: {
    coverage: { known: number; total: number };
    value: number;
  } | null;
  togglePartActive: (id: string, isActive: boolean) => Promise<void>;
  totalCount: number;
  updatePart: (
    id: string,
    data: Record<string, unknown>
  ) => Promise<PartsCatalog>;
}

let fetchSeq = 0;

export const usePartsCatalogStore = create<PartsCatalogState>((set) => ({
  parts: [],
  totalCount: 0,
  nextCursor: null,
  stockValuation: null,
  isLoading: false,
  isLoadingMore: false,
  error: null,

  fetchParts: async (params) => {
    // Corrida de pesquisas: uma resposta lenta de um termo antigo não pode
    // substituir a resposta do termo atual — só o pedido mais recente commita.
    fetchSeq += 1;
    const mySeq = fetchSeq;
    set({ isLoading: true, error: null });
    try {
      const res = await api.get("/parts", { params });
      if (mySeq !== fetchSeq) {
        return;
      }
      set({
        parts: res.data.parts,
        nextCursor: res.data.nextCursor ?? null,
        totalCount: res.data.totalCount ?? 0,
        stockValuation: res.data.stockValuation ?? null,
        isLoading: false,
      });
    } catch (err: unknown) {
      if (mySeq !== fetchSeq) {
        return;
      }
      const message = getErrorMessage(err, i18n.t("errors.fetch_parts"));
      set({ isLoading: false, error: message });
    }
  },

  loadMoreParts: async (params) => {
    const state = usePartsCatalogStore.getState();
    if (!state.nextCursor || state.isLoadingMore) {
      return;
    }
    set({ isLoadingMore: true });
    const mySeq = fetchSeq;
    try {
      const res = await api.get("/parts", {
        params: { ...params, cursor: state.nextCursor },
      });
      // Uma pesquisa nova entretanto invalida a página pedida ao filtro antigo.
      if (mySeq !== fetchSeq) {
        set({ isLoadingMore: false });
        return;
      }
      set((state) => ({
        parts: [...state.parts, ...(res.data.parts ?? [])],
        nextCursor: res.data.nextCursor ?? null,
        isLoadingMore: false,
      }));
    } catch (err: unknown) {
      if (mySeq !== fetchSeq) {
        set({ isLoadingMore: false });
        return;
      }
      const message = getErrorMessage(err, i18n.t("errors.fetch_parts"));
      set({ isLoadingMore: false, error: message });
    }
  },

  fetchPartById: async (id) => {
    try {
      const res = await api.get(`/parts/${id}`);
      return res.data as PartsCatalog;
    } catch {
      return null;
    }
  },

  createPart: async (data) => {
    set({ error: null });
    try {
      const res = await api.post("/parts", data);
      const newPart = res.data as PartsCatalog;
      set((state) => ({
        parts: [newPart, ...state.parts],
        totalCount: state.totalCount + 1,
      }));
      return newPart;
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.create_part"));
      set({ error: message });
      throw new Error(message);
    }
  },

  updatePart: async (id, data) => {
    set({ error: null });
    try {
      const res = await api.patch(`/parts/${id}`, data);
      const updated = res.data as PartsCatalog;
      set((state) => ({
        parts: state.parts.map((p) => (p.id === id ? updated : p)),
      }));
      return updated;
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.update_part"));
      set({ error: message });
      throw new Error(message);
    }
  },

  togglePartActive: async (id, isActive) => {
    set({ error: null });
    try {
      const res = await api.patch(`/parts/${id}/status`, { isActive });
      const updated = res.data as PartsCatalog;
      set((state) => ({
        parts: state.parts.map((p) => (p.id === id ? updated : p)),
      }));
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.toggle_part_status"));
      set({ error: message });
      throw new Error(message);
    }
  },

  deletePart: async (id) => {
    set({ error: null });
    try {
      await api.delete(`/parts/${id}`);
      set((state) => ({
        parts: state.parts.filter((p) => p.id !== id),
        totalCount: state.totalCount - 1,
      }));
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.delete_part"));
      set({ error: message });
      throw new Error(message);
    }
  },

  clearError: () => set({ error: null }),
}));
