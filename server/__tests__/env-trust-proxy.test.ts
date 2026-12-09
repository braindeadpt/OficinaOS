import { afterEach, describe, expect, it } from "vitest";
import { loadEnv, resetEnvForTests } from "../config/env.js";

const ORIGINAL = { ...process.env };

function restoreEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, ORIGINAL);
  resetEnvForTests();
}

function setBaseEnv() {
  process.env.DATABASE_URL = "postgresql://localhost:5432/test";
  process.env.BETTER_AUTH_SECRET = "test-secret-at-least-32-characters";
  process.env.AI_ENCRYPTION_KEY = "test-aes-key-at-least-32-characters";
}

afterEach(restoreEnv);

describe("TRUST_PROXY env parsing", () => {
  it("defaults to false and keeps explicit false off", () => {
    setBaseEnv();
    delete process.env.TRUST_PROXY;
    resetEnvForTests();
    expect(loadEnv().TRUST_PROXY).toBe(false);

    process.env.TRUST_PROXY = "false";
    resetEnvForTests();
    expect(loadEnv().TRUST_PROXY).toBe(false);
  });

  it("keeps legacy true for existing installations", () => {
    setBaseEnv();
    process.env.TRUST_PROXY = "true";
    resetEnvForTests();
    expect(loadEnv().TRUST_PROXY).toBe(true);
  });

  it("passes a configured proxy IP/CIDR list through to Fastify", () => {
    setBaseEnv();
    process.env.TRUST_PROXY = "10.0.0.2,172.18.0.0/16";
    resetEnvForTests();
    expect(loadEnv().TRUST_PROXY).toBe("10.0.0.2,172.18.0.0/16");
  });
});

describe("TRADE_API_URL validation", () => {
  it("accepts the HTTPS default and HTTP loopback for a simulated Trade", () => {
    setBaseEnv();
    delete process.env.TRADE_API_URL;
    resetEnvForTests();
    expect(loadEnv().TRADE_API_URL).toBe("https://trade.oficinaos.app");

    process.env.TRADE_API_URL = "http://localhost:4100";
    resetEnvForTests();
    expect(loadEnv().TRADE_API_URL).toBe("http://localhost:4100");
  });

  it("rejects HTTP beyond loopback", () => {
    setBaseEnv();
    process.env.TRADE_API_URL = "http://192.168.1.20:4100";
    resetEnvForTests();
    expect(() => loadEnv()).toThrow("TRADE_API_URL");
  });

  it("rejects non-HTTP(S) origins", () => {
    setBaseEnv();
    process.env.TRADE_API_URL = "ftp://localhost:4100";
    resetEnvForTests();
    expect(() => loadEnv()).toThrow("TRADE_API_URL");
  });
});
