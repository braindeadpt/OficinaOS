import { afterEach, describe, expect, it, vi } from "vitest";
import type { DbClient } from "../repositories/types.js";
import {
  getAppVersionInfo,
  resetAppVersionCache,
} from "../services/app-version.service.js";
import { isNewerVersion, parseVersion } from "../utils/version.js";

function fakeReleaseFetch(tag: string, url = "https://example.com/r") {
  return (() =>
    Promise.resolve({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: () => Promise.resolve({ tag_name: tag, html_url: url }),
    })) as unknown as typeof fetch;
}

function fakeCachePrisma(initialRow?: {
  checkedAt: Date | null;
  etag: string | null;
  latest: string | null;
  nextCheckAt: Date | null;
  releaseUrl: string | null;
}) {
  let row = initialRow ? { id: "github-latest", ...initialRow } : null;
  const findUnique = vi.fn(async () => row);
  const prisma = {
    appUpdateCache: {
      findUnique,
      upsert: ({
        create,
        update,
      }: {
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        row = { ...(row ?? create), ...update } as typeof row;
        return Promise.resolve(row);
      },
    },
  } as unknown as DbClient;
  return {
    prisma,
    findUnique,
    row: () => row,
  };
}

function expiredSuccessfulRow() {
  return {
    checkedAt: new Date("2026-01-01T00:00:00Z"),
    etag: '"release-etag"',
    latest: "99.0.0",
    nextCheckAt: new Date(Date.now() - 1000),
    releaseUrl: "https://example.com/r",
  };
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
    const rateLimited = (() =>
      Promise.resolve({
        ok: false,
        status: 403,
        headers: { get: () => null },
      })) as unknown as typeof fetch;
    const info = await getAppVersionInfo(prisma, rateLimited);
    expect(info.updateAvailable).toBe(false);
    expect(info.latest).toBeNull();
  });

  it("caches the result instead of refetching", async () => {
    const { prisma } = fakeCachePrisma();
    let calls = 0;
    const counting = (() => {
      calls += 1;
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: () =>
          Promise.resolve({ tag_name: "v9.9.9", html_url: "https://x" }),
      });
    }) as unknown as typeof fetch;

    await getAppVersionInfo(prisma, counting);
    await getAppVersionInfo(prisma, counting);
    expect(calls).toBe(1);
  });

  it("shares one cold-start refresh between five concurrent browsers", async () => {
    const { prisma } = fakeCachePrisma();
    let calls = 0;
    const slowRelease = (async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: () =>
          Promise.resolve({ tag_name: "v9.9.9", html_url: "https://x" }),
      };
    }) as unknown as typeof fetch;

    await Promise.all(
      Array.from({ length: 5 }, () => getAppVersionInfo(prisma, slowRelease))
    );
    expect(calls).toBe(1);
  });

  it("reuses a refresh when an overlapping caller could read a stale row", async () => {
    const store = fakeCachePrisma(expiredSuccessfulRow());
    const initialRow = store.row();
    const release = vi.fn(fakeReleaseFetch("v100.0.0"));
    const first = getAppVersionInfo(store.prisma, release);
    store.findUnique.mockImplementationOnce(async () => {
      await first;
      return initialRow;
    });
    const second = getAppVersionInfo(store.prisma, release);
    const info = await first;

    expect(await second).toEqual(info);
    expect(info.latest).toBe("100.0.0");
    expect(release).toHaveBeenCalledTimes(1);
    expect(store.findUnique).toHaveBeenCalledTimes(1);
  });

  it("preserves a newer in-memory release on failure after a cache write fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
    const store = fakeCachePrisma(expiredSuccessfulRow());
    vi.spyOn(store.prisma.appUpdateCache, "upsert").mockRejectedValueOnce(
      new Error("database write failed")
    );
    const info = await getAppVersionInfo(
      store.prisma,
      fakeReleaseFetch("v100.0.0", "https://example.com/new")
    );
    expect(info.latest).toBe("100.0.0");

    vi.setSystemTime(new Date("2026-01-03T00:00:00Z"));
    const offline = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("offline"));

    expect(await getAppVersionInfo(store.prisma, offline)).toEqual(info);
    expect(offline).toHaveBeenCalledTimes(1);
    expect(store.row()?.latest).toBe("100.0.0");
  });

  it("survives a process restart with the persisted cache", async () => {
    const store = fakeCachePrisma();
    let calls = 0;
    const counting = (() => {
      calls += 1;
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: () =>
          Promise.resolve({ tag_name: "v9.9.9", html_url: "https://x" }),
      });
    }) as unknown as typeof fetch;

    await getAppVersionInfo(store.prisma, counting);
    resetAppVersionCache();
    const info = await getAppVersionInfo(store.prisma, counting);
    expect(calls).toBe(1);
    expect(info.latest).toBe("9.9.9");
  });

  it("sends the stored ETag and keeps the release on a 304", async () => {
    const store = fakeCachePrisma(expiredSuccessfulRow());
    let conditionalHeader: string | null = null;
    let calls = 0;
    const notModified = ((_url: string, init?: RequestInit) => {
      calls += 1;
      conditionalHeader =
        (init?.headers as Record<string, string>)["If-None-Match"] ?? null;
      return Promise.resolve({
        ok: false,
        status: 304,
        headers: { get: () => null },
      });
    }) as unknown as typeof fetch;

    const info = await getAppVersionInfo(store.prisma, notModified);
    expect(calls).toBe(1);
    expect(conditionalHeader).toBe('"release-etag"');
    expect(info.latest).toBe("99.0.0");
    expect(info.updateAvailable).toBe(true);
  });

  it.each([
    ["retry-after", "120", "2026-01-02T00:02:04Z"],
    ["retry-after", "Fri, 02 Jan 2026 00:02:00 GMT", "2026-01-02T00:02:00Z"],
    ["x-ratelimit-reset", "1767312120", "2026-01-02T00:02:00Z"],
  ])("honors %s: %s after a slow response", async (header, value, deadline) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
    const store = fakeCachePrisma(expiredSuccessfulRow());
    const limited = vi.fn<typeof fetch>().mockImplementation(async () => {
      await Promise.resolve();
      vi.setSystemTime(new Date("2026-01-02T00:00:04Z"));
      return new Response(null, { status: 429, headers: { [header]: value } });
    });

    await getAppVersionInfo(store.prisma, limited);

    expect(store.row()?.nextCheckAt).toEqual(new Date(deadline));
  });

  it("honors x-ratelimit-reset before retrying", async () => {
    const store = fakeCachePrisma(expiredSuccessfulRow());
    const resetAt = Math.floor(Date.now() / 1000) + 120;
    const limited = (() =>
      Promise.resolve({
        ok: false,
        status: 429,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "x-ratelimit-reset" ? String(resetAt) : null,
        },
      })) as unknown as typeof fetch;

    await getAppVersionInfo(store.prisma, limited);
    expect(store.row()?.nextCheckAt?.getTime()).toBe(resetAt * 1000);
  });

  it.each([
    403, 429,
  ])("uses the last stored result when GitHub answers %i", async (status) => {
    const store = fakeCachePrisma(expiredSuccessfulRow());
    let calls = 0;
    const limited = (() => {
      calls += 1;
      return Promise.resolve({
        ok: false,
        status,
        headers: { get: () => null },
      });
    }) as unknown as typeof fetch;

    const info = await getAppVersionInfo(store.prisma, limited);
    expect(info.latest).toBe("99.0.0");
    expect(info.updateAvailable).toBe(true);
    expect(info.checkedAt).toBe("2026-01-01T00:00:00.000Z");

    resetAppVersionCache();
    await getAppVersionInfo(store.prisma, limited);
    expect(calls).toBe(1);
    expect(store.row()?.nextCheckAt?.getTime()).toBeGreaterThan(Date.now());
  });
});
