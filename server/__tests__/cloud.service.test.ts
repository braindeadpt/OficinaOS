import { Prisma } from "@generated/client";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptSecret, isEncrypted } from "../lib/crypto.js";
import {
  cloudFetch,
  generateDiagPairingCode,
  getCloudStatus,
  listCloudStations,
  pairWithCloud,
  pullCloudIntake,
  revokeCloudStation,
  syncCloudEntitlements,
  unpairCloud,
} from "../services/cloud.service.js";
import { acquireInvoicingConfigLock } from "../utils/invoicing-config-lock.js";

const lanHttpsListener = vi.hoisted(() => ({
  materialMode: null as "cloud" | "manual" | null,
  stop: vi.fn(),
}));

vi.mock("../services/lan-https-listener.js", () => ({
  lanHttpsListenerMaterialMode: () => lanHttpsListener.materialMode,
  stopLanHttpsListener: lanHttpsListener.stop,
}));

const log = {
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
} as unknown as FastifyBaseLogger;

interface ShopRow {
  cloudApiUrl: string | null;
  cloudEntitlements: unknown;
  cloudShopId: string | null;
  cloudShopName: string | null;
  cloudShopTokenEncrypted: string | null;
  cloudSyncedAt: Date | null;
  id: string;
  pricesDirty?: boolean;
  shopName: string;
  storeDirty?: boolean;
}

function fakePrisma(initial: Partial<ShopRow> = {}) {
  const row: ShopRow = {
    id: "default",
    shopName: "Loja Teste",
    cloudApiUrl: null,
    cloudShopTokenEncrypted: null,
    cloudShopId: null,
    cloudShopName: null,
    cloudEntitlements: null,
    cloudSyncedAt: null,
    ...initial,
  };
  const prisma = {
    shopSettings: {
      findUnique: vi.fn(async () => ({ ...row })),
      update: vi.fn(({ data }: { data: Partial<ShopRow> }) => {
        Object.assign(row, data);
        return Promise.resolve({ ...row });
      }),
    },
  };
  return { prisma, row };
}

function okJson(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  });
}

afterEach(() => {
  lanHttpsListener.materialMode = null;
  lanHttpsListener.stop.mockReset();
  vi.unstubAllGlobals();
});

describe("cloudFetch", () => {
  function capturedHeaders() {
    let headers: Record<string, string> | undefined;
    vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
      headers = init?.headers as Record<string, string>;
      return okJson({});
    });
    return () => headers;
  }

  it("omits content-type on bodyless requests (GET/DELETE)", async () => {
    const headers = capturedHeaders();
    // A JSON content-type with an empty body makes Fastify return 400 —
    // DELETEs (portal unpublish, orphan cleanup) must not declare it.
    await cloudFetch("https://cloud", "/portal/pages/tok", {
      method: "DELETE",
      token: "t",
    });
    expect(headers()?.["content-type"]).toBeUndefined();
    expect(headers()?.authorization).toBe("Bearer t");

    await cloudFetch("https://cloud", "/entitlements");
    expect(headers()?.["content-type"]).toBeUndefined();
  });

  it("declares content-type when a payload is present, including null", async () => {
    const headers = capturedHeaders();
    await cloudFetch("https://cloud", "/portal/publish", {
      body: { token: "x" },
      method: "POST",
    });
    expect(headers()?.["content-type"]).toBe("application/json");

    await cloudFetch("https://cloud", "/x", { body: null, method: "POST" });
    expect(headers()?.["content-type"]).toBe("application/json");
  });
});

