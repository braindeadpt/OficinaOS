import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DbClient } from "../repositories/types.js";
import {
  getAppVersionInfo,
  resetAppVersionCache,
  storeFreshLatestRelease,
} from "../services/app-version.service.js";
import { isNewerVersion, parseVersion } from "../utils/version.js";

const T0 = new Date("2026-01-01T00:00:00Z").getTime();
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

interface CacheData {
  checkedAt: Date | null;
  etag: string | null;
  latest: string | null;
  nextCheckAt: Date;
  releaseUrl: string | null;
}

type CacheRow = CacheData & { id: string };

function fakeCachePrisma(initialRow?: CacheData) {
  let row: CacheRow | null = initialRow
    ? { id: "github-latest", ...initialRow }
    : null;
  const appUpdateCache = {
    findUnique: vi.fn(async () => row),
    upsert: vi.fn(
      ({ create, update }: { create: CacheRow; update: CacheData }) => {
        row = { ...(row ?? create), ...update };
        return Promise.resolve(row);
      }
    ),
  };
  return {
    appUpdateCache,
    prisma: { appUpdateCache } as unknown as DbClient,
    row: () => row,
  };
}

function expiredSuccessfulRow(latest = "99.0.0"): CacheData {
  return {
    checkedAt: new Date(T0 - DAY_MS),
    etag: '"release-etag"',
    latest,
    nextCheckAt: new Date(T0 - 1),
    releaseUrl: "https://example.com/r",
  };
}

function releaseResponse(
  tag: string | null,
  url = "https://example.com/r",
  etag?: string
) {
  return {
    ok: true,
    status: 200,
    headers: new Headers(etag ? { etag } : {}),
    json: () =>
      Promise.resolve(
        tag === null ? { html_url: url } : { tag_name: tag, html_url: url }
      ),
  } as unknown as Response;
}

function errorResponse(status: number, headers: Record<string, string> = {}) {
  return {
    ok: false,
    status,
    headers: new Headers(headers),
  } as unknown as Response;
}

function fetchReturning(response: Response) {
  return (() => Promise.resolve(response)) as unknown as typeof fetch;
}

function fakeReleaseFetch(tag: string, url = "https://example.com/r") {
  return fetchReturning(releaseResponse(tag, url));
}

describe("isNewerVersion", () => {
  it("detects a newer release tag", () => {
    expect(isNewerVersion("v1.3.0", "1.0.2")).toBe(true);
    expect(isNewerVersion("1.0.3", "1.0.2")).toBe(true);
  });

  it("is false for same or older versions", () => {
    expect(isNewerVersion("v1.0.2", "1.0.2")).toBe(false);
    expect(isNewerVersion("1.0.1", "1.0.2")).toBe(false);
    expect(isNewerVersion("0.9.9", "1.0.2")).toBe(false);
  });

  it("ignores pre-release suffixes and rejects garbage", () => {
    expect(isNewerVersion("v1.1.0-beta.1", "1.0.2")).toBe(true);
    expect(isNewerVersion("not-a-version", "1.0.2")).toBe(false);
    expect(parseVersion("")).toBeNull();
  });
});

