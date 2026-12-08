import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { healthRoutes } from "../routes/health.js";

async function buildApp(trustProxy: boolean | string = false) {
  const app = Fastify({ logger: false, trustProxy });
  app.decorate("prisma", {
    $queryRaw: async () => [1],
  } as never);
  await app.register(healthRoutes);
  return app;
}

describe("health client IP", () => {
  it("reports the socket IP when no proxy is trusted", async () => {
    const app = await buildApp(false);
    const res = await app.inject({
      headers: { "x-forwarded-for": "198.51.100.7" },
      method: "GET",
      remoteAddress: "203.0.113.9",
      url: "/health",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().clientIp).toBe("203.0.113.9");
    await app.close();
  });

  it("reports the forwarded client IP through a configured proxy", async () => {
    const app = await buildApp("10.0.0.1");
    const res = await app.inject({
      headers: { "x-forwarded-for": "198.51.100.7" },
      method: "GET",
      remoteAddress: "10.0.0.1",
      url: "/health",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().clientIp).toBe("198.51.100.7");
    await app.close();
  });
});
