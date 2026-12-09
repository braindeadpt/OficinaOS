import { isAppError } from "@shared/errors/app-error.js";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecret, encryptSecret } from "../lib/crypto.js";
import { tradeRoutes } from "../routes/trade.js";

interface SettingsRow {
  id: string;
  shopName: string;
  tradeClientId: string | null;
  tradeConnectedAt: Date | null;
  tradeInstanceId: string | null;
  tradeNifLast4: string | null;
  tradeScopes: unknown;
  tradeSellerName: string | null;
  tradeTokenEncrypted: string | null;
}

function fakePrisma(initial: Partial<SettingsRow> = {}) {
  const row: SettingsRow = {
    id: "default",
    shopName: "Oficina Teste",
    tradeClientId: null,
    tradeConnectedAt: null,
    tradeInstanceId: null,
    tradeNifLast4: null,
    tradeScopes: null,
    tradeSellerName: null,
    tradeTokenEncrypted: null,
    ...initial,
  };
  return {
    row,
    shopSettings: {
      findUnique: vi.fn(async () => ({ ...row })),
      update: vi.fn(({ data }: { data: Partial<SettingsRow> }) => {
        Object.assign(row, data);
        return Promise.resolve({ ...row });
      }),
      upsert: vi.fn(() => Promise.resolve({ ...row })),
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(Response.json(body, { status }));
}

function tradeError(code: string, status = 400) {
  return jsonResponse({ error: { code, message: code } }, status);
}

function buildApp(prisma: unknown, allowSettingsEdit = true) {
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (isAppError(error)) {
      reply.status(error.status).send({
        code: error.code,
        details: error.details,
        message: error.message,
      });
    } else {
      reply.status(500).send({
        code: "INTERNAL_ERROR",
        message: error instanceof Error ? error.message : "Internal error",
      });
    }
  });
  app.decorate("auth", {
    api: {
      userHasPermission: ({
        body,
      }: {
        body: { permissions?: { settings?: string[] } };
      }) => {
        const settings = body.permissions?.settings ?? [];
        const success =
          settings.includes("view") ||
          (allowSettingsEdit && settings.includes("edit"));
        return Promise.resolve({ error: null, success });
      },
    },
  } as never);
  app.decorate("prisma", prisma as never);
  app.addHook("onRequest", (req, _reply, done) => {
    (req as { user: unknown }).user = { id: "owner-1", role: "OWNER" };
    (req as { locale: string }).locale = "en";
    done();
  });
  app.register(tradeRoutes, { prefix: "/api/settings/trade" });
  return app;
}

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

beforeEach(() => {
  vi.clearAllMocks();
});

const deviceCode = "dc_test_device_code";

function mockDeviceCode() {
  fetchMock.mockReturnValueOnce(
    jsonResponse(
      {
        deviceCode,
        userCode: "ABCD2345",
        verificationUri: "https://trade.oficinaos.app/ligar",
        expiresIn: 600,
        interval: 5,
      },
      201
    )
  );
}

function startPairing(app: ReturnType<typeof buildApp>) {
  return app.inject({
    method: "POST",
    url: "/api/settings/trade/connect/start",
  });
}

function pollPairing(app: ReturnType<typeof buildApp>) {
  return app.inject({
    method: "POST",
    url: "/api/settings/trade/connect/poll",
    payload: { deviceCode },
  });
}

describe("Trade — device-code link", () => {
  it("starts linking with only the read/publish scopes", async () => {
    mockDeviceCode();
    const prisma = fakePrisma();
    const app = buildApp(prisma);

    const res = await startPairing(app);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      deviceCode: "dc_test_device_code",
      userCode: "ABCD2345",
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://trade.oficinaos.app/api/v1/connect/device");
    expect(JSON.parse(String(init.body))).toMatchObject({
      kind: "oficinaos",
      name: "Oficina Teste",
      scopes: ["read", "publish"],
    });
    expect(JSON.parse(String(init.body)).instanceId).toBeTruthy();
    expect(prisma.row.tradeInstanceId).toBeTruthy();
  });

  it("keeps polling pending without storing a token", async () => {
    const prisma = fakePrisma();
    const app = buildApp(prisma);

    mockDeviceCode();
    await startPairing(app);
    fetchMock.mockReturnValueOnce(tradeError("authorization_pending"));
    const res = await pollPairing(app);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ state: "pending" });
    expect(prisma.row.tradeTokenEncrypted).toBeNull();
  });

  it("stores the mc token encrypted, caches the account and never returns the token", async () => {
    const prisma = fakePrisma();
    const app = buildApp(prisma);

    mockDeviceCode();
    await startPairing(app);
    fetchMock
      .mockReturnValueOnce(
        jsonResponse({
          token: "mc_fake_token",
          tokenType: "Bearer",
          scopes: ["read", "publish"],
          clientId: "client-1",
        })
      )
      .mockReturnValueOnce(
        jsonResponse({ name: "Loja Trade", nifLast4: "1234" })
      );
    const res = await pollPairing(app);

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      state: "linked",
      status: {
        linked: true,
        sellerName: "Loja Trade",
        nifMasked: "***1234",
        scopes: ["read", "publish"],
      },
    });
    expect(JSON.stringify(body)).not.toContain("mc_fake_token");
    expect(body.status).not.toHaveProperty("tradeTokenEncrypted");
    expect(prisma.row.tradeTokenEncrypted).toBeTruthy();
    expect(prisma.row.tradeTokenEncrypted).not.toContain("mc_fake_token");
    expect(decryptSecret(prisma.row.tradeTokenEncrypted ?? "")).toBe(
      "mc_fake_token"
    );
  });

  it("reports expired or refused device codes as expired", async () => {
    const app = buildApp(fakePrisma());

    mockDeviceCode();
    await startPairing(app);
    fetchMock.mockReturnValueOnce(tradeError("expired_token"));
    const res = await pollPairing(app);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ state: "expired" });
  });

  it("keeps connect and disconnect behind settings:edit while status stays readable", async () => {
    const prisma = fakePrisma();
    const app = buildApp(prisma, false);

    const start = await app.inject({
      method: "POST",
      url: "/api/settings/trade/connect/start",
    });
    const disconnect = await app.inject({
      method: "DELETE",
      url: "/api/settings/trade",
    });
    const status = await app.inject({
      method: "GET",
      url: "/api/settings/trade",
    });

    expect(start.statusCode).toBe(403);
    expect(disconnect.statusCode).toBe(403);
    expect(status.statusCode).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails clearly when the Trade is down", async () => {
    fetchMock.mockRejectedValueOnce(new Error("down"));
    const app = buildApp(fakePrisma());

    const res = await app.inject({
      method: "POST",
      url: "/api/settings/trade/connect/start",
    });

    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe("TRADE_UNREACHABLE");
  });
});