describe("pairWithCloud", () => {
  it("redeems a code, stores the token encrypted and syncs entitlements", async () => {
    const { prisma, row } = fakePrisma();
    const calls: string[] = [];
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      calls.push(url);
      if (url.endsWith("/pairing/redeem")) {
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        return okJson({
          shopToken: "tok-secret",
          shopId: "shop-1",
          shopName: "Loja Cloud",
        });
      }
      return okJson({ modules: ["ai-reports"], shopName: "Loja Cloud" });
    });

    const status = await pairWithCloud(
      prisma as never,
      {
        apiUrl: "https://cloud.example.com/",
        code: "ABCD-1234",
        hostedSlug: "oficina-rio",
      },
      log
    );

    expect(status.paired).toBe(true);
    expect(status.shopName).toBe("Loja Cloud");
    expect(status.modules).toEqual(["ai-reports"]);
    // Token must be stored encrypted, never plaintext
    expect(row.cloudShopTokenEncrypted).not.toBe("tok-secret");
    expect(isEncrypted(row.cloudShopTokenEncrypted ?? "")).toBe(true);
    expect(decryptSecret(row.cloudShopTokenEncrypted ?? "")).toBe("tok-secret");
    // Trailing slash on the API URL must not produce "//path"
    expect(calls[0]).toBe("https://cloud.example.com/pairing/redeem");
    // O slug da instância alojada segue no redeem — a Cloud grava-o em
    // Shop.hostedSlug para o alerta de purga identificar o diretório no VPS.
    expect(bodies[0]).toMatchObject({
      code: "ABCD-1234",
      hostedSlug: "oficina-rio",
    });
  });

  it("pairs without a hosted slug and omits the field in the redeem body", async () => {
    const { prisma } = fakePrisma();
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url.endsWith("/pairing/redeem")) {
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        return okJson({
          shopToken: "tok-secret",
          shopId: "shop-1",
          shopName: "Loja Cloud",
        });
      }
      return okJson({ modules: [], shopName: "Loja Cloud" });
    });

    const status = await pairWithCloud(
      prisma as never,
      { apiUrl: "https://cloud.example.com", code: "ABCD-1234" },
      log
    );

    expect(status.paired).toBe(true);
    // Instalações normais (não alojadas) não enviam o campo — a Cloud só
    // regista slug quando ele vem explicitamente no pedido.
    expect(bodies[0]).not.toHaveProperty("hostedSlug");
  });

  it("maps a 400 from the cloud to CLOUD_INVALID_CODE", async () => {
    const { prisma } = fakePrisma();
    vi.stubGlobal("fetch", () =>
      okJson({ error: { code: "INVALID_OR_EXPIRED_CODE" } }, 400)
    );

    await expect(
      pairWithCloud(
        prisma as never,
        { apiUrl: "https://cloud.example.com", code: "BAD" },
        log
      )
    ).rejects.toMatchObject({ code: "CLOUD_INVALID_CODE" });
  });

  it("serializa a substituição da ligação com as escritas fiscais", async () => {
    const { prisma } = fakePrisma();
    let redeemStarted = false;
    vi.stubGlobal("fetch", (url: string) => {
      if (url.endsWith("/pairing/redeem")) {
        redeemStarted = true;
        return okJson({
          shopToken: "tok-secret",
          shopId: "shop-1",
          shopName: "Loja Cloud",
        });
      }
      return okJson({ modules: [], shopName: "Loja Cloud" });
    });
    const release = await acquireInvoicingConfigLock();
    const pairing = pairWithCloud(
      prisma as never,
      { apiUrl: "https://cloud.example.com", code: "ABCD-1234" },
      log
    );
    try {
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      expect(redeemStarted).toBe(false);
      expect(prisma.shopSettings.update).not.toHaveBeenCalled();
    } finally {
      release();
    }

    const status = await pairing;
    expect(status.paired).toBe(true);
    expect(redeemStarted).toBe(true);
    expect(prisma.shopSettings.update).toHaveBeenCalled();
  });

  it("throws CLOUD_UNREACHABLE when the server cannot be contacted", async () => {
    const { prisma } = fakePrisma();
    vi.stubGlobal("fetch", () => Promise.reject(new Error("down")));

    await expect(
      pairWithCloud(
        prisma as never,
        { apiUrl: "https://cloud.example.com", code: "ABCD" },
        log
      )
    ).rejects.toMatchObject({ code: "CLOUD_UNREACHABLE" });
  });
});

