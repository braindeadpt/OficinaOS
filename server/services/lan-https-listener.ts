import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import type { FastifyInstance } from "fastify";
import { loadEnv } from "../config/env.js";
import { reconcileLanHttpsFirewall } from "./windows-lan-security.js";

/**
 * HTTPS LAN listener running beside the permanent HTTP listener. Fastify
 * stays single-instance: normal TLS requests are handed to app.routing;
 * WebSocket upgrades are forwarded as plaintext into the loopback HTTP
 * listener after TLS termination, preserving /ws without duplicating the app.
 *
 * Bun 1.4.4 does not implement node:https.Server#setSecureContext. The
 * public listener is therefore a plain TCP server whose accepted sockets are
 * wrapped in tls.TLSSocket with the *current* SecureContext. Replacing that
 * context affects only new handshakes — certificate rotation stays hot —
 * while clearLanHttpsCertificate destroys the active TLS sockets explicitly.
 */
let tcpServer: net.Server | null = null;
let parserServer: http.Server | null = null;
let registeredApp: FastifyInstance | null = null;
let listening = false;
let certificateLoaded = false;
let activeCertificateExpiresAt: Date | null = null;
let activeSecureContext: tls.SecureContext | null = null;
let activeMaterialMode: "cloud" | "manual" | null = null;
const activeTlsSockets = new Set<tls.TLSSocket>();

async function reconcileWindowsFirewall(enabled: boolean): Promise<void> {
  try {
    await reconcileLanHttpsFirewall(enabled, loadEnv().HTTPS_PORT);
  } catch (err) {
    registeredApp?.log.warn(
      { err, enabled },
      "lan-https windows firewall reconcile failed"
    );
  }
}

function syncWindowsFirewall(): void {
  reconcileWindowsFirewall(listening && certificateLoaded);
}

function loopbackHost(host: string): string {
  return host === "0.0.0.0" || host === "::" || host === ""
    ? "127.0.0.1"
    : host;
}

function proxyWebSocketUpgrade(
  req: http.IncomingMessage,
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

function acceptTlsConnection(
  raw: net.Socket,
  parser: http.Server,
  app: FastifyInstance
): void {
  const secureContext = activeSecureContext;
  if (!secureContext) {
    raw.destroy();
    return;
  }
  let tlsSocket: tls.TLSSocket;
  try {
    tlsSocket = new tls.TLSSocket(raw, {
      isServer: true,
      secureContext,
    } as tls.TLSSocketOptions);
  } catch (err) {
    app.log.debug({ err }, "lan-https TLS socket setup failed");
    raw.destroy();
    return;
  }
  activeTlsSockets.add(tlsSocket);
  tlsSocket.once("close", () => activeTlsSockets.delete(tlsSocket));
  tlsSocket.once("error", (err) => {
    app.log.debug({ err }, "lan-https client error");
  });
  // The HTTP parser only sees plaintext after TLSSocket performs the TLS
  // handshake; req.socket remains the TLS socket, so socket.encrypted is true.
  parser.emit("connection", tlsSocket);
}

export function registerLanHttpsApp(app: FastifyInstance): void {
  registeredApp = app;
}

export async function ensureLanHttpsListener(): Promise<boolean> {
  if (tcpServer) {
    return listening;
  }
  if (!registeredApp) {
    return false;
  }
  await startLanHttpsListener(registeredApp);
  return listening;
}

export async function startLanHttpsListener(
  app: FastifyInstance
): Promise<void> {
  if (tcpServer) {
    return;
  }
  registeredApp = app;
  const env = loadEnv();
  const parser = http.createServer((req, res) => {
    app.routing(req, res);
  });
  parser.requestTimeout = 30_000;
  parser.on("upgrade", (req, socket, head) => {
    if ((req.url ?? "").split("?", 1)[0] !== "/ws") {
      socket.destroy();
      return;
    }
    proxyWebSocketUpgrade(req, socket, head, app);
  });
  parser.on("clientError", (err, socket) => {
    app.log.debug({ err }, "lan-https client error");
    socket.destroy();
  });

  const listener = net.createServer((raw) => {
    acceptTlsConnection(raw, parser, app);
  });
  tcpServer = listener;
  parserServer = parser;
  listening = await new Promise<boolean>((resolve) => {
    const onListenError = (err: Error) => {
      app.log.warn(
        { err, port: env.HTTPS_PORT },
        "lan-https listener unavailable — HTTP fallback continues"
      );
      resolve(false);
    };
    listener.once("error", onListenError);
    listener.listen(env.HTTPS_PORT, env.HOST, () => {
      listener.removeListener("error", onListenError);
      listener.on("error", (err) => {
        app.log.warn({ err, port: env.HTTPS_PORT }, "lan-https listener error");
      });
      resolve(true);
    });
  });
  if (!listening && tcpServer === listener) {
    tcpServer = null;
    parserServer = null;
    // Um bind falhado já deixou o socket fechado; close() num server que
    // nunca chegou a listening atira ERR_SERVER_NOT_RUNNING no Node/Bun.
  }
}

export function updateLanHttpsCertificate(input: {
  cert: string;
  expiresAt?: Date | null;
  key: string;
  materialMode?: "cloud" | "manual";
}): boolean {
  if (!tcpServer) {
    return false;
  }
  activeSecureContext = tls.createSecureContext({
    cert: input.cert,
    key: input.key,
  });
  activeCertificateExpiresAt = input.expiresAt ?? null;
  activeMaterialMode = input.materialMode ?? null;
  certificateLoaded = true;
  syncWindowsFirewall();
  return true;
}

/** Retirar um certificado não exige reiniciar a porta: as sessões TLS ativas
 * são fechadas e as novas handshakes passam a não ter SecureContext. O HTTP
 * permanente nunca é tocado. */
export function clearLanHttpsCertificate(options?: {
  syncFirewall?: boolean;
}): void {
  certificateLoaded = false;
  activeCertificateExpiresAt = null;
  activeMaterialMode = null;
  activeSecureContext = null;
  for (const socket of activeTlsSockets) {
    socket.destroy();
  }
  activeTlsSockets.clear();
  if (options?.syncFirewall !== false) {
    syncWindowsFirewall();
  }
}

export function lanHttpsListenerMaterialMode(): "cloud" | "manual" | null {
  return certificateLoaded ? activeMaterialMode : null;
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

export async function stopLanHttpsListener(options?: {
  forgetApp?: boolean;
}): Promise<void> {
  const currentTcp = tcpServer;
  const currentParser = parserServer;
  tcpServer = null;
  parserServer = null;
  listening = false;
  clearLanHttpsCertificate({ syncFirewall: false });
  if (options?.forgetApp) {
    registeredApp = null;
  }
  if (!currentTcp) {
    await reconcileWindowsFirewall(false);
    return;
  }
  await new Promise<void>((resolve) => {
    currentTcp.close(() => resolve());
    for (const socket of activeTlsSockets) {
      socket.destroy();
    }
  });
  currentParser?.removeAllListeners();
  await reconcileWindowsFirewall(false);
}
