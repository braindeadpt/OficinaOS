import api from "@/lib/api";

export type TradeInStatus = "OFFERED" | "PURCHASED" | "CANCELLED" | "SOLD";

export interface TradeIn {
  code: string;
  color: string | null;
  condition: string;
  createdAt: string;
  createdBy: { id: string; name: string; username: string } | null;
  customer: { id: string; name: string; phone: string };
  customerId: string;
  deviceBrand: string;
  deviceModel: string;
  functionalChecklist: Record<string, string> | null;
  id: string;
  idDocumentVerified: boolean;
  imei: string | null;
  notes: string | null;
  paymentMethod: string;
  // Projeção por permissão: o preço de compra só vem com parts:viewCost e
  // os dados pessoais do vendedor só com tradeins:viewPersonal.
  purchasePrice?: string;
  resalePrice: string | null;
  sellerAddress?: string | null;
  sellerIdNumber?: string;
  sellerIdType?: string;
  signatureDataUrl: string | null;
  status: TradeInStatus;
  storage: string | null;
  updatedAt: string;
}

export interface TradeInListResponse {
  items: TradeIn[];
  limit: number;
  page: number;
  total: number;
}

export interface CreateTradeInInput {
  color: string;
  condition: string;
  customerId: string;
  deviceBrand: string;
  deviceModel: string;
  functionalChecklist?: Record<string, "ok" | "fail">;
  idDocumentVerified?: boolean;
  imei?: string;
  notes?: string;
  paymentMethod: string;
  purchasePrice: number;
  resalePrice?: number;
  sellerAddress: string;
  sellerIdNumber: string;
  sellerIdType: string;
  signatureDataUrl?: string;
  storage?: string;
}

export async function fetchTradeIns(params: {
  limit?: number;
  page?: number;
  status?: TradeInStatus | "";
}): Promise<TradeInListResponse> {
  const res = await api.get<TradeInListResponse>("/trade-ins", { params });
  return res.data;
}

export async function fetchAllPurchasedTradeIns(): Promise<TradeIn[]> {
  const limit = 100;
  const first = await fetchTradeIns({ limit, page: 1, status: "PURCHASED" });
  const items = [...first.items];
  const pages = Math.ceil(first.total / limit);
  for (let page = 2; page <= pages; page += 1) {
    const next = await fetchTradeIns({ limit, page, status: "PURCHASED" });
    items.push(...next.items);
  }
  return items;
}

export async function fetchTradeIn(id: string): Promise<TradeIn> {
  const res = await api.get<TradeIn>(`/trade-ins/${id}`);
  return res.data;
}

export async function createTradeIn(
  input: CreateTradeInInput
): Promise<TradeIn> {
  const res = await api.post<TradeIn>("/trade-ins", input);
  return res.data;
}

export async function updateTradeIn(
  id: string,
  input: Partial<Omit<CreateTradeInInput, "resalePrice">> & {
    resalePrice?: number | null;
  }
): Promise<TradeIn> {
  const res = await api.patch<TradeIn>(`/trade-ins/${id}`, input);
  return res.data;
}

export async function transitionTradeIn(
  id: string,
  status: TradeInStatus
): Promise<TradeIn> {
  const res = await api.post<TradeIn>(`/trade-ins/${id}/transition`, {
    status,
  });
  return res.data;
}

export interface TradeInDocumentMeta {
  createdAt: string;
  fileName: string;
  id: string;
  kind: "ID_DOCUMENT" | "ORIGINAL_INVOICE";
  mimeType: string;
  sizeBytes: number;
}

export interface TradeInMarginReport {
  items: Array<{
    date: string;
    device: string;
    marginCents: number;
    purchasePriceCents: number;
    ratePercent: number;
    salePriceCents: number;
    source: "SALE" | "JOB";
    tradeInCode: string;
    vatOnMarginCents: number;
  }>;
  ratePercent: number;
  totals: { marginCents: number; vatOnMarginCents: number };
}

export async function fetchTradeInDocuments(
  id: string
): Promise<TradeInDocumentMeta[]> {
  const res = await api.get<TradeInDocumentMeta[]>(
    `/trade-ins/${id}/documents`
  );
  return res.data;
}

export async function uploadTradeInDocument(
  id: string,
  file: File,
  kind: TradeInDocumentMeta["kind"]
): Promise<TradeInDocumentMeta> {
  const body = new FormData();
  body.append("kind", kind);
  body.append("file", file);
  const res = await api.post<TradeInDocumentMeta>(
    `/trade-ins/${id}/documents`,
    body
  );
  return res.data;
}

export async function deleteTradeInDocument(
  id: string,
  documentId: string
): Promise<void> {
  await api.delete(`/trade-ins/${id}/documents/${documentId}`);
}

export async function fetchTradeInMargins(params?: {
  from?: string;
  to?: string;
}): Promise<TradeInMarginReport> {
  const res = await api.get<TradeInMarginReport>("/trade-ins/margins", {
    params,
  });
  return res.data;
}
