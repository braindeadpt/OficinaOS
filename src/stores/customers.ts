import type { Customer } from "@shared/types";
import { create } from "zustand";
import i18n from "@/i18n";
import api, { getErrorMessage } from "@/lib/api";

interface CustomerJob {
  createdAt: string;
  deviceModel: string;
  estimatedCost: number;
  finalCost: number;
  id: string;
  jobCode: string;
  reportedProblem: string;
  status: string;
}

interface CustomerDetail {
  address: string | null;
  createdAt: string;
  email: string | null;
  id: string;
  jobs: CustomerJob[];
  name: string;
  notes: string | null;
  phone: string;
  updatedAt: string;
}

interface CustomerListItem {
  _count: { jobs: number };
  email: string | null;
  id: string;
  name: string;
  phone: string;
  whatsappConsent?: boolean;
  whatsappConsentAt?: string | null;
}

interface ConsentSummary {
  optedIn: number;
  optedOut: number;
}

interface CustomersState {
  clearError: () => void;
  consentSummary: ConsentSummary;
  currentCustomer: CustomerDetail | null;
  customers: CustomerListItem[];
  error: string | null;
  exportCustomersCsv: (
    search?: string,
    consent?: string
  ) => Promise<CustomerListItem[]>;
  fetchCustomer: (id: string) => Promise<void>;
  fetchCustomers: (search?: string, consent?: string) => Promise<void>;
  isExporting: boolean;
  isLoading: boolean;
  isLoadingCustomer: boolean;
  isLoadingMore: boolean;
  isUpdating: boolean;
  loadMoreCustomers: (search?: string, consent?: string) => Promise<void>;
  nextCursor: string | null;
  searchCustomers: (query: string) => Promise<CustomerListItem[]>;
  totalCount: number;
  updateCustomer: (
    id: string,
    data: {
      address?: string;
      email?: string;
      name?: string;
      notes?: string;
      phone?: string;
      taxId?: string;
      whatsappConsent?: boolean;
    }
  ) => Promise<Customer>;
}

let fetchSeq = 0;

export const useCustomersStore = create<CustomersState>((set) => ({
  consentSummary: { optedIn: 0, optedOut: 0 },
  customers: [],
  currentCustomer: null,
  error: null,
  isLoading: false,
  isLoadingCustomer: false,
  isExporting: false,
  isLoadingMore: false,
  isUpdating: false,
  nextCursor: null,
  totalCount: 0,

  // Full-directory export: walks every page of the list endpoint with the
  // active search/consent filters applied, so GDPR campaign and audit
  // exports are complete rather than limited to the first page.
  exportCustomersCsv: async (search, consent) => {
    set({ isExporting: true });
    try {
      const all: CustomerListItem[] = [];
      let cursor: string | undefined;
      let hasMore = true;
      while (hasMore) {
        const params: Record<string, unknown> = { limit: 100 };
        if (search) {
          params.search = search;
        }
        if (consent) {
          params.consent = consent;
        }
        if (cursor) {
          params.cursor = cursor;
        }
        const res = await api.get("/customers", { params });
        const data = res.data as {
          customers: CustomerListItem[];
          nextCursor: string | null;
        };
        all.push(...data.customers);
        cursor = data.nextCursor ?? undefined;
        hasMore = Boolean(data.nextCursor);
      }
      return all;
    } finally {
      set({ isExporting: false });
    }
  },

  fetchCustomers: async (search, consent) => {
    fetchSeq += 1;
    const mySeq = fetchSeq;
    set({ isLoading: true });
    try {
      const params: Record<string, unknown> = { limit: 50 };
      if (search) {
        params.search = search;
      }
      if (consent) {
        params.consent = consent;
      }
      const res = await api.get("/customers", { params });
      if (mySeq !== fetchSeq) {
        return;
      }
      const data = res.data as {
        consentSummary?: ConsentSummary;
        customers: CustomerListItem[];
        nextCursor: string | null;
        totalCount: number;
      };
      set({
        consentSummary: data.consentSummary ?? { optedIn: 0, optedOut: 0 },
        customers: data.customers,
        nextCursor: data.nextCursor,
        totalCount: data.totalCount,
        isLoading: false,
      });
    } catch (err: unknown) {
      if (mySeq !== fetchSeq) {
        return;
      }
      set({
        isLoading: false,
        error: getErrorMessage(err, i18n.t("errors.fetch_customers")),
      });
    }
  },

  loadMoreCustomers: async (search, consent) => {
    const state = useCustomersStore.getState();
    if (!state.nextCursor || state.isLoadingMore) {
      return;
    }
    set({ isLoadingMore: true });
    try {
      const params: Record<string, unknown> = {
        limit: 50,
        cursor: state.nextCursor,
      };
      if (search) {
        params.search = search;
      }
      if (consent) {
        params.consent = consent;
      }
      const res = await api.get("/customers", { params });
      const data = res.data as {
        customers: CustomerListItem[];
        nextCursor: string | null;
      };
      set((s) => ({
        customers: [...s.customers, ...data.customers],
        nextCursor: data.nextCursor,
        isLoadingMore: false,
      }));
    } catch (err: unknown) {
      set({
        isLoadingMore: false,
        error: getErrorMessage(err, i18n.t("errors.fetch_customers")),
      });
    }
  },

  searchCustomers: async (query) => {
    const res = await api.get("/customers/search", {
      params: { q: query, limit: 20 },
    });
    return res.data as CustomerListItem[];
  },

  fetchCustomer: async (id) => {
    set({ isLoadingCustomer: true, error: null });
    try {
      const res = await api.get(`/customers/${id}`);
      set({
        currentCustomer: res.data as CustomerDetail,
        isLoadingCustomer: false,
      });
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.fetch_customer"));
      set({ isLoadingCustomer: false, error: message });
    }
  },

  updateCustomer: async (id, data) => {
    set({ isUpdating: true, error: null });
    try {
      const res = await api.patch(`/customers/${id}`, data);
      const updated = res.data as Customer;
      // The PATCH response has no _count/jobs relations — merge the scalars
      // into the loaded list item and the open detail record so neither
      // goes stale until the next fetch. Dates arrive as ISO strings over
      // JSON; the shared Customer type declares Date, so map explicitly.
      set((state) => ({
        customers: state.customers.map((c) =>
          c.id === id
            ? {
                ...c,
                email: updated.email,
                name: updated.name,
                phone: updated.phone,
                whatsappConsent: updated.whatsappConsent,
                whatsappConsentAt: updated.whatsappConsentAt
                  ? new Date(updated.whatsappConsentAt).toISOString()
                  : null,
              }
            : c
        ),
        currentCustomer:
          state.currentCustomer?.id === id
            ? {
                ...state.currentCustomer,
                address: updated.address,
                email: updated.email,
                name: updated.name,
                notes: updated.notes,
                phone: updated.phone,
              }
            : state.currentCustomer,
        isUpdating: false,
      }));
      return updated;
    } catch (err: unknown) {
      const message = getErrorMessage(err, i18n.t("errors.update_customer"));
      set({ error: message, isUpdating: false });
      throw new Error(message);
    } finally {
      set({ isUpdating: false });
    }
  },

  clearError: () => set({ error: null }),
}));
