import type { FastifyPluginAsync } from "fastify";
import { loadEnv, resolveUrls } from "../config/env.js";
import { getSessionFromRequest } from "../lib/auth.js";
import { DEMO_USERNAME, isDemoMode } from "../lib/demo.js";
import { isAccountLocked } from "../services/account-lockout.service.js";

interface WsClient {
  alive: boolean;
  role: string;
  sessionId: string;
  socket: import("ws").WebSocket;
  userId: string;
}

const connections = new Set<WsClient>();
const HEARTBEAT_MS = 30_000;
const TRAILING_SLASHES_RE = /\/+$/;
const trustedOrigins = new Set(
  resolveUrls(loadEnv()).trustedOrigins.map((o) =>
    o.replace(TRAILING_SLASHES_RE, "")
  )
);

/**
 * Cross-site WebSocket hijacking guard. On HTTPS deployments the session
 * cookie is SameSite=None, so any web page could open an authenticated
 * /ws — the Origin header must match a trusted origin.
 *
 * An omitted Origin is only allowed when the request carries no Cookie
 * header (non-browser tooling without session cookies). Browsers always
 * send Origin; a stolen cookie + a client that omits Origin must not pass.
 */
export function originAllowed(
  origin: string | undefined,
  requestHost?: string,
  hasCookieHeader = false
): boolean {
  if (!origin) {
    return !hasCookieHeader;
  }
  // Same-origin websocket: aceita o hostname LAN HTTPS exato mesmo antes de
  // qualquer configuração extra. Comparar com Host impede usar isto como um
  // wildcard CSRF — a origem tem de ser precisamente a página servida.
  if (requestHost) {
    try {
      if (new URL(origin).host === requestHost) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return trustedOrigins.has(origin.replace(TRAILING_SLASHES_RE, ""));
}

export function wsBroadcast(
  predicate: (client: WsClient) => boolean,
  payload: Record<string, unknown>
) {
  const data = JSON.stringify(payload);
  for (const client of connections) {
    if (predicate(client) && client.socket.readyState === 1) {
      client.socket.send(data);
    }
  }
}

// biome-ignore lint/suspicious/useAwait: FastifyPluginAsync requires async
export const websocketPlugin: FastifyPluginAsync = async (app) => {
  // Heartbeat + session revalidation. A client that signed out (or whose
  // session was revoked) must stop receiving broadcasts even if the socket
  // is still open — the session is only checked once at upgrade time.
  const sweepInterval = setInterval(async () => {
    let validSessions: Set<string>;
    try {
      const ids = [...connections].map((c) => c.sessionId);
      const rows = ids.length
        ? await app.prisma.session.findMany({
            where: {
              id: { in: ids },
              expiresAt: { gt: new Date() },
              // Same account checks as the HTTP preHandler: a deactivated,
              // locked or must-change-password account stops receiving
              // broadcasts even while its session row still exists.
              user: {
                isActive: true,
                mustChangePassword: false,
                OR: [
                  { lockedUntil: null },
                  { lockedUntil: { lt: new Date() } },
                  // The shared demo account is exempt from lockout at
                  // upgrade too — disconnecting it here would be the only
                  // place the exemption silently didn't hold.
                  ...(isDemoMode() ? [{ username: DEMO_USERNAME }] : []),
                ],
              },
            },
            select: { id: true },
          })
        : [];
      validSessions = new Set(rows.map((s) => s.id));
    } catch (err) {
      // DB hiccup: skip revocation checks this round, only ping below.
      app.log.warn({ err }, "WS session revalidation skipped");
      validSessions = new Set([...connections].map((c) => c.sessionId));
    }

    for (const client of connections) {
      if (!validSessions.has(client.sessionId)) {
        client.socket.close(4001, "Session expired");
        connections.delete(client);
        continue;
      }
      if (!client.alive) {
        client.socket.terminate();
        connections.delete(client);
        continue;
      }
      client.alive = false;
      client.socket.ping();
    }
  }, HEARTBEAT_MS);

  app.addHook("onClose", () => {
    clearInterval(sweepInterval);
    for (const client of connections) {
      client.socket.terminate();
    }
    connections.clear();
  });

  app.get("/ws", { websocket: true }, async (socket, req) => {
    const cookieHeader = req.headers.cookie;
    const hasCookie =
      typeof cookieHeader === "string" && cookieHeader.length > 0;
    if (!originAllowed(req.headers.origin, req.headers.host, hasCookie)) {
      app.log.warn({ origin: req.headers.origin }, "WS rejected — origin");
      socket.close(4003, "Forbidden origin");
      return;
    }
    const session = await getSessionFromRequest(app.auth, req);
    if (!session) {
      app.log.warn("WS connection rejected — invalid session");
      socket.close(4001, "Unauthorized");
      return;
    }
    // The upgrade check mirrors the HTTP preHandler, not just "has a
    // session": disabled / locked / must-change-password accounts must
    // not sit on the broadcast channel either.
    if (!session.isActive) {
      app.log.warn({ userId: session.id }, "WS rejected — account disabled");
      socket.close(4001, "Account disabled");
      return;
    }
    const lockoutUser = await app.prisma.user.findUnique({
      where: { id: session.id },
      select: { username: true, failedLoginAttempts: true, lockedUntil: true },
    });
    if (
      lockoutUser &&
      !(isDemoMode() && lockoutUser.username === DEMO_USERNAME) &&
      isAccountLocked(lockoutUser)
    ) {
      app.log.warn({ userId: session.id }, "WS rejected — account locked");
      socket.close(4001, "Account locked");
      return;
    }
    if (session.mustChangePassword) {
      app.log.warn(
        { userId: session.id },
        "WS rejected — password change required"
      );
      socket.close(4001, "Password change required");
      return;
    }

    const client: WsClient = {
      alive: true,
      role: session.role,
      sessionId: session.sessionId,
      socket: socket as import("ws").WebSocket,
      userId: session.id,
    };

    connections.add(client);
    app.log.info(
      { role: client.role, userId: client.userId },
      "WS client connected"
    );

    const ws = socket as import("ws").WebSocket;

    ws.on("pong", () => {
      client.alive = true;
    });

    ws.on("close", () => {
      connections.delete(client);
      app.log.info("WS client disconnected");
    });

    ws.on("message", (msg: Buffer) => {
      app.log.debug(`WS message: ${msg.toString()}`);
    });
  });
};
