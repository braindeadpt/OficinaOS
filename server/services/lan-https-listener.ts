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
 * context affects only new handshakes — certificate rotation stays hot.
 * Sessions carry the material mode captured at their handshake, so a later
 * Cloud/manual transition can retire only that identity after any response
 * already in flight finishes.
 */
let tcpServer: net.Server | null = null;
let parserServer: http.Server | null = null;
let registeredApp: FastifyInstance | null = null;
let listening = false;
let certificateLoaded = false;
let activeCertificateExpiresAt: Date | null = null;
let activeSecureContext: tls.SecureContext | null = null;
let activeMaterialMode: "cloud" | "manual" | null = null;
interface ActiveTlsSocketMeta {
  materialMode: "cloud" | "manual" | null;
  pendingResponses: number;
  retireAfterResponse: boolean;
  retireTimer: NodeJS.Timeout | null;
  upgraded: boolean;
}

const activeTlsSockets = new Set<tls.TLSSocket>();
const tlsSocketMeta = new Map<tls.TLSSocket, ActiveTlsSocketMeta>();
// Respostas pequenas como unpair/remoção terminam em milissegundos; o limite
// existe para streams ou clientes pendurados não manterem uma identidade
// revogada aberta indefinidamente.
const RETIRE_RESPONSE_GRACE_MS = 5000;

function retireTlsSocketWhenDrained(socket: tls.TLSSocket): void {
  const meta = tlsSocketMeta.get(socket);
  if (!(meta && meta.pendingResponses > 0) || meta?.upgraded) {
    socket.destroy();
    return;
  }
  if (meta.retireAfterResponse) {
    return;
  }
  meta.retireAfterResponse = true;
  meta.retireTimer = setTimeout(() => {
    socket.destroy();
  }, RETIRE_RESPONSE_GRACE_MS);
  meta.retireTimer.unref();
}

function trackResponseLifecycle(
  socket: tls.TLSSocket,
  res: http.ServerResponse
): void {
  const meta = tlsSocketMeta.get(socket);
  if (!meta) {
    return;
  }
  meta.pendingResponses += 1;
  let settled = false;
  const settle = () => {
    if (settled) {
      return;
    }
    settled = true;
    meta.pendingResponses = Math.max(0, meta.pendingResponses - 1);
    if (meta.pendingResponses === 0 && meta.retireAfterResponse) {
      // `finish` já entregou a resposta ao kernel; end() fecha o TLS sem
      // transformar essa última resposta num reset. O temporizador continua
      // como limite se o cliente segurar o half-close.
      socket.end();
    }
  };
  res.once("finish", settle);
  res.once("close", settle);
}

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
  const materialMode = activeMaterialMode;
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
  tlsSocketMeta.set(tlsSocket, {
    materialMode,
    pendingResponses: 0,
    retireAfterResponse: false,
    retireTimer: null,
    upgraded: false,
  });
  tlsSocket.once("close", () => {
    const meta = tlsSocketMeta.get(tlsSocket);
    if (meta?.retireTimer) {
      clearTimeout(meta.retireTimer);
    }
    activeTlsSockets.delete(tlsSocket);
    tlsSocketMeta.delete(tlsSocket);
  });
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
    const socket = req.socket as tls.TLSSocket;
    if (tlsSocketMeta.get(socket)?.retireAfterResponse) {
      // Pipelining não pode reutilizar uma identidade já reformada: trabalho
      // novo é descartado e a ligação fecha quando a resposta anterior sair.
      return;
    }
    trackResponseLifecycle(socket, res);
    app.routing(req, res);
  });
  parser.requestTimeout = 30_000;
  parser.on("upgrade", (req, socket, head) => {
    if ((req.url ?? "").split("?", 1)[0] !== "/ws") {
      socket.destroy();
      return;
    }
    const meta = tlsSocketMeta.get(socket as tls.TLSSocket);
    if (meta) {
      meta.upgraded = true;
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
  materialMode: "cloud" | "manual";
}): boolean {
  if (!tcpServer) {
    return false;
  }
  const previousMaterialMode = activeMaterialMode;
  activeSecureContext = tls.createSecureContext({
    cert: input.cert,
    key: input.key,
  });
  activeCertificateExpiresAt = input.expiresAt ?? null;
  activeMaterialMode = input.materialMode;
  if (
    previousMaterialMode &&
    activeMaterialMode &&
    previousMaterialMode !== activeMaterialMode
  ) {
    retireLanHttpsTlsMaterialMode(previousMaterialMode);
  }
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
    retireTlsSocketWhenDrained(socket);
  }
  if (options?.syncFirewall !== false) {
    syncWindowsFirewall();
  }
}

export function retireLanHttpsTlsMaterialMode(mode: "cloud" | "manual"): void {
  for (const socket of activeTlsSockets) {
    if (tlsSocketMeta.get(socket)?.materialMode === mode) {
      retireTlsSocketWhenDrained(socket);
    }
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
  waitForFirewall?: boolean;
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
  if (currentTcp) {
    // close() deixa imediatamente de aceitar handshakes novos. Não se espera
    // pelo callback: as respostas já em curso terminam primeiro e fecham-se
    // graciosamente no listener de finish acima.
    currentTcp.close();
    currentParser?.removeAllListeners();
  }
  // A limpeza da firewall fica em segundo plano por omissão para que uma
  // reconciliação lenta não segure a resposta que pediu o stop. O shutdown
  // espera explicitamente para não sair antes da regra ser removida.
  const firewallReconcile = reconcileWindowsFirewall(false);
  if (options?.waitForFirewall) {
    await firewallReconcile;
  }
}
