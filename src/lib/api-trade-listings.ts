import api from "@/lib/api";

export type TradeListingSource = "job" | "tradein";

export interface TradeListingLink {
  externalRef: string;
  lastSyncedAt: string | null;
  listingId: string;
  status: string;
  url: string;
}

export interface TradeReferencePrice {
  avgCents: number | null;
  condition: string | null;
  maxCents: number | null;
  medianCents: number | null;
  minCents: number | null;
  modelKey: string;
  samples: number;
  sellers: number;
  source?: string;
  windowDays?: number;
}

export interface TradeListingPrefill {
  account: {
    autoPublish: boolean;
    sellerId: string;
    sellerName: string | null;
  };
  draft: {
    brand: string;
    capacity?: string;
    color?: string;
    condition: string;
    model: string;
    priceCents: number | null;
    region: string;
  };
  link: TradeListingLink | null;
  photos: { id: string; path: string; stage: string | null }[];
  reference: TradeReferencePrice | null;
}

export interface CreateTradeListingInput {
  brand: string;
  capacity?: string;
  color?: string;
  condition: string;
  model: string;
  photoIds: string[];
  priceCents: number;
  region: string;
  tradeSellerId: string;
}

export interface CreateTradeListingResult {
  link: TradeListingLink;
  photoFailures: number;
  publishWarning: boolean;
  warnings: { code: string }[];
}

function path(source: TradeListingSource, sourceId: string): string {
  return `/trade/listings/${source}/${encodeURIComponent(sourceId)}`;
}

export function renderedTradePhotoUrl(jobId: string, photoId: string): string {
  return `${api.defaults.baseURL}/trade/listings/job/${encodeURIComponent(
    jobId
  )}/photos/${encodeURIComponent(photoId)}/rendered`;
}

export async function fetchTradeListingPrefill(
  source: TradeListingSource,
  sourceId: string,
  condition?: string
): Promise<TradeListingPrefill> {
  const res = await api.get<TradeListingPrefill>(
    `${path(source, sourceId)}/prefill`,
    {
      params: condition ? { condition } : {},
    }
  );
  return res.data;
}

export async function createTradeListing(
  source: TradeListingSource,
  sourceId: string,
  input: CreateTradeListingInput
): Promise<CreateTradeListingResult> {
  const res = await api.post<CreateTradeListingResult>(
    path(source, sourceId),
    input
  );
  return res.data;
}

export async function fetchTradeListingState(
  source: TradeListingSource,
  sourceId: string
): Promise<{ link: TradeListingLink | null; synced: boolean }> {
  const res = await api.get<{ link: TradeListingLink | null; synced: boolean }>(
    path(source, sourceId)
  );
  return res.data;
}