describe("Trade — disconnect", () => {
  it("expires unused pairing codes on disconnect", async () => {
    const app = buildApp(fakePrisma());
    mockDeviceCode();
    expect((await startPairing(app)).statusCode).toBe(200);

    const disconnect = await app.inject({
      method: "DELETE",
      url: "/api/settings/trade",
    });

    expect(disconnect.statusCode).toBe(200);
    expect((await pollPairing(app)).json()).toEqual({ state: "expired" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not persist a token when disconnect completes during an approved poll", async () => {
    const prisma = fakePrisma();
    const app = buildApp(prisma);
    const account = deferred<Response>();
    const accountRequested = deferred<void>();
    mockDeviceCode();
    await startPairing(app);
    fetchMock
      .mockReturnValueOnce(
        jsonResponse({
          token: "mc_fake_token",
          scopes: ["read"],
          clientId: "client-1",
        })
      )
      .mockImplementationOnce(() => {
        accountRequested.resolve();
        return account.promise;
      });

    const poll = pollPairing(app);
    await accountRequested.promise;
    const disconnect = await app.inject({
      method: "DELETE",
      url: "/api/settings/trade",
    });
    account.resolve(Response.json({ name: "Loja Trade" }));

    expect(disconnect.statusCode).toBe(200);
    expect((await poll).json()).toEqual({ state: "expired" });
    expect(prisma.row.tradeTokenEncrypted).toBeNull();
  });

  it("revokes remotely when the API accepts it and always clears local state", async () => {
    fetchMock.mockReturnValueOnce(jsonResponse({ ok: true }));
    const prisma = fakePrisma({
      tradeClientId: "client-1",
      tradeConnectedAt: new Date("2026-01-02T10:00:00Z"),
      tradeNifLast4: "1234",
      tradeScopes: ["read", "publish"],
      tradeSellerName: "Loja Trade",
      tradeTokenEncrypted: encryptSecret("mc_fake_token"),
    });
    const app = buildApp(prisma);

    const res = await app.inject({
      method: "DELETE",
      url: "/api/settings/trade",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, remoteRevoked: true });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://trade.oficinaos.app/api/v1/me/clients/client-1");
    expect(init.method).toBe("DELETE");
    expect(init.headers.authorization).toBe("Bearer mc_fake_token");
    expect(prisma.row.tradeTokenEncrypted).toBeNull();
    expect(prisma.row.tradeClientId).toBeNull();
    expect(prisma.row.tradeSellerName).toBeNull();
  });

  it("clears local state even when the Trade API does not permit mc self-revocation", async () => {
    fetchMock.mockReturnValueOnce(tradeError("human_required", 403));
    const prisma = fakePrisma({
      tradeClientId: "client-1",
      tradeTokenEncrypted: encryptSecret("mc_fake_token"),
    });
    const app = buildApp(prisma);

    const res = await app.inject({
      method: "DELETE",
      url: "/api/settings/trade",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, remoteRevoked: false });
    expect(prisma.row.tradeTokenEncrypted).toBeNull();
  });

  it("status never exposes token material", async () => {
    const prisma = fakePrisma({
      tradeClientId: "client-1",
      tradeTokenEncrypted: encryptSecret("mc_fake_token"),
      tradeSellerName: "Loja Trade",
    });
    const app = buildApp(prisma);

    const res = await app.inject({ method: "GET", url: "/api/settings/trade" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      linked: true,
      sellerName: "Loja Trade",
    });
    expect(JSON.stringify(res.json())).not.toContain("mc_fake_token");
    expect(JSON.stringify(res.json())).not.toContain("tradeTokenEncrypted");
  });
});
