import type { IncomingMessage } from "node:http";
import https from "node:https";
import net from "node:net";
import type { FastifyInstance } from "fastify";
import { loadEnv } from "../config/env.js";
import { getAppInstance } from "../jobs/app-registry.js";

/**
 * HTTPS LAN listener running beside the permanent HTTP listener. Fastify
 * stays single-instance: normal TLS requests are handed to app.routing;
 * WebSocket upgrades are forwarded as plaintext into the loopback HTTP
 * listener after TLS termination, preserving /ws without duplicating the app.
 */
let server: https.Server | null = null;
let listening = false;
let certificateLoaded = false;
let activeCertificateExpiresAt: Date | null = null;

function loopbackHost(host: string): string {
  return host === "0.0.0.0" || host === "::" || host === ""
    ? "127.0.0.1"
    : host;
}

function proxyWebSocketUpgrade(
  req: IncomingMessage,
  socket: import("node:stream").Duplex,
  head: Buffer,
  app: FastifyInstance
): void {
  const env = loadEnv();
  const upstream = net.connect({
    host: loopbackHost(env.HOST),
    port: env.PORT,
  });
  upstream.once("connect", () => {
    const lines = [
      `${req.method ?? "GET"} ${req.url ?? "/"} HTTP/${req.httpVersion}`,
    ];
    const raw = req.rawHeaders.length
      ? req.rawHeaders
      : Object.entries(req.headers).flatMap(([key, value]) => {
          if (Array.isArray(value)) {
            return value.flatMap((entry) => [key, entry]);
          }
          return value ? [key, value] : [];
        });
    for (let i = 0; i + 1 < raw.length; i += 2) {
      lines.push(`${raw[i]}: ${raw[i + 1]}`);
    }
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length > 0) {
      upstream.write(head);
    }
    socket.pipe(upstream).pipe(socket);
  });
  upstream.once("error", () => socket.destroy());
  socket.once("error", () => upstream.destroy());
  socket.once("close", () => upstream.destroy());
  app.log.debug("lan-https websocket proxied to the HTTP listener");
}

export async function startLanHttpsListener(
  app: FastifyInstance
): Promise<void> {
  if (server) {
    return;
  }
  const env = loadEnv();
  const tlsServer = https.createServer({}, (req, res) => {
    app.routing(req, res);
  });
  tlsServer.on("upgrade", (req, socket, head) => {
    if ((req.url ?? "").split("?", 1)[0] !== "/ws") {
      socket.destroy();
      return;
    }
    proxyWebSocketUpgrade(req, socket, head, app);
  });
  tlsServer.on("clientError", (err, socket) => {
    app.log.debug({ err }, "lan-https client error");
    socket.destroy();
  });
  server = tlsServer;
  listening = await new Promise<boolean>((resolve) => {
    tlsServer.once("error", (err) => {
      app.log.warn(
        { err, port: env.HTTPS_PORT },
        "lan-https listener unavailable — HTTP fallback continues"
      );
      resolve(false);
    });
    tlsServer.listen(env.HTTPS_PORT, env.HOST, () => resolve(true));
  });
  if (!listening && server === tlsServer) {
    server = null;
    tlsServer.close();
  }
}

export function updateLanHttpsCertificate(input: {
  cert: string;
  expiresAt?: Date | null;
  key: string;
}): boolean {
  if (!server) {
    return false;
  }
  server.setSecureContext({ cert: input.cert, key: input.key });
  activeCertificateExpiresAt = input.expiresAt ?? null;
  certificateLoaded = true;
  return true;
}

/** Node TLS não tem unsetSecureContext: para retirar mesmo um certificado
 * inválido/apagado reiniciamos só o listener 4443. O HTTP nunca é tocado. */
export function clearLanHttpsCertificate(): void {
  const hadCertificate = certificateLoaded;
  certificateLoaded = false;
  activeCertificateExpiresAt = null;
  if (!(server && hadCertificate)) {
    return;
  }
  const current = server;
  server = null;
  listening = false;
  const app = getAppInstance();
  current.close(() => {
    if (app) {
      startLanHttpsListener(app).catch((err) =>
        app.log.warn({ err }, "lan-https listener restart failed")
      );
    }
  });
  current.closeAllConnections?.();
}

export function lanHttpsListenerState(): {
  certificateExpiresAt: string | null;
  certificateLoaded: boolean;
  listening: boolean;
  port: number;
} {
  return {
    certificateExpiresAt: activeCertificateExpiresAt?.toISOString() ?? null,
    certificateLoaded,
    listening,
    port: loadEnv().HTTPS_PORT,
  };
}

export async function stopLanHttpsListener(): Promise<void> {
  if (!server) {
    return;
  }
  const current = server;
  server = null;
  listening = false;
  certificateLoaded = false;
  await new Promise<void>((resolve) => {
    current.close(() => resolve());
    current.closeAllConnections?.();
  });
}
