import fs from "node:fs/promises";
import path from "node:path";
import { AppError } from "@shared/errors/app-error.js";
import { z } from "zod";
import { loadEnv } from "../config/env.js";
import { getOrCreateShopSettings } from "../repositories/settings.repository.js";
import type { DbClient } from "../repositories/types.js";
import { renderTradePhoto } from "../utils/trade-image.js";
import { getTradeCredentials, tradeFetch } from "./trade.service.js";

const TRAILING_SLASHES = /\/+$/;
const TRADE_CONDITIONS = ["NEW", "A_PLUS", "A", "B", "C", "FOR_PARTS"] as const;
const DEVICE_TYPES = [
  "PHONE",
  "TABLET",
  "LAPTOP",
  "DESKTOP",
  "WATCH",
  "CONSOLE",
  "OTHER",
] as const;
const MAX_TRADE_PHOTOS = 8;
const COMBINING_MARKS = /[\u0300-\u036f]/g;
const STORAGE_TOKEN = /\s*\b(\d+(?:\.\d+)?\s?(?:gb|tb))\b\s*$/i;

const meSchema = z.object({
  autoPublish: z.boolean().optional(),
  city: z.string().nullable().optional(),
  id: z.string().min(1),
  name: z.string().optional(),
});

const referenceSchema = z.object({
  avgCents: z.number().nullable(),
  condition: z.string().nullable(),
  maxCents: z.number().nullable(),
  medianCents: z.number().nullable(),
  minCents: z.number().nullable(),
  modelKey: z.string(),
  samples: z.number(),
  sellers: z.number(),
  source: z.string().optional(),
  windowDays: z.number().optional(),
});

const createListingSchema = z.object({
  id: z.string().min(1),
  status: z.string().min(1),
  warnings: z.array(z.object({ code: z.string() }).passthrough()).optional(),
});

const myListingsSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      status: z.string(),
    })
  ),
});

export const tradeListingWriteSchema = z.strictObject({
  brand: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(160),
  capacity: z.string().trim().max(60).optional(),
  color: z.string().trim().max(40).optional(),
  condition: z.enum(TRADE_CONDITIONS),
  priceCents: z.number().int().min(1).max(100_000_000),
  region: z.string().trim().min(1).max(40),
  photoIds: z.array(z.string().min(1)).max(MAX_TRADE_PHOTOS).default([]),
  tradeSellerId: z.string().trim().min(1).max(120),
});

export type TradeListingSource = "job" | "tradein";
export type TradeListingWriteInput = z.infer<typeof tradeListingWriteSchema>;