describe("generateDiagPairingCode", () => {
  it("fails fast when not paired", async () => {
    const { prisma } = fakePrisma();
    await expect(
      generateDiagPairingCode(prisma as never)
    ).rejects.toMatchObject({ code: "CLOUD_NOT_PAIRED" });
  });

  it("posts to /shops/pairing-codes with the decrypted bearer token", async () => {
    const { encryptSecret } = await import("../lib/crypto.js");
    const { prisma } = fakePrisma({
      cloudApiUrl: "https://cloud.example.com",
      cloudShopTokenEncrypted: encryptSecret("tok-abc"),
    });
    let auth: string | undefined;
    let url: string | undefined;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      url = u;
      auth = (init?.headers as Record<string, string>)?.authorization;
      return okJson({ code: "DIAG-1234", expiresAt: "2026-12-01T00:00:00Z" });
    });

    const res = await generateDiagPairingCode(prisma as never);
    expect(res.code).toBe("DIAG-1234");
    expect(url).toBe("https://cloud.example.com/shops/pairing-codes");
    expect(auth).toBe("Bearer tok-abc");
  });

  it("throws CLOUD_PAIRING_FAILED when the cloud rejects the mint", async () => {
    const { encryptSecret } = await import("../lib/crypto.js");
    const { prisma } = fakePrisma({
      cloudApiUrl: "https://cloud.example.com",
      cloudShopTokenEncrypted: encryptSecret("tok-abc"),
    });
    vi.stubGlobal("fetch", () =>
      okJson({ error: { code: "TOO_MANY_ACTIVE_CODES" } }, 409)
    );

    await expect(
      generateDiagPairingCode(prisma as never)
    ).rejects.toMatchObject({ code: "CLOUD_PAIRING_FAILED" });
  });
});

describe("cloud stations (list + revoke)", () => {
  it("lists stations via /shops/tokens with the decrypted bearer token", async () => {
    const { encryptSecret } = await import("../lib/crypto.js");
    const { prisma } = fakePrisma({
      cloudApiUrl: "https://cloud.example.com",
      cloudShopTokenEncrypted: encryptSecret("tok-abc"),
    });
    let auth: string | undefined;
    let url: string | undefined;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      url = u;
      auth = (init?.headers as Record<string, string>)?.authorization;
      return okJson({
        tokens: [
          {
            id: "t1",
            label: "bancada",
            scope: "diag",
            createdAt: "x",
            lastSeenAt: null,
            revokedAt: null,
          },
        ],
      });
    });

    const res = await listCloudStations(prisma as never);
    expect(url).toBe("https://cloud.example.com/shops/tokens");
    expect(auth).toBe("Bearer tok-abc");
    expect(res).toHaveLength(1);
    expect(res[0].id).toBe("t1");
  });

  it("posts to the per-token revoke endpoint and maps 404", async () => {
    const { encryptSecret } = await import("../lib/crypto.js");
    const { prisma } = fakePrisma({
      cloudApiUrl: "https://cloud.example.com",
      cloudShopTokenEncrypted: encryptSecret("tok-abc"),
    });
    let url: string | undefined;
    vi.stubGlobal("fetch", (u: string) => {
      url = u;
      return okJson({ revoked: true });
    });

    await revokeCloudStation(prisma as never, "tok 1");
    expect(url).toBe("https://cloud.example.com/shops/tokens/tok%201/revoke");

    vi.stubGlobal("fetch", () => okJson({ error: {} }, 404));
    await expect(
      revokeCloudStation(prisma as never, "gone")
    ).rejects.toMatchObject({ code: "CLOUD_STATION_NOT_FOUND" });
  });

  it("fails fast when not paired", async () => {
    const { prisma } = fakePrisma();
    await expect(listCloudStations(prisma as never)).rejects.toMatchObject({
      code: "CLOUD_NOT_PAIRED",
    });
    await expect(
      revokeCloudStation(prisma as never, "x")
    ).rejects.toMatchObject({ code: "CLOUD_NOT_PAIRED" });
  });
});

describe("syncCloudEntitlements", () => {
  it("fails fast when not paired", async () => {
    const { prisma } = fakePrisma();
    await expect(
      syncCloudEntitlements(prisma as never, log)
    ).rejects.toMatchObject({ code: "CLOUD_NOT_PAIRED" });
  });

  it("sends the decrypted bearer token and caches modules", async () => {
    const { encryptSecret } = await import("../lib/crypto.js");
    const { prisma, row } = fakePrisma({
      cloudApiUrl: "https://cloud.example.com",
      cloudShopTokenEncrypted: encryptSecret("tok-abc"),
    });
    let auth = "";
    vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
      auth = String(
        (init?.headers as Record<string, string>)?.authorization ?? ""
      );
      return okJson({ modules: ["ai-reports", "diag"], shopName: "Loja" });
    });

    const status = await syncCloudEntitlements(prisma as never, log);
    expect(auth).toBe("Bearer tok-abc");
    expect(status.reachable).toBe(true);
    expect(row.cloudEntitlements).toEqual(["ai-reports", "diag"]);
    expect(row.cloudSyncedAt).toBeInstanceOf(Date);
  });

  it("serves cached entitlements when the cloud is down", async () => {
    const { encryptSecret } = await import("../lib/crypto.js");
    const { prisma } = fakePrisma({
      cloudApiUrl: "https://cloud.example.com",
      cloudShopTokenEncrypted: encryptSecret("tok-abc"),
      cloudEntitlements: ["ai-reports"],
      cloudSyncedAt: new Date(),
    });
    vi.stubGlobal("fetch", () => Promise.reject(new Error("down")));

    const status = await syncCloudEntitlements(prisma as never, log);
    expect(status.reachable).toBe(false);
    expect(status.modules).toEqual(["ai-reports"]);
  });
});

