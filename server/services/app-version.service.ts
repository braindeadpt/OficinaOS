import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import pkg from "../../package.json";
import { assertNotDemoMode, isDemoMode } from "../lib/demo.js";
import { logger } from "../utils/logger.js";
import { isNewerVersion } from "../utils/version.js";

// The app phones home to GitHub Releases at most once a day. A failed check
// (shop offline — internet is only needed for install/updates) retries later
// instead of pinning "unknown" for a whole day. The result is persisted so a
// restart does not consume the unauthenticated API quota again.
const RELEASES_API =
  "https://api.github.com/repos/braindeadpt/OficinaOS/releases/latest";
const OK_TTL_MS = 24 * 60 * 60 * 1000;
const ERR_TTL_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;

interface LatestCache {
  checkedAt: number | null;
  etag: string | null;
  latest: string | null;
  nextFetchAt: number;
  releaseUrl: string | null;
}

const V_PREFIX_RE = /^v/i;

let cache: LatestCache | null = null;
let inflightCacheLoad: Promise<LatestCache> | null = null;
let inflightRefresh: Promise<LatestCache> | null = null;

export interface AppVersionInfo {
  checkedAt: string | null;
  current: string;
  latest: string | null;
  releaseUrl: string | null;
  updateAvailable: boolean;
}

export async function getAppVersionInfo(
  fetchImpl: typeof fetch = fetch
): Promise<AppVersionInfo> {
  // The demo's update banner polls this route — answer locally instead of
  // phoning GitHub (fetchLatestRelease would refuse anyway).
  if (isDemoMode()) {
    return {
      current: pkg.version,
      latest: null,
      updateAvailable: false,
      releaseUrl: null,
      checkedAt: null,
    };
  }

  let current = await loadCache();
  if (current.nextFetchAt <= Date.now()) {
    if (!inflightRefresh) {
      inflightRefresh = fetchLatestRelease(fetchImpl, current).finally(() => {
        inflightRefresh = null;
      });
    }
    current = await inflightRefresh;
  }

  const { latest } = current;
  return {
    current: pkg.version,
    latest,
    updateAvailable: latest !== null && isNewerVersion(latest, pkg.version),
    releaseUrl: current.releaseUrl,
    checkedAt:
      latest === null || current.checkedAt === null
        ? null
        : new Date(current.checkedAt).toISOString(),
  };
}

// Tests stub the cache through this instead of waiting on TTLs.
export function resetAppVersionCache(): void {
  cache = null;
  inflightCacheLoad = null;
  inflightRefresh = null;
}

function emptyCache(): LatestCache {
  return {
    checkedAt: null,
    etag: null,
    latest: null,
    nextFetchAt: 0,
    releaseUrl: null,
  };
}

function cacheFilePath(): string {
  return path.resolve(
    process.env.UPLOAD_DIR ?? "./uploads",
    ".system",
    "update-check.json"
  );
}

function normalizeCache(value: unknown): LatestCache | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.nextFetchAt !== "number") {
    return null;
  }
  return {
    checkedAt: typeof raw.checkedAt === "number" ? raw.checkedAt : null,
    etag: typeof raw.etag === "string" ? raw.etag : null,
    latest: typeof raw.latest === "string" ? raw.latest : null,
    nextFetchAt: raw.nextFetchAt,
    releaseUrl: typeof raw.releaseUrl === "string" ? raw.releaseUrl : null,
  };
}

function loadCache(): Promise<LatestCache> {
  if (cache) {
    return Promise.resolve(cache);
  }
  inflightCacheLoad ??= readCacheFromDisk().finally(() => {
    inflightCacheLoad = null;
  });
  return inflightCacheLoad;
}

async function readCacheFromDisk(): Promise<LatestCache> {
  try {
    const raw = await readFile(cacheFilePath(), "utf8");
    cache = normalizeCache(JSON.parse(raw)) ?? emptyCache();
  } catch (err) {
    cache = emptyCache();
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      logger.warn({ err }, "update check: cache read failed");
    }
  }
  return cache;
}

async function persistCache(next: LatestCache): Promise<LatestCache> {
  cache = next;
  try {
    const file = cacheFilePath();
    const tmp = `${file}.${process.pid}.tmp`;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(tmp, JSON.stringify(next), "utf8");
    await rename(tmp, file);
  } catch (err) {
    logger.warn({ err }, "update check: cache write failed");
  }
  return next;
}

function responseHeader(res: Response, name: string): string | null {
  try {
    return res.headers?.get(name) ?? null;
  } catch {
    return null;
  }
}

function parseRetryAfter(value: string | null, now: number): number | null {
  if (!value) {
    return null;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return now + seconds * 1000;
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : date;
}

function parseRateLimitReset(value: string | null): number | null {
  if (!value) {
    return null;
  }
  const epochSeconds = Number(value);
  return Number.isFinite(epochSeconds) ? epochSeconds * 1000 : null;
}

function rateLimitNextFetch(res: Response, now: number): number {
  const retryAfter = parseRetryAfter(responseHeader(res, "retry-after"), now);
  const resetAt = parseRateLimitReset(responseHeader(res, "x-ratelimit-reset"));
  return Math.max(now + ERR_TTL_MS, retryAfter ?? 0, resetAt ?? 0);
}

async function fetchLatestRelease(
  fetchImpl: typeof fetch,
  previous: LatestCache
): Promise<LatestCache> {
  // Version check phones GitHub — off in demo.
  assertNotDemoMode();
  const now = Date.now();
  try {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "oficinaos-update-check",
    };
    if (previous.etag) {
      headers["If-None-Match"] = previous.etag;
    }
    const res = await fetchImpl(RELEASES_API, {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (res.status === 304 && previous.etag) {
      return await persistCache({
        ...previous,
        checkedAt: now,
        nextFetchAt: now + OK_TTL_MS,
      });
    }

    if (res.ok) {
      const data = (await res.json()) as {
        html_url?: string;
        tag_name?: string;
      };
      if (typeof data.tag_name !== "string") {
        throw new Error("GitHub releases response without tag_name");
      }
      return await persistCache({
        latest: data.tag_name.replace(V_PREFIX_RE, ""),
        releaseUrl: typeof data.html_url === "string" ? data.html_url : null,
        checkedAt: now,
        etag: responseHeader(res, "etag"),
        nextFetchAt: now + OK_TTL_MS,
      });
    }

    const rateLimited = res.status === 403 || res.status === 429;
    logger.warn(
      { status: res.status },
      "update check: GitHub releases lookup failed"
    );
    return await persistCache({
      ...previous,
      nextFetchAt: rateLimited
        ? rateLimitNextFetch(res, now)
        : now + ERR_TTL_MS,
    });
  } catch (err) {
    logger.warn({ err }, "update check: GitHub releases lookup failed");
    return await persistCache({
      ...previous,
      nextFetchAt: now + ERR_TTL_MS,
    });
  }
}
