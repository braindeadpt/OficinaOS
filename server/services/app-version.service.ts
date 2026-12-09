import pkg from "../../package.json";
import { assertNotDemoMode, isDemoMode } from "../lib/demo.js";
import type { DbClient } from "../repositories/types.js";
import { logger } from "../utils/logger.js";
import { isNewerVersion } from "../utils/version.js";

// The app phones home to GitHub Releases at most once a day after success
// and every few hours after failure. The result is persisted in the shop
// database so restarts do not multiply external calls; conditional ETag
// requests revalidate stale entries without downloading the release payload
// again.
const RELEASES_API =
  "https://api.github.com/repos/braindeadpt/OficinaOS/releases/latest";
const OK_TTL_MS = 24 * 60 * 60 * 1000;
const ERR_TTL_MS = 3 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const FRESH_CONFIRMATION_CACHE_WAIT_MS = 500;
const CACHE_ID = "github-latest";
const V_PREFIX_RE = /^v/i;
const RETRY_AFTER_SECONDS_RE = /^\d+$/;

interface LatestCache {
  checkedAt: Date | null;
  etag: string | null;
  latest: string | null;
  nextCheckAt: Date;
  releaseUrl: string | null;
}

export interface AppVersionInfo {
  checkedAt: string | null;
  current: string;
  latest: string | null;
  releaseUrl: string | null;
  updateAvailable: boolean;
}

let memoryCache: LatestCache | null = null;
let loadAndRefreshInFlight: Promise<LatestCache> | null = null;
let cacheOperationQueue: Promise<void> = Promise.resolve();