function normalizeSearchText(value: string): string {
  return value
    .normalize("NFD")
    .replace(COMBINING_MARKS, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizeModelKey(brand: string, model: string): string {
  return normalizeSearchText(`${brand} ${model}`);
}

function tradeOrigin(): string {
  return loadEnv().TRADE_API_URL.replace(TRAILING_SLASHES, "");
}

function listingUrl(listingId: string): string {
  return `${tradeOrigin()}/mercado/${encodeURIComponent(listingId)}`;
}

function splitCapacity(model: string): { capacity?: string; model: string } {
  const match = model.match(STORAGE_TOKEN);
  if (!match) {
    return { model };
  }
  return {
    capacity: match[1].toUpperCase().replace(/\s+/g, ""),
    model: model.slice(0, match.index).trim() || model,
  };
}

function mapDeviceType(
  category: string | null | undefined
): (typeof DEVICE_TYPES)[number] {
  switch (category) {
    case "phone":
      return "PHONE";
    case "tablet":
      return "TABLET";
    case "laptop":
      return "LAPTOP";
    case "desktop":
      return "DESKTOP";
    case "watch":
      return "WATCH";
    case "console":
      return "CONSOLE";
    default:
      return "OTHER";
  }
}

function mapTradeInCondition(
  condition: string
): (typeof TRADE_CONDITIONS)[number] {
  switch (condition) {
    case "EXCELLENT":
      return "A_PLUS";
    case "GOOD":
      return "A";
    case "FAIR":
      return "B";
    case "POOR":
      return "C";
    default:
      return "B";
  }
}

function externalRef(source: TradeListingSource, sourceId: string): string {
  return `${source === "job" ? "job" : "tradein"}:${sourceId}`;
}

function serializeLink(link: {
  externalRef: string;
  lastSyncedAt: Date | null;
  listingId: string;
  status: string;
}) {
  return {
    externalRef: link.externalRef,
    lastSyncedAt: link.lastSyncedAt?.toISOString() ?? null,
    listingId: link.listingId,
    status: link.status,
    url: listingUrl(link.listingId),
  };
}

async function findLink(
  prisma: DbClient,
  source: TradeListingSource,
  sourceId: string
) {
  return await prisma.tradeListingLink.findUnique({
    where: {
      sourceType_sourceId: {
        sourceType: source === "job" ? "JOB" : "TRADE_IN",
        sourceId,
      },
    },
  });
}

async function loadJobSource(prisma: DbClient, jobId: string) {
  const job = await prisma.job.findUnique({
    where: { id: jobId },
    include: {
      device: { include: { brand: true } },
      photos: { orderBy: { createdAt: "asc" } },
    },
  });
  if (!job) {
    throw new AppError("JOB_NOT_FOUND");
  }
  return job;
}

async function loadTradeInSource(prisma: DbClient, tradeInId: string) {
  const tradeIn = await prisma.tradeIn.findUnique({ where: { id: tradeInId } });
  if (!tradeIn) {
    throw new AppError("TRADE_IN_NOT_FOUND");
  }
  if (tradeIn.status !== "PURCHASED") {
    throw new AppError("TRADE_IN_NOT_SELLABLE");
  }
  return tradeIn;
}

async function readTradeMe(token: string) {
  const res = await tradeFetch("/me", { token });
  if (!res) {
    throw new AppError("TRADE_UNREACHABLE");
  }
  if (!res.ok) {
    throw new AppError("TRADE_LISTING_FAILED", { tradeStatus: res.status });
  }
  const parsed = meSchema.safeParse(res.body);
  if (!parsed.success) {
    throw new AppError("TRADE_LISTING_FAILED");
  }
  return parsed.data;
}

async function readReferencePrice(
  token: string,
  brand: string,
  model: string,
  condition: string
) {
  const params = new URLSearchParams({
    condition,
    modelKey: normalizeModelKey(brand, model),
  });
  const res = await tradeFetch(`/prices/reference?${params.toString()}`, {
    token,
  });
  if (!res) {
    throw new AppError("TRADE_UNREACHABLE");
  }
  if (!res.ok) {
    throw new AppError("TRADE_LISTING_FAILED", { tradeStatus: res.status });
  }
  const parsed = referenceSchema.safeParse(res.body);
  return parsed.success ? parsed.data : null;
}

async function sourceDraft(
  prisma: DbClient,
  source: TradeListingSource,
  sourceId: string
) {
  if (source === "job") {
    const job = await loadJobSource(prisma, sourceId);
    const split = splitCapacity(job.device.model);
    return {
      brand: job.device.brand.name,
      capacity: split.capacity,
      color: job.color ?? undefined,
      condition: "B" as const,
      deviceType: mapDeviceType(job.device.category),
      model: split.model,
      photos: job.photos.map((photo) => ({
        id: photo.id,
        path: photo.path,
        stage: photo.stage,
      })),
    };
  }
  const tradeIn = await loadTradeInSource(prisma, sourceId);
  const split = splitCapacity(tradeIn.deviceModel);
  return {
    brand: tradeIn.deviceBrand,
    capacity: tradeIn.storage ?? split.capacity,
    color: tradeIn.color ?? undefined,
    condition: mapTradeInCondition(tradeIn.condition),
    deviceType: "PHONE" as const,
    model: split.model,
    photos: [],
  };
}

export async function getTradeListingPrefill(
  prisma: DbClient,
  source: TradeListingSource,
  sourceId: string,
  conditionOverride?: string
) {
  const { token } = await getTradeCredentials(prisma);
  const [account, draft, settings, link] = await Promise.all([
    readTradeMe(token),
    sourceDraft(prisma, source, sourceId),
    getOrCreateShopSettings(prisma),
    findLink(prisma, source, sourceId),
  ]);
  const reference = await readReferencePrice(
    token,
    draft.brand,
    draft.model,
    TRADE_CONDITIONS.includes(
      conditionOverride as (typeof TRADE_CONDITIONS)[number]
    )
      ? (conditionOverride as (typeof TRADE_CONDITIONS)[number])
      : draft.condition
  );
  return {
    account: {
      autoPublish: account.autoPublish === true,
      sellerId: account.id,
      sellerName: account.name ?? null,
    },
    draft: {
      brand: draft.brand,
      capacity: draft.capacity,
      color: draft.color,
      condition: draft.condition,
      model: draft.model,
      priceCents: null,
      region: account.city || settings.shopLocality || "",
    },
    link: link ? serializeLink(link) : null,
    photos: draft.photos,
    reference,
  };
}

function resolveUploadUrl(raw: string): string | null {
  try {
    // R2 devolve um URL absoluto; o storage local/dev do Trade devolve um
    // caminho `/api/v1/dev-upload/...`, resolvido contra a origem configurada.
    const url = new URL(raw, `${tradeOrigin()}/`);
    if (url.protocol === "https:") {
      return url.toString();
    }
    return url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

export async function renderJobPhotoForTrade(
  prisma: DbClient,
  jobId: string,
  photoId: string
): Promise<Buffer> {
  const photo = await prisma.jobPhoto.findFirst({
    select: { path: true },
    where: { id: photoId, jobId },
  });
  if (!photo) {
    throw new AppError("RESOURCE_NOT_FOUND");
  }
  const uploadBase = path.resolve(loadEnv().UPLOAD_DIR);
  const filePath = path.resolve(uploadBase, photo.path);
  if (!filePath.startsWith(uploadBase + path.sep)) {
    throw new AppError("TRADE_LISTING_FAILED");
  }
  const original = await fs.readFile(filePath).catch(() => null);
  const rendered = original ? await renderTradePhoto(original) : null;
  if (!rendered) {
    throw new AppError("TRADE_LISTING_FAILED");
  }
  return rendered;
}

async function uploadJobPhoto(
  token: string,
  listingId: string,
  operationKey: string,
  filePath: string
): Promise<void> {
  const original = await fs.readFile(filePath);
  const rendered = await renderTradePhoto(original);
  if (!rendered) {
    throw new AppError("TRADE_LISTING_FAILED");
  }
  const buffer = new Uint8Array(rendered);
  const contentType = "image/webp";
  const sign = await tradeFetch(`/listings/${listingId}/photos/sign`, {
    method: "POST",
    token,
    body: {
      contentLength: buffer.byteLength,
      contentType,
      uploadKey: operationKey,
    },
  });
  if (!sign) {
    throw new AppError("TRADE_UNREACHABLE");
  }
  if (!sign.ok) {
    throw new AppError("TRADE_LISTING_FAILED", { tradeStatus: sign.status });
  }
  const signed = z
    .object({
      headers: z.record(z.string(), z.string()).optional(),
      id: z.string().optional(),
      key: z.string().optional(),
      photoKey: z.string().optional(),
      uploadUrl: z.string().optional(),
    })
    .parse(sign.body);
  if (signed.id && signed.key) {
    return;
  }
  const uploadUrl = signed.uploadUrl
    ? resolveUploadUrl(signed.uploadUrl)
    : null;
  if (!(signed.photoKey && uploadUrl)) {
    throw new AppError("TRADE_LISTING_FAILED");
  }
  const put = await fetch(uploadUrl, {
    body: buffer,
    headers: signed.headers ?? { "content-type": contentType },
    method: "PUT",
  });
  if (!put.ok) {
    throw new AppError("TRADE_LISTING_FAILED", { tradeStatus: put.status });
  }
  const uploadKey = signed.photoKey.split("/").pop();
  if (!uploadKey) {
    throw new AppError("TRADE_LISTING_FAILED");
  }
  const complete = await tradeFetch(
    `/listings/${listingId}/photos/${encodeURIComponent(uploadKey)}/complete`,
    { body: {}, method: "POST", token }
  );
  if (!complete) {
    throw new AppError("TRADE_UNREACHABLE");
  }
  if (!complete.ok) {
    throw new AppError("TRADE_LISTING_FAILED", {
      tradeStatus: complete.status,
    });
  }
}

async function loadSelectedJobPhotos(
  prisma: DbClient,
  jobId: string,
  photoIds: string[]
): Promise<Array<{ id: string; path: string }>> {
  if (photoIds.length === 0) {
    return [];
  }
  const photos = await prisma.jobPhoto.findMany({
    select: { id: true, path: true },
    where: { id: { in: photoIds }, jobId },
  });
  if (photos.length !== new Set(photoIds).size) {
    throw new AppError("VALIDATION_ERROR");
  }
  return photos;
}

async function uploadSelectedJobPhotos(
  token: string,
  jobId: string,
  listingId: string,
  photos: Array<{ id: string; path: string }>
): Promise<number> {
  if (photos.length === 0) {
    return 0;
  }
  const uploadBase = path.resolve(loadEnv().UPLOAD_DIR);
  let failures = 0;
  for (const photo of photos) {
    const filePath = path.resolve(uploadBase, photo.path);
    if (!filePath.startsWith(uploadBase + path.sep)) {
      failures += 1;
      continue;
    }
    const operationKey = `job-${jobId}-photo-${photo.id}`
      .replace(/[^A-Za-z0-9_-]/g, "-")
      .slice(0, 80);
    try {
      await uploadJobPhoto(token, listingId, operationKey, filePath);
    } catch {
      failures += 1;
    }
  }
  return failures;
}

export async function createTradeListing(
  prisma: DbClient,
  source: TradeListingSource,
  sourceId: string,
  input: TradeListingWriteInput
) {
  const { token } = await getTradeCredentials(prisma);
  const [account, draft, selectedPhotos] = await Promise.all([
    readTradeMe(token),
    sourceDraft(prisma, source, sourceId),
    source === "job"
      ? loadSelectedJobPhotos(prisma, sourceId, input.photoIds)
      : Promise.resolve([]),
  ]);
  if (!account.id || account.id !== input.tradeSellerId) {
    throw new AppError("TRADE_ACCOUNT_CHANGED");
  }
  const ref = externalRef(source, sourceId);
  const payload = {
    brand: input.brand,
    capacity: input.capacity,
    color: input.color,
    condition: input.condition,
    deliveryOptions: "BOTH" as const,
    deviceType: draft.deviceType,
    externalRef: ref,
    kind: "DEVICE" as const,
    model: input.model,
    priceCents: input.priceCents,
    quantity: 1,
    region: input.region,
  };
  const res = await tradeFetch("/listings", {
    body: payload,
    method: "POST",
    token,
  });
  if (!res) {
    throw new AppError("TRADE_UNREACHABLE");
  }
  if (!res.ok) {
    throw new AppError("TRADE_LISTING_FAILED", {
      tradeStatus: res.status,
    });
  }
  const created = createListingSchema.safeParse(res.body);
  if (!created.success) {
    throw new AppError("TRADE_LISTING_FAILED");
  }

  const link = await prisma.tradeListingLink.upsert({
    where: { externalRef: ref },
    create: {
      externalRef: ref,
      listingId: created.data.id,
      sourceId,
      sourceType: source === "job" ? "JOB" : "TRADE_IN",
      status: created.data.status,
    },
    update: {
      listingId: created.data.id,
      status: created.data.status,
    },
  });

  let photoFailures = 0;
  if (source === "job") {
    photoFailures = await uploadSelectedJobPhotos(
      token,
      sourceId,
      created.data.id,
      selectedPhotos
    );
  }

  let status = created.data.status;
  let publishWarning = false;
  if (account.autoPublish === true) {
    const publish = await tradeFetch(`/listings/${created.data.id}/publish`, {
      method: "POST",
      token,
    });
    if (publish?.ok) {
      status = "ACTIVE";
    } else {
      publishWarning = true;
    }
  }
  if (status !== link.status) {
    await prisma.tradeListingLink.update({
      where: { id: link.id },
      data: { status },
    });
  }

  return {
    link: serializeLink({ ...link, status }),
    photoFailures,
    publishWarning,
    warnings: created.data.warnings ?? [],
  };
}

export async function getTradeListingState(
  prisma: DbClient,
  source: TradeListingSource,
  sourceId: string
) {
  const link = await findLink(prisma, source, sourceId);
  if (!link) {
    return { link: null, synced: false };
  }
  try {
    const { token } = await getTradeCredentials(prisma);
    const params = new URLSearchParams({
      externalRef: link.externalRef,
      limit: "1",
    });
    const res = await tradeFetch(`/me/listings?${params.toString()}`, {
      token,
    });
    if (!res?.ok) {
      return { link: serializeLink(link), synced: false };
    }
    const parsed = myListingsSchema.safeParse(res.body);
    const remote = parsed.success
      ? parsed.data.items.find((item) => item.id === link.listingId)
      : undefined;
    if (!remote) {
      return { link: serializeLink(link), synced: false };
    }
    const updated = await prisma.tradeListingLink.update({
      where: { id: link.id },
      data: { lastSyncedAt: new Date(), status: remote.status },
    });
    return { link: serializeLink(updated), synced: true };
  } catch {
    // Sem ligação atual ou com o Trade em baixo, a ficha continua a mostrar
    // o último estado conhecido — nunca esconde um anúncio já criado.
    return { link: serializeLink(link), synced: false };
  }
}
