import "reflect-metadata";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
} from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import websocketPlugin from "@fastify/websocket";
import {
  SubjectAlternativeNameExtension,
  X509CertificateGenerator,
} from "@peculiar/x509";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { resetEnvForTests } from "../config/env.js";
import {
  lanHttpsListenerMaterialMode,
  lanHttpsListenerState,
  retireLanHttpsTlsMaterialMode,
  startLanHttpsListener,
  stopLanHttpsListener,
  updateLanHttpsCertificate,
} from "../services/lan-https-listener.js";
import { reconcileLanHttpsFirewall } from "../services/windows-lan-security.js";

vi.mock("../services/windows-lan-security.js", () => ({
  hardenWindowsLanHttpsDirectory: vi.fn().mockResolvedValue(undefined),
  reconcileLanHttpsFirewall: vi.fn().mockResolvedValue(undefined),
}));

const reconcileLanHttpsFirewallMock = vi.mocked(reconcileLanHttpsFirewall);

// A reconciliação da firewall Windows corre PowerShell real quando o serviço
// está instalado nesta máquina — é incidental ao comportamento TLS/WS que
// estes testes verificam e torna-os dependentes do estado do hospedeiro. A
// implementação da firewall continua coberta pelos testes estáticos dos
// scripts Windows.
vi.mock("../services/windows-lan-security.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../services/windows-lan-security.js")
  >()),
  reconcileLanHttpsFirewall: vi.fn(async () => undefined),
}));

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function makeCertificate(hostname: string): Promise<{
  cert: string;
  key: string;
}> {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keyObject = createPrivateKey(
    pair.privateKey.export({ format: "pem", type: "pkcs8" })
  );
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    keyObject.export({ format: "der", type: "pkcs8" }),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    createPublicKey(keyObject).export({ format: "jwk" }),
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"]
  );
  const cert = await X509CertificateGenerator.createSelfSigned({
    extensions: [
      new SubjectAlternativeNameExtension([{ type: "dns", value: hostname }]),
    ],
    keys: { privateKey, publicKey },
    name: `CN=${hostname}`,
    notAfter: new Date(Date.now() + 24 * 60 * 60 * 1000),
    notBefore: new Date(Date.now() - 1000),
    serialNumber: Math.floor(Math.random() * 1_000_000_000).toString(16),
    signingAlgorithm: { hash: { name: "SHA-256" }, name: "ECDSA" },
  });
  return {
    cert: cert.toString("pem"),
    key: keyObject.export({ format: "pem", type: "pkcs8" }).toString(),
  };
}

function httpsRequest(
  port: number,
  path: string,
  servername: string
): Promise<{ body: string; status: number }> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      {
        host: "127.0.0.1",
        port,
        rejectUnauthorized: false,
        servername,
      },
      () => {
        socket.write(
          `GET ${path} HTTP/1.1\r\nHost: ${servername}\r\nConnection: close\r\n\r\n`
        );
      }
    );
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("end", () => {
      const raw = Buffer.concat(chunks).toString();
      const [head, ...rest] = raw.split("\r\n\r\n");
      resolve({
        body: rest.join("\r\n\r\n"),
        status: Number(head?.split(" ")[1]),
      });
    });
    socket.once("error", reject);
  });
}

function peerCertificateSan(port: number, servername: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      {
        host: "127.0.0.1",
        port,
        rejectUnauthorized: false,
        servername,
      },
      () => {
        const certificate = socket.getPeerCertificate();
        socket.end();
        resolve(certificate.subjectaltname ?? "");
      }
    );
    socket.once("error", reject);
  });
}

afterEach(async () => {
  reconcileLanHttpsFirewallMock.mockReset();
  reconcileLanHttpsFirewallMock.mockResolvedValue(undefined);
  await stopLanHttpsListener();
  process.env.HTTPS_PORT = "4443";
  process.env.HOST = "127.0.0.1";
  process.env.PORT = "4000";
  resetEnvForTests();
});