describe("getCloudStatus", () => {
  it("returns unpaired status without calling the cloud", async () => {
    const { prisma } = fakePrisma();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const status = await getCloudStatus(prisma as never, log);
    expect(status.paired).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("unpairCloud", () => {
  it("clears all cloud fields", async () => {
    // The fixture URL must never reach the network during unit tests.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => okJson({}))
    );
    const { encryptSecret } = await import("../lib/crypto.js");
    const { prisma, row } = fakePrisma({
      cloudApiUrl: "https://x",
      cloudShopTokenEncrypted: encryptSecret("tok-abc"),
      cloudShopId: "s1",
      cloudShopName: "Loja",
      cloudEntitlements: ["m"],
      cloudSyncedAt: new Date(),
    });
    await unpairCloud(prisma as never);
    expect(row.cloudShopTokenEncrypted).toBeNull();
    expect(row.cloudApiUrl).toBeNull();
    expect(row.cloudShopId).toBeNull();
  });

  it("deletes the shop row on the cloud via authenticated DELETE /shops/me", async () => {
    const fetchSpy = vi.fn(() => okJson({}));
    vi.stubGlobal("fetch", fetchSpy);
    const { encryptSecret } = await import("../lib/crypto.js");
    const { prisma, row } = fakePrisma({
      cloudApiUrl: "https://x",
      cloudShopTokenEncrypted: encryptSecret("tok-abc"),
    });
    const result = await unpairCloud(prisma as never);
    expect(result.cloudDeleted).toBe(true);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://x/shops/me");
    expect(init.method).toBe("DELETE");
    expect((init.headers as Record<string, string>).authorization).toBe(
      "Bearer tok-abc"
    );
    // Remote copies were wiped — re-dirty so a re-pair re-uploads them.
    expect(row.storeDirty).toBe(true);
    expect(row.pricesDirty).toBe(true);
  });

  it("reports cloudDeleted=false when the cloud is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("network down")))
    );
    const { encryptSecret } = await import("../lib/crypto.js");
    const { prisma, row } = fakePrisma({
      cloudApiUrl: "https://x",
      cloudShopTokenEncrypted: encryptSecret("tok-abc"),
    });
    const result = await unpairCloud(prisma as never);
    // Local unpair is best-effort and still completes.
    expect(result.cloudDeleted).toBe(false);
    expect(row.cloudApiUrl).toBeNull();
  });

  it("falls back to whatsapp-credentials delete on old clouds (404)", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      urls.push(url);
      if (url.endsWith("/shops/me")) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), {
            status: 404,
          })
        );
      }
      return okJson({});
    });
    const { encryptSecret } = await import("../lib/crypto.js");
    const { prisma } = fakePrisma({
      cloudApiUrl: "https://x",
      cloudShopTokenEncrypted: encryptSecret("tok-abc"),
    });
    const result = await unpairCloud(prisma as never);
    // Legacy path only wipes credentials — remote data may remain.
    expect(result.cloudDeleted).toBe(false);
    expect(urls).toEqual([
      "https://x/shops/me",
      "https://x/shops/whatsapp-credentials",
    ]);
  });

  it("retira imediatamente um contexto TLS Cloud depois de limpar o pairing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => okJson({}))
    );
    const { encryptSecret } = await import("../lib/crypto.js");
    const { prisma, row } = fakePrisma({
      cloudApiUrl: "https://x",
      cloudShopTokenEncrypted: encryptSecret("tok-abc"),
    });
    lanHttpsListener.materialMode = "cloud";
    let apiUrlAtStop: string | null | undefined;
    lanHttpsListener.stop.mockImplementation(() => {
      apiUrlAtStop = row.cloudApiUrl;
      return Promise.resolve();
    });

    await unpairCloud(prisma as never);

    expect(lanHttpsListener.stop).toHaveBeenCalledOnce();
    expect(apiUrlAtStop).toBeNull();
  });

  it("não fecha o fallback manual ativo durante o unpair", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => okJson({}))
    );
    const { encryptSecret } = await import("../lib/crypto.js");
    const { prisma } = fakePrisma({
      cloudApiUrl: "https://x",
      cloudShopTokenEncrypted: encryptSecret("tok-abc"),
    });
    lanHttpsListener.materialMode = "manual";

    await unpairCloud(prisma as never);

    expect(lanHttpsListener.stop).not.toHaveBeenCalled();
  });

  it("reports cloudDeleted=null when no credentials are stored", async () => {
    // null = no deletion request was sent in this operation. A previous
    // partial unpair may have left remote data behind — but without a
    // token there is nothing to authenticate the delete with.
    const fetchSpy = vi.fn(() => okJson({}));
    vi.stubGlobal("fetch", fetchSpy);
    const { prisma, row } = fakePrisma({});
    const result = await unpairCloud(prisma as never);
    expect(result.cloudDeleted).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    // Local cleanup + re-dirty still happen so a re-pair re-uploads.
    expect(row.cloudApiUrl).toBeNull();
    expect(row.storeDirty).toBe(true);
    expect(row.pricesDirty).toBe(true);
  });
});

