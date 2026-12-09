import pkg from "../../package.json";
import { assertNotDemoMode, isDemoMode } from "../lib/demo.js";
import type { DbClient } from "../repositories/types.js";
import { logger } from "../utils/logger.js";
import { isNewerVersion } from "../utils/version.js";

// The app phones home to GitHub Releases at most once a day. The result is
// persisted in the shop database so restarts do not multiply external calls;
// conditional ETag requests revalidate stale entries without downloading the
// release payload again.
const RELEASES_API =
  "https://api.github.com/repos/braindeadpt/OficinaOS/releases/latest";
const OK_TTL_MS = 24 * 60 * 60 * 1000;
const ERR_TTL_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const CACHE_ID = "github-latest";
const V_PREFIX_RE = /^v/i;
const RETRY_AFTER_SECONDS_RE = /^\d+$/;

interface LatestCache {
  checkedAt: Date | null;
  etag: string | null;
  latest: string | null;
  nextCheckAt: Date | null;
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
let refreshInFlight: Promise<LatestCache> | null = null;

function cacheFresh(cache: LatestCache, now: number): boolean {
  return cache.nextCheckAt !== null && cache.nextCheckAt.getTime() > now;
}

function responseHeader(res: Response, name: string): string | null {
  return (res.headers as Headers | undefined)?.get(name) ?? null;
}

function retryDeadline(res: Response, now: number): number {
  const retryAfter = responseHeader(res, "retry-after");
  if (retryAfter) {
    if (RETRY_AFTER_SECONDS_RE.test(retryAfter)) {
      return Date.now() + Number(retryAfter) * 1000;
    }
    const retryAt = Date.parse(retryAfter);
    if (!Number.isNaN(retryAt)) {
      return Math.max(now, retryAt);
    }
  }
  const reset = Number(responseHeader(res, "x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) {
    return Math.max(now, reset * 1000);
  }
  return now + ERR_TTL_MS;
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

async function loadCache(prisma: DbClient): Promise<LatestCache | null> {
  try {
    const row = await prisma.appUpdateCache.findUnique({
      where: { id: CACHE_ID },
    });
    if (!row) {
      return null;
    }
    return {
      checkedAt: row.checkedAt,
      etag: row.etag,
      latest: row.latest,
      nextCheckAt: row.nextCheckAt,
      releaseUrl: row.releaseUrl,
    };
  } catch (err) {
    logger.warn({ err }, "update check: cache read failed");
    return memoryCache;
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
      latest,
      releaseUrl: typeof data.html_url === "string" ? data.html_url : null,
    };
  } catch {
    return null;
  }
}

async function fetchAndStore(
  prisma: DbClient,
  fetchImpl: typeof fetch,
  previous: LatestCache | null
): Promise<LatestCache> {
  assertNotDemoMode();
  const now = Date.now();
  try {
    const res = await fetchImpl(RELEASES_API, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "oficinaos-update-check",
        ...(previous?.etag ? { "If-None-Match": previous.etag } : {}),
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (res.status === 304 && previous?.etag) {
      return await storeCache(prisma, {
        ...previous,
        checkedAt: new Date(now),
        nextCheckAt: new Date(now + OK_TTL_MS),
      });
    }

    if (!res.ok) {
      const deadline =
        res.status === 403 || res.status === 429
          ? retryDeadline(res, now)
          : now + ERR_TTL_MS;
      logger.warn(
        { status: res.status },
        "update check: GitHub releases lookup failed"
      );
      return await storeCache(
        prisma,
        preservedCache(previous, new Date(deadline))
      );
    }

    const data = (await res.json()) as {
      html_url?: string;
      tag_name?: string;
    };
    return await storeCache(prisma, {
      checkedAt: new Date(now),
      etag: responseHeader(res, "etag"),
      latest:
        typeof data.tag_name === "string"
          ? data.tag_name.replace(V_PREFIX_RE, "")
          : null,
      nextCheckAt: new Date(now + OK_TTL_MS),
      releaseUrl: typeof data.html_url === "string" ? data.html_url : null,
    });
  } catch (err) {
    logger.warn({ err }, "update check: GitHub releases lookup failed");
    return await storeCache(
      prisma,
      preservedCache(previous, new Date(now + ERR_TTL_MS))
    );
  }
}

async function loadAndRefreshCache(
  prisma: DbClient,
  fetchImpl: typeof fetch
): Promise<LatestCache> {
  const stored = await loadCache(prisma);
  if (
    stored &&
    (!memoryCache ||
      (stored.checkedAt?.getTime() ?? Number.NEGATIVE_INFINITY) >=
        (memoryCache.checkedAt?.getTime() ?? Number.NEGATIVE_INFINITY))
  ) {
    memoryCache = stored;
  }
  if (memoryCache && cacheFresh(memoryCache, Date.now())) {
    return memoryCache;
  }
  return fetchAndStore(prisma, fetchImpl, memoryCache);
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

  const now = Date.now();
  if (memoryCache && cacheFresh(memoryCache, now)) {
    return asVersionInfo(memoryCache);
  }
  refreshInFlight ??= loadAndRefreshCache(prisma, fetchImpl).finally(() => {
    refreshInFlight = null;
  });
  return asVersionInfo(await refreshInFlight);
}

// Tests stub the cache through this instead of waiting on TTLs.
export function resetAppVersionCache(): void {
  memoryCache = null;
  refreshInFlight = null;
}