describe("listener HTTPS LAN", () => {
  it("troca o certificado em hot reload sem reiniciar o servidor", async () => {
    const port = await freePort();
    process.env.HTTPS_PORT = String(port);
    process.env.HOST = "127.0.0.1";
    resetEnvForTests();

    const app = Fastify({ logger: false });
    app.get("/api/health", async () => ({ ok: true }));
    await startLanHttpsListener(app);
    expect(lanHttpsListenerState().listening).toBe(true);

    const first = await makeCertificate("one.test.local");
    const second = await makeCertificate("two.test.local");
    expect(
      updateLanHttpsCertificate({
        cert: first.cert,
        expiresAt: new Date(Date.now() + 60_000),
        key: first.key,
        materialMode: "manual",
      })
    ).toBe(true);
    expect(lanHttpsListenerMaterialMode()).toBe("manual");
    await expect(peerCertificateSan(port, "one.test.local")).resolves.toContain(
      "DNS:one.test.local"
    );

    expect(
      updateLanHttpsCertificate({
        cert: second.cert,
        expiresAt: new Date(Date.now() + 60_000),
        key: second.key,
        materialMode: "cloud",
      })
    ).toBe(true);
    expect(lanHttpsListenerMaterialMode()).toBe("cloud");
    await expect(peerCertificateSan(port, "two.test.local")).resolves.toContain(
      "DNS:two.test.local"
    );
    expect(lanHttpsListenerState().certificateLoaded).toBe(true);
  });

  it("preserva a resposta HTTPS que pediu o stop do listener", async () => {
    const port = await freePort();
    process.env.HTTPS_PORT = String(port);
    process.env.HOST = "127.0.0.1";
    resetEnvForTests();

    const app = Fastify({ logger: false });
    app.get("/api/stop", async () => {
      await stopLanHttpsListener();
      return { ok: true };
    });
    await app.ready();
    await startLanHttpsListener(app);
    const material = await makeCertificate("stop.test.local");
    expect(
      updateLanHttpsCertificate({
        cert: material.cert,
        expiresAt: new Date(Date.now() + 60_000),
        key: material.key,
        materialMode: "cloud",
      })
    ).toBe(true);

    const response = await httpsRequest(port, "/api/stop", "stop.test.local");

    expect(response.status).toBe(200);
    expect(response.body).toContain('"ok":true');
    expect(lanHttpsListenerState().listening).toBe(false);
  });

  it("preserva a resposta com limpeza da firewall superior a 5 s", async () => {
    const port = await freePort();
    process.env.HTTPS_PORT = String(port);
    process.env.HOST = "127.0.0.1";
    resetEnvForTests();

    const events: string[] = [];
    let firewallCleanup = Promise.resolve();
    reconcileLanHttpsFirewallMock.mockImplementation((enabled) => {
      if (enabled) {
        return Promise.resolve();
      }
      firewallCleanup = new Promise<void>((resolve) => {
        setTimeout(() => {
          events.push("firewall");
          resolve();
        }, 5200);
      });
      return firewallCleanup;
    });

    const app = Fastify({ logger: false });
    app.get("/api/stop", async () => {
      await stopLanHttpsListener();
      return { ok: true };
    });
    await app.ready();
    await startLanHttpsListener(app);
    const material = await makeCertificate("slow-stop.test.local");
    expect(
      updateLanHttpsCertificate({
        cert: material.cert,
        expiresAt: new Date(Date.now() + 60_000),
        key: material.key,
        materialMode: "manual",
      })
    ).toBe(true);

    const response = await httpsRequest(
      port,
      "/api/stop",
      "slow-stop.test.local"
    ).then((result) => {
      events.push("response");
      return result;
    });

    expect(response.status).toBe(200);
    expect(response.body).toContain('"ok":true');
    expect(events).toEqual(["response"]);
    expect(reconcileLanHttpsFirewallMock).toHaveBeenCalledWith(false, port);

    await firewallCleanup;
    expect(events).toEqual(["response", "firewall"]);
  }, 10_000);

  it("pode aguardar a limpeza da firewall no shutdown", async () => {
    const port = await freePort();
    process.env.HTTPS_PORT = String(port);
    process.env.HOST = "127.0.0.1";
    resetEnvForTests();

    let finishFirewall!: () => void;
    const firewallCleanup = new Promise<void>((resolve) => {
      finishFirewall = resolve;
    });
    reconcileLanHttpsFirewallMock.mockImplementation((enabled) =>
      enabled ? Promise.resolve() : firewallCleanup
    );

    const app = Fastify({ logger: false });
    await startLanHttpsListener(app);

    let settled = false;
    const stopping = stopLanHttpsListener({ waitForFirewall: true }).then(
      () => {
        settled = true;
      }
    );
    await Promise.resolve();
    expect(settled).toBe(false);

    finishFirewall();
    await stopping;
    expect(settled).toBe(true);
  });

  it("reforma só as sessões aceites com o material Cloud", async () => {
    const port = await freePort();
    process.env.HTTPS_PORT = String(port);
    process.env.HOST = "127.0.0.1";
    resetEnvForTests();

    let releaseHold!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const app = Fastify({ logger: false });
    app.get("/api/hold", async () => {
      markStarted();
      await new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
      return { ok: true };
    });
    await app.ready();
    await startLanHttpsListener(app);
    const material = await makeCertificate("cloud.test.local");
    expect(
      updateLanHttpsCertificate({
        cert: material.cert,
        expiresAt: new Date(Date.now() + 60_000),
        key: material.key,
        materialMode: "cloud",
      })
    ).toBe(true);

    const pending = httpsRequest(port, "/api/hold", "cloud.test.local");
    await started;
    retireLanHttpsTlsMaterialMode("manual");
    retireLanHttpsTlsMaterialMode("cloud");
    releaseHold();

    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.body).toContain('"ok":true');
  });

  it("encaminha upgrades /ws do TLS para o listener HTTP interno", async () => {
    const httpPort = await freePort();
    const httpsPort = await freePort();
    process.env.PORT = String(httpPort);
    process.env.HTTPS_PORT = String(httpsPort);
    process.env.HOST = "127.0.0.1";
    resetEnvForTests();

    const app = Fastify({ logger: false });
    await app.register(websocketPlugin);
    app.get("/ws", { websocket: true }, (socket) => {
      socket.on("message", (message) => {
        socket.send(`echo:${String(message)}`);
      });
    });
    await app.listen({ host: "127.0.0.1", port: httpPort });
    try {
      await startLanHttpsListener(app);
      const material = await makeCertificate("ws.test.local");
      expect(
        updateLanHttpsCertificate({
          cert: material.cert,
          expiresAt: new Date(Date.now() + 60_000),
          key: material.key,
          materialMode: "manual",
        })
      ).toBe(true);

      const reply = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(`wss://127.0.0.1:${httpsPort}/ws`, {
          rejectUnauthorized: false,
        });
        const timer = setTimeout(() => {
          ws.terminate();
          reject(new Error("websocket timeout"));
        }, 3000);
        ws.once("open", () => ws.send("ping"));
        ws.once("message", (message) => {
          clearTimeout(timer);
          ws.close();
          resolve(String(message));
        });
        ws.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      expect(reply).toBe("echo:ping");
    } finally {
      await app.close();
    }
  });
});