describe("pullCloudIntake", () => {
  function intakePrisma(created: unknown[] = []) {
    return {
      $queryRaw: vi.fn(async () => [{ lastSeq: 7 }]),
      intakeRequest: {
        create: vi.fn((args: { data: unknown }) => {
          created.push(args.data);
          return Promise.resolve({ id: "ir1", ...(args.data as object) });
        }),
      },
      user: { findMany: vi.fn(async () => []) },
    };
  }

  it("imports pending reports as IntakeRequests and acks them", async () => {
    const created: {
      customerName: string;
      deviceLabel: string;
      externalId: string;
    }[] = [];
    const prisma = intakePrisma(created);
    const urls: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      urls.push(url);
      if (url.endsWith("/shops/intake")) {
        return okJson({
          reports: [
            {
              id: "r1",
              createdAt: "2026-10-01T00:00:00Z",
              payload: {
                customerName: "Maria",
                customerPhone: "912345678",
                device: { brand: "Samsung", model: "S21" },
                results: { battery: { cycleCount: 410 } },
              },
            },
          ],
        });
      }
      return okJson({ ok: true });
    });

    await pullCloudIntake(
      prisma as never,
      "tok",
      "https://cloud",
      log as never
    );

    expect(prisma.intakeRequest.create).toHaveBeenCalledOnce();
    expect(created[0]?.externalId).toBe("r1");
    expect(created[0]?.customerName).toBe("Maria");
    expect(created[0]?.deviceLabel).toBe("Samsung S21");
    expect(urls.some((u) => u.endsWith("/shops/intake/ack"))).toBe(true);
  });

  it("acks already-imported reports instead of duplicating them", async () => {
    const prisma = {
      $queryRaw: vi.fn(async () => [{ lastSeq: 8 }]),
      intakeRequest: {
        create: vi.fn(() =>
          Promise.reject(
            new Prisma.PrismaClientKnownRequestError("dup", {
              clientVersion: "7",
              code: "P2002",
              meta: {
                driverAdapterError: {
                  cause: {
                    constraint: { index: "intake_requests_externalId_key" },
                  },
                },
              },
            })
          )
        ),
      },
      user: { findMany: vi.fn(async () => []) },
    };
    const bodies: string[] = [];
    vi.stubGlobal("fetch", (url: string, init?: { body?: string }) => {
      if (url.endsWith("/shops/intake")) {
        return okJson({
          reports: [
            {
              id: "r-dup",
              payload: { customerName: "A", customerPhone: "1" },
            },
          ],
        });
      }
      if (init?.body) {
        bodies.push(init.body);
      }
      return okJson({ ok: true });
    });

    await pullCloudIntake(
      prisma as never,
      "tok",
      "https://cloud",
      log as never
    );
    expect(bodies.some((b) => b.includes("r-dup"))).toBe(true);
  });
});