describe("getAppVersionInfo", () => {
  beforeEach(() => {
    resetAppVersionCache();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });

  afterEach(() => {
    resetAppVersionCache();
    vi.useRealTimers();
  });

  it("reports an update when GitHub has a newer tag", async () => {
    const { prisma } = fakeCachePrisma();
    const info = await getAppVersionInfo(prisma, fakeReleaseFetch("v99.0.0"));
    expect(info.updateAvailable).toBe(true);
    expect(info.latest).toBe("99.0.0");
    expect(info.releaseUrl).toBe("https://example.com/r");
    expect(info.checkedAt).not.toBeNull();
  });

  it("reports no update when the release is older or equal", async () => {
    const { prisma } = fakeCachePrisma();
    const info = await getAppVersionInfo(prisma, fakeReleaseFetch("v0.0.1"));
    expect(info.updateAvailable).toBe(false);
    expect(info.latest).toBe("0.0.1");
  });

  it("stays silent when GitHub is unreachable (offline shop)", async () => {
    const { prisma } = fakeCachePrisma();
    const offline = (() =>
      Promise.reject(new Error("network down"))) as unknown as typeof fetch;
    const info = await getAppVersionInfo(prisma, offline);
    expect(info.updateAvailable).toBe(false);
    expect(info.latest).toBeNull();
    expect(info.checkedAt).toBeNull();
  });

  it("stays silent on non-200 responses without a previous result", async () => {
    const { prisma } = fakeCachePrisma();
    const info = await getAppVersionInfo(
      prisma,
      fetchReturning(errorResponse(403))
    );
    expect(info.updateAvailable).toBe(false);
    expect(info.latest).toBeNull();
  });

  it("caches the result instead of refetching", async () => {
    const { prisma } = fakeCachePrisma();
    const counting = vi.fn(
      fakeReleaseFetch("v9.9.9", "https://x")
    ) as unknown as typeof fetch;

    await getAppVersionInfo(prisma, counting);
    await getAppVersionInfo(prisma, counting);
    expect(counting).toHaveBeenCalledTimes(1);
  });

  it("shares one cold-start load and refresh between concurrent browsers", async () => {
    const { prisma, appUpdateCache } = fakeCachePrisma();
    const release = vi.fn(
      fakeReleaseFetch("v9.9.9", "https://x")
    ) as unknown as typeof fetch;

    await Promise.all(
      Array.from({ length: 5 }, () => getAppVersionInfo(prisma, release))
    );

    expect(release).toHaveBeenCalledTimes(1);
    expect(appUpdateCache.findUnique).toHaveBeenCalledTimes(1);
  });

  it("keeps the persisted result across a restart before the TTL", async () => {
    const store = fakeCachePrisma();
    await getAppVersionInfo(store.prisma, fakeReleaseFetch("v99.0.0"));
    resetAppVersionCache();

    const forbidden = vi.fn(() => {
      throw new Error("must not fetch");
    }) as unknown as typeof fetch;
    const info = await getAppVersionInfo(store.prisma, forbidden);

    expect(forbidden).not.toHaveBeenCalled();
    expect(info.latest).toBe("99.0.0");
    expect(info.updateAvailable).toBe(true);
  });

  it("sends the persisted ETag and accepts a 304", async () => {
    const store = fakeCachePrisma(expiredSuccessfulRow());
    let sentHeaders: Record<string, string> | undefined;
    const conditional = ((_url: string, init?: RequestInit) => {
      sentHeaders = init?.headers as Record<string, string>;
      return Promise.resolve(errorResponse(304));
    }) as unknown as typeof fetch;

    const info = await getAppVersionInfo(store.prisma, conditional);

    expect(sentHeaders?.["If-None-Match"]).toBe('"release-etag"');
    expect(info.latest).toBe("99.0.0");
    expect(info.updateAvailable).toBe(true);
    expect(store.row()?.nextCheckAt.getTime()).toBe(T0 + DAY_MS);
  });

  it("keeps the last release on 403 and waits for Retry-After", async () => {
    const store = fakeCachePrisma(expiredSuccessfulRow());
    const limited = fetchReturning(
      errorResponse(403, { "retry-after": String(4 * 60 * 60) })
    );
    const info = await getAppVersionInfo(store.prisma, limited);

    expect(info.latest).toBe("99.0.0");
    expect(info.updateAvailable).toBe(true);
    expect(info.checkedAt).toBe(new Date(T0 - DAY_MS).toISOString());
    expect(store.row()?.nextCheckAt.getTime()).toBe(T0 + 4 * HOUR_MS);

    resetAppVersionCache();
    vi.setSystemTime(T0 + 3 * HOUR_MS + 1);
    const counting = vi.fn(
      fakeReleaseFetch("v99.0.1")
    ) as unknown as typeof fetch;
    await getAppVersionInfo(store.prisma, counting);
    expect(counting).not.toHaveBeenCalled();

    vi.setSystemTime(T0 + 4 * HOUR_MS + 1);
    await getAppVersionInfo(store.prisma, counting);
    expect(counting).toHaveBeenCalledTimes(1);
  });

  it("waits for X-RateLimit-Reset when it is later than the fallback", async () => {
    const store = fakeCachePrisma(expiredSuccessfulRow());
    const resetAt = Math.floor((T0 + 5 * HOUR_MS) / 1000);
    const limited = fetchReturning(
      errorResponse(429, { "x-ratelimit-reset": String(resetAt) })
    );
    await getAppVersionInfo(store.prisma, limited);

    expect(store.row()?.nextCheckAt.getTime()).toBe(resetAt * 1000);

    resetAppVersionCache();
    vi.setSystemTime(T0 + 2 * HOUR_MS);
    const counting = vi.fn(
      fakeReleaseFetch("v99.0.1")
    ) as unknown as typeof fetch;
    await getAppVersionInfo(store.prisma, counting);
    expect(counting).not.toHaveBeenCalled();

    vi.setSystemTime(T0 + 5 * HOUR_MS + 1);
    await getAppVersionInfo(store.prisma, counting);
    expect(counting).toHaveBeenCalledTimes(1);
  });

  it("starts numeric Retry-After when the response arrives", async () => {
    const store = fakeCachePrisma(expiredSuccessfulRow());
    const retryAfterSeconds = 4 * 60 * 60 + 100;
    const slowLimited = vi.fn(
      () =>
        new Promise((resolve) => {
          setTimeout(
            () =>
              resolve(
                errorResponse(429, {
                  "retry-after": String(retryAfterSeconds),
                })
              ),
            4000
          );
        })
    ) as unknown as typeof fetch;

    const pending = getAppVersionInfo(store.prisma, slowLimited);
    await vi.advanceTimersByTimeAsync(4000);
    await pending;

    expect(store.row()?.nextCheckAt.getTime()).toBe(
      T0 + 4000 + retryAfterSeconds * 1000
    );
  });

  it("ignores a persisted row with an invalid timestamp", async () => {
    const invalid = expiredSuccessfulRow();
    invalid.nextCheckAt = new Date(Number.NaN);
    const store = fakeCachePrisma(invalid);

    const info = await getAppVersionInfo(
      store.prisma,
      fakeReleaseFetch("v99.0.1")
    );

    expect(info.latest).toBe("99.0.1");
    expect(info.updateAvailable).toBe(true);
  });

  it("keeps the last release when a 200 response is malformed", async () => {
    const store = fakeCachePrisma(expiredSuccessfulRow());
    const malformed = fetchReturning(releaseResponse(null));

    const info = await getAppVersionInfo(store.prisma, malformed);

    expect(info.latest).toBe("99.0.0");
    expect(info.updateAvailable).toBe(true);
    expect(store.row()?.latest).toBe("99.0.0");
    expect(store.row()?.nextCheckAt.getTime()).toBe(T0 + 3 * HOUR_MS);
  });

  it("does not replace newer memory with older persisted data", async () => {
    const store = fakeCachePrisma(expiredSuccessfulRow("1.0.1"));
    store.appUpdateCache.upsert.mockRejectedValueOnce(
      new Error("write failed")
    );

    const fetched = await getAppVersionInfo(
      store.prisma,
      fakeReleaseFetch("v99.0.0")
    );
    expect(fetched.latest).toBe("99.0.0");
    expect(store.row()?.latest).toBe("1.0.1");

    vi.setSystemTime(T0 + DAY_MS + 1);
    const offline = (() =>
      Promise.reject(new Error("network down"))) as unknown as typeof fetch;
    const info = await getAppVersionInfo(store.prisma, offline);

    expect(info.latest).toBe("99.0.0");
    expect(info.updateAvailable).toBe(true);
  });

  it("does not let a slower failed refresh overwrite a fresh install confirmation", async () => {
    const store = fakeCachePrisma(expiredSuccessfulRow("1.0.1"));
    let resolveRefresh!: (response: Response) => void;
    const refreshGate = new Promise<Response>((resolve) => {
      resolveRefresh = resolve;
    });
    let refreshStarted!: () => void;
    const refreshStartedPromise = new Promise<void>((resolve) => {
      refreshStarted = resolve;
    });
    const refreshFetch = vi.fn(() => {
      refreshStarted();
      return refreshGate;
    }) as unknown as typeof fetch;

    const refreshPromise = getAppVersionInfo(store.prisma, refreshFetch);
    await refreshStartedPromise;
    const confirmation = storeFreshLatestRelease(store.prisma, {
      etag: '"confirmed-etag"',
      latest: "100.0.0",
      releaseUrl: "https://example.com/release/v100.0.0",
    });
    resolveRefresh(errorResponse(500));
    await Promise.all([refreshPromise, confirmation]);

    expect(store.row()?.latest).toBe("100.0.0");
    expect(store.row()?.etag).toBe('"confirmed-etag"');

    resetAppVersionCache();
    const forbidden = vi.fn(() => {
      throw new Error("must not fetch");
    }) as unknown as typeof fetch;
    const info = await getAppVersionInfo(store.prisma, forbidden);
    expect(forbidden).not.toHaveBeenCalled();
    expect(info.latest).toBe("100.0.0");
  });

  it("bounds the install confirmation cache write behind a stalled refresh", async () => {
    const store = fakeCachePrisma(expiredSuccessfulRow("1.0.1"));
    let resolveRefresh!: (response: Response) => void;
    const refreshGate = new Promise<Response>((resolve) => {
      resolveRefresh = resolve;
    });
    let refreshStarted!: () => void;
    const refreshStartedPromise = new Promise<void>((resolve) => {
      refreshStarted = resolve;
    });
    const refreshFetch = vi.fn(() => {
      refreshStarted();
      return refreshGate;
    }) as unknown as typeof fetch;

    const refreshPromise = getAppVersionInfo(store.prisma, refreshFetch);
    await refreshStartedPromise;
    const confirmation = storeFreshLatestRelease(store.prisma, {
      etag: '"confirmed-etag"',
      latest: "100.0.0",
      releaseUrl: "https://example.com/release/v100.0.0",
    });

    const completedWithinDeadline = await Promise.race([
      confirmation.then(() => true),
      vi.advanceTimersByTimeAsync(600).then(() => false),
    ]);
    expect(completedWithinDeadline).toBe(true);

    resolveRefresh(errorResponse(500));
    await refreshPromise;
  });
});
