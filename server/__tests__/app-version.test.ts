import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAppVersionInfo,
  resetAppVersionCache,
} from "../services/app-version.service.js";
import { isNewerVersion, parseVersion } from "../utils/version.js";

vi.mock("node:fs/promises", { spy: true });

const T0 = new Date("2026-01-01T00:00:00Z").getTime();
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

let uploadDirs: string[] = [];

function useUploadDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "oficinaos-version-test-"));
  uploadDirs.push(dir);
  process.env.UPLOAD_DIR = dir;
  return dir;
}

function releaseResponse(
  tag: string,
  url = "https://example.com/r",
  etag?: string
) {
  return {
    ok: true,
    status: 200,
    headers: new Headers(etag ? { etag } : {}),
    json: () => Promise.resolve({ tag_name: tag, html_url: url }),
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
    useUploadDir();
    resetAppVersionCache();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });

  afterEach(() => {
    resetAppVersionCache();
    vi.mocked(readFile).mockReset();
    Reflect.deleteProperty(process.env, "UPLOAD_DIR");
    vi.useRealTimers();
    for (const dir of uploadDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    uploadDirs = [];
  });

  it("reports an update when GitHub has a newer tag", async () => {
    const info = await getAppVersionInfo(fakeReleaseFetch("v99.0.0"));
    expect(info.updateAvailable).toBe(true);
    expect(info.latest).toBe("99.0.0");
    expect(info.releaseUrl).toBe("https://example.com/r");
    expect(info.checkedAt).not.toBeNull();
  });

  it("reports no update when the release is older or equal", async () => {
    const info = await getAppVersionInfo(fakeReleaseFetch("v0.0.1"));
    expect(info.updateAvailable).toBe(false);
    expect(info.latest).toBe("0.0.1");
  });

  it("stays silent when GitHub is unreachable (offline shop)", async () => {
    const offline = (() =>
      Promise.reject(new Error("network down"))) as unknown as typeof fetch;
    const info = await getAppVersionInfo(offline);
    expect(info.updateAvailable).toBe(false);
    expect(info.latest).toBeNull();
    expect(info.checkedAt).toBeNull();
  });

  it("stays silent on non-200 responses", async () => {
    const info = await getAppVersionInfo(fetchReturning(errorResponse(403)));
    expect(info.updateAvailable).toBe(false);
    expect(info.latest).toBeNull();
  });

  it("caches the result instead of refetching", async () => {
    let calls = 0;
    const counting = (() => {
      calls += 1;
      return Promise.resolve(releaseResponse("v9.9.9", "https://x"));
    }) as unknown as typeof fetch;

    await getAppVersionInfo(counting);
    await getAppVersionInfo(counting);
    expect(calls).toBe(1);
  });

  it("keeps the cached result across a restart before the TTL", async () => {
    await getAppVersionInfo(fakeReleaseFetch("v99.0.0"));
    resetAppVersionCache();

    const forbidden = (() => {
      throw new Error("must not fetch");
    }) as unknown as typeof fetch;
    const info = await getAppVersionInfo(forbidden);

    expect(info.latest).toBe("99.0.0");
    expect(info.updateAvailable).toBe(true);
  });

  it("shares a cold cache read and preserves the retry deadline", async () => {
    const expired = JSON.stringify({
      latest: "99.0.0",
      nextFetchAt: T0 - 1,
    });
    const readCacheFile = vi.mocked(readFile);
    readCacheFile.mockResolvedValueOnce(expired);
    const fetchRelease = vi.fn(
      fetchReturning(errorResponse(429, { "retry-after": "7200" }))
    );

    const first = getAppVersionInfo(fetchRelease);
    readCacheFile.mockImplementationOnce(async () => {
      // A duplicate read would return the expired contents after refresh.
      await first;
      return expired;
    });
    const second = getAppVersionInfo(fetchRelease);

    const results = await Promise.all([first, second]);
    expect(results.map(({ latest }) => latest)).toEqual(["99.0.0", "99.0.0"]);
    expect(fetchRelease).toHaveBeenCalledTimes(1);
    expect(readCacheFile).toHaveBeenCalledTimes(1);
  });

  it("sends the persisted ETag and accepts a 304", async () => {
    await getAppVersionInfo(
      fetchReturning(
        releaseResponse("v99.0.0", "https://example.com/r", '"release-etag"')
      )
    );

    resetAppVersionCache();
    vi.setSystemTime(T0 + DAY_MS + 1);
    let sentHeaders: Record<string, string> | undefined;
    const conditional = ((_url: string, init?: RequestInit) => {
      sentHeaders = init?.headers as Record<string, string>;
      return Promise.resolve({
        ok: false,
        status: 304,
        headers: new Headers(),
      } as unknown as Response);
    }) as unknown as typeof fetch;

    const info = await getAppVersionInfo(conditional);

    expect(sentHeaders?.["If-None-Match"]).toBe('"release-etag"');
    expect(info.latest).toBe("99.0.0");
    expect(info.updateAvailable).toBe(true);
  });

  it("keeps the last release on 403 and waits for Retry-After", async () => {
    await getAppVersionInfo(fakeReleaseFetch("v99.0.0"));

    vi.setSystemTime(T0 + DAY_MS + 1);
    const limited = fetchReturning(
      errorResponse(403, { "retry-after": String(2 * 60 * 60) })
    );
    const info = await getAppVersionInfo(limited);

    expect(info.latest).toBe("99.0.0");
    expect(info.updateAvailable).toBe(true);

    resetAppVersionCache();
    vi.setSystemTime(T0 + DAY_MS + HOUR_MS + 1);
    let calls = 0;
    const counting = (() => {
      calls += 1;
      return Promise.resolve(releaseResponse("v99.0.1"));
    }) as unknown as typeof fetch;
    await getAppVersionInfo(counting);
    expect(calls).toBe(0);

    vi.setSystemTime(T0 + DAY_MS + 2 * HOUR_MS + 2);
    await getAppVersionInfo(counting);
    expect(calls).toBe(1);
  });

  it("waits for X-RateLimit-Reset when it is later than the fallback", async () => {
    await getAppVersionInfo(fakeReleaseFetch("v99.0.0"));

    vi.setSystemTime(T0 + DAY_MS + 1);
    const resetAt = Math.floor((T0 + DAY_MS + 3 * HOUR_MS) / 1000);
    const limited = fetchReturning(
      errorResponse(429, { "x-ratelimit-reset": String(resetAt) })
    );
    await getAppVersionInfo(limited);

    resetAppVersionCache();
    vi.setSystemTime(T0 + DAY_MS + 2 * HOUR_MS);
    let calls = 0;
    const counting = (() => {
      calls += 1;
      return Promise.resolve(releaseResponse("v99.0.1"));
    }) as unknown as typeof fetch;
    await getAppVersionInfo(counting);
    expect(calls).toBe(0);

    vi.setSystemTime(T0 + DAY_MS + 3 * HOUR_MS + 1);
    await getAppVersionInfo(counting);
    expect(calls).toBe(1);
  });
});