// Keep cache reads/writes ordered inside this process. In particular, a slow
// failed refresh must not finish after a fresh install confirmation and put
// the older outcome back into memory or the database.
function enqueueCacheOperation<T>(operation: () => Promise<T>): Promise<T> {
  const run = cacheOperationQueue.then(operation, operation);
  cacheOperationQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function cacheFresh(cache: LatestCache, now: number): boolean {
  return cache.nextCheckAt.getTime() > now;
}

function asVersionInfo(cache: LatestCache | null): AppVersionInfo {
  const latest = cache?.latest ?? null;
  return {
    current: pkg.version,
    latest,
    updateAvailable: latest !== null && isNewerVersion(latest, pkg.version),
    releaseUrl: cache?.releaseUrl ?? null,
    checkedAt:
      latest === null || cache?.checkedAt == null
        ? null
        : cache.checkedAt.toISOString(),
  };
}

function responseHeader(res: Response, name: string): string | null {
  return (res.headers as Headers | undefined)?.get(name) ?? null;
}

function parseRetryAfter(
  value: string | null,
  responseAt: number
): number | null {
  if (!value) {
    return null;
  }
  if (RETRY_AFTER_SECONDS_RE.test(value)) {
    return responseAt + Number(value) * 1000;
  }
  const retryAt = Date.parse(value);
  return Number.isNaN(retryAt) ? null : retryAt;
}

function parseRateLimitReset(value: string | null): number | null {
  if (!value) {
    return null;
  }
  const epochSeconds = Number(value);
  return Number.isFinite(epochSeconds) ? epochSeconds * 1000 : null;
}

function rateLimitNextCheck(res: Response, responseAt: number): Date {
  const retryAfter = parseRetryAfter(
    responseHeader(res, "retry-after"),
    responseAt
  );
  const resetAt = parseRateLimitReset(responseHeader(res, "x-ratelimit-reset"));
  return new Date(
    Math.max(responseAt + ERR_TTL_MS, retryAfter ?? 0, resetAt ?? 0)
  );
}

function preservedCache(
  previous: LatestCache | null,
  nextCheckAt: Date
): LatestCache {
  return {
    checkedAt: previous?.checkedAt ?? null,
    etag: previous?.etag ?? null,
    latest: previous?.latest ?? null,
    nextCheckAt,
    releaseUrl: previous?.releaseUrl ?? null,
  };
}

export interface FreshLatestRelease {
  etag: string | null;
  latest: string;
  releaseUrl: string | null;
}

// Installing an update must not trust the cache: ask GitHub for the current
// latest release payload and let the caller refuse the install unless this
// fresh confirmation succeeds.
export async function fetchFreshLatestRelease(
  fetchImpl: typeof fetch = fetch
): Promise<FreshLatestRelease | null> {
  assertNotDemoMode();
  try {
    const res = await fetchImpl(RELEASES_API, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "oficinaos-update-check",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      return null;
    }
    const data = (await res.json()) as {
      html_url?: string;
      tag_name?: string;
    };
    if (typeof data.tag_name !== "string") {
      return null;
    }
    const latest = data.tag_name.replace(V_PREFIX_RE, "");
    if (!latest) {
      return null;
    }
    return {
      etag: responseHeader(res, "etag"),
      latest,
      releaseUrl: typeof data.html_url === "string" ? data.html_url : null,
    };
  } catch {
    return null;
  }
}

// A successful install confirmation is also fresh release knowledge: keep it
// for display/rate-limit purposes even when it contradicts the older cache.
export async function storeFreshLatestRelease(
  prisma: DbClient,
  release: FreshLatestRelease
): Promise<void> {
  const checkedAt = new Date();
  const write = enqueueCacheOperation(() =>
    storeCache(prisma, {
      checkedAt,
      etag: release.etag,
      latest: release.latest,
      nextCheckAt: new Date(checkedAt.getTime() + OK_TTL_MS),
      releaseUrl: release.releaseUrl,
    })
  ).catch((err) => {
    logger.warn({ err }, "update check: fresh release cache write failed");
  });

  // Cache persistence is useful, but the installer has already confirmed the
  // release with GitHub. Never hold the exclusive update admission behind an
  // older refresh or a database write that does not settle. The queued write
  // still finishes in the background and keeps writes ordered.
  let timeout: NodeJS.Timeout | undefined;
  const completed = await Promise.race([
    write.then(() => true),
    new Promise<false>((resolve) => {
      timeout = setTimeout(
        () => resolve(false),
        FRESH_CONFIRMATION_CACHE_WAIT_MS
      );
    }),
  ]);
  if (timeout) {
    clearTimeout(timeout);
  }
  if (!completed) {
    logger.warn("update check: fresh release cache write still pending");
  }
}

function validDate(value: Date | null): Date | null {
  return value && Number.isFinite(value.getTime()) ? value : null;
}

async function loadCache(prisma: DbClient): Promise<LatestCache | null> {
  try {
    const row = await prisma.appUpdateCache.findUnique({
      where: { id: CACHE_ID },
    });
    const nextCheckAt = row ? validDate(row.nextCheckAt) : null;
    if (!(row && nextCheckAt)) {
      return null;
    }
    return {
      checkedAt: validDate(row.checkedAt),
      etag: row.etag,
      latest: row.latest,
      nextCheckAt,
      releaseUrl: row.releaseUrl,
    };
  } catch (err) {
    logger.warn({ err }, "update check: cache read failed");
    return null;
  }
}

async function storeCache(
  prisma: DbClient,
  cache: LatestCache
): Promise<LatestCache> {
  memoryCache = cache;
  try {
    await prisma.appUpdateCache.upsert({
      where: { id: CACHE_ID },
      create: { id: CACHE_ID, ...cache },
      update: cache,
    });
  } catch (err) {
    logger.warn({ err }, "update check: cache write failed");
  }
  return cache;
}

function selectPreviousCache(stored: LatestCache | null): LatestCache | null {
  if (!memoryCache) {
    return stored;
  }
  if (!stored) {
    return memoryCache;
  }
  // Memory is written before the database on every refresh in this process.
  // Prefer it even if the persistence write failed; only fall back to stored
  // release data when memory never learned a release.
  if (memoryCache.latest === null && stored.latest !== null) {
    return stored;
  }
  return memoryCache;
}

async function fetchAndStore(
  prisma: DbClient,
  fetchImpl: typeof fetch,
  previous: LatestCache | null
): Promise<LatestCache> {
  // Version check phones GitHub — off in demo.
  assertNotDemoMode();
  try {
    const res = await fetchImpl(RELEASES_API, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "oficinaos-update-check",
        ...(previous?.etag ? { "If-None-Match": previous.etag } : {}),
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const responseAt = Date.now();

    if (res.status === 304 && previous?.etag) {
      return await storeCache(prisma, {
        ...previous,
        checkedAt: new Date(responseAt),
        nextCheckAt: new Date(responseAt + OK_TTL_MS),
      });
    }

    if (!res.ok) {
      const nextCheckAt =
        res.status === 403 || res.status === 429
          ? rateLimitNextCheck(res, responseAt)
          : new Date(responseAt + ERR_TTL_MS);
      logger.warn(
        { status: res.status },
        "update check: GitHub releases lookup failed"
      );
      return await storeCache(prisma, preservedCache(previous, nextCheckAt));
    }

    const data = (await res.json()) as {
      html_url?: string;
      tag_name?: string;
    };
    if (typeof data.tag_name !== "string" || data.tag_name.length === 0) {
      logger.warn("update check: GitHub releases response without tag_name");
      return await storeCache(
        prisma,
        preservedCache(previous, new Date(responseAt + ERR_TTL_MS))
      );
    }

    return await storeCache(prisma, {
      checkedAt: new Date(responseAt),
      etag: responseHeader(res, "etag"),
      latest: data.tag_name.replace(V_PREFIX_RE, ""),
      nextCheckAt: new Date(responseAt + OK_TTL_MS),
      releaseUrl: typeof data.html_url === "string" ? data.html_url : null,
    });
  } catch (err) {
    logger.warn({ err }, "update check: GitHub releases lookup failed");
    return await storeCache(
      prisma,
      preservedCache(previous, new Date(Date.now() + ERR_TTL_MS))
    );
  }
}

async function loadAndRefresh(
  prisma: DbClient,
  fetchImpl: typeof fetch
): Promise<LatestCache> {
  const stored = await loadCache(prisma);
  const previous = selectPreviousCache(stored);
  if (previous) {
    memoryCache = previous;
    if (cacheFresh(previous, Date.now())) {
      return previous;
    }
  }
  return await fetchAndStore(prisma, fetchImpl, previous);
}

export async function getAppVersionInfo(
  prisma: DbClient,
  fetchImpl: typeof fetch = fetch
): Promise<AppVersionInfo> {
  // The demo's update banner polls this route — answer locally instead of
  // phoning GitHub (the remote refresh would refuse anyway).
  if (isDemoMode()) {
    return {
      current: pkg.version,
      latest: null,
      updateAvailable: false,
      releaseUrl: null,
      checkedAt: null,
    };
  }

  if (memoryCache && cacheFresh(memoryCache, Date.now())) {
    return asVersionInfo(memoryCache);
  }

  loadAndRefreshInFlight ??= enqueueCacheOperation(() =>
    loadAndRefresh(prisma, fetchImpl)
  ).finally(() => {
    loadAndRefreshInFlight = null;
  });
  return asVersionInfo(await loadAndRefreshInFlight);
}

// Tests stub the cache through this instead of waiting on TTLs.
export function resetAppVersionCache(): void {
  memoryCache = null;
  loadAndRefreshInFlight = null;
  cacheOperationQueue = Promise.resolve();
}
