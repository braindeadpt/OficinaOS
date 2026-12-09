import type { PrismaClient } from "@generated/client";
import { AppError, isAppError } from "@shared/errors/app-error.js";
import { fromNodeHeaders } from "better-auth/node";
import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import type { Auth } from "../lib/auth.js";
import { createAuth, getSessionFromRequest } from "../lib/auth.js";
import {
  DEMO_USERNAME,
  isDemoMode,
  normalizedRequestPath,
} from "../lib/demo.js";
import { isEmailConfigured } from "../lib/email.js";
import {
  incrementFailedAttempt,
  isAccountLocked,
  resetFailedAttempts,
} from "../services/account-lockout.service.js";
import { logger } from "../utils/logger.js";

async function auditSignInUser(
  prisma: PrismaClient,
  user: { id: string; username?: string | null; email?: string | null }
): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        jobId: null,
        userId: user.id,
        action: "USER_SIGN_IN",
        toValue: `Sign-in for ${user.username ?? user.email}`,
      },
    });
    await resetFailedAttempts(prisma, user.id);
  } catch (error) {
    logger.warn({ err: error }, "Audit sign-in failure");
  }
}

async function auditSignIn(
  auth: Auth,
  headers: Headers,
  prisma: PrismaClient
): Promise<void> {
  try {
    const session = await auth.api.getSession({ headers });
    if (session?.user) {
      await auditSignInUser(prisma, session.user);
    }
  } catch (error) {
    logger.warn({ err: error }, "Audit sign-in failure");
  }
}

function extractBody(method: string, body: unknown): string | undefined {
  const isMutation =
    method === "POST" || method === "PUT" || method === "PATCH";
  return isMutation && body ? JSON.stringify(body) : undefined;
}

function sanitizeSignInResponse(
  text: string,
  method: string,
  pathname: string
): string {
  if (!text || method !== "POST" || !pathname.includes("sign-in")) {
    return text;
  }
  try {
    const json = JSON.parse(text);
    if (json.user) {
      const { image: _image, ...userWithoutImage } = json.user;
      json.user = userWithoutImage;
    }
    return JSON.stringify(json);
  } catch {
    return text;
  }
}

export async function handleFailedSignIn(
  prisma: PrismaClient,
  request: { method: string; body: unknown }
): Promise<void> {
  try {
    const raw =
      typeof request.body === "object" && request.body !== null
        ? (request.body as Record<string, unknown>)
        : {};
    const identifier = raw.username ?? raw.email;
    if (typeof identifier !== "string") {
      return;
    }
    // better-auth normalizes the sign-in identifier to lowercase —
    // "Admin" authenticates as "admin", so lockout tracking must
    // key on the same normalized form or each casing variant gets
    // a fresh failure budget.
    const normalized = identifier.toLowerCase().trim();
    const user = await prisma.user.findFirst({
      where: { OR: [{ username: normalized }, { email: normalized }] },
      select: { id: true, username: true },
    });
    // The shared demo account is exempt — failures against it are never
    // counted, so nobody can lock the demo out for every other visitor.
    if (user && !(isDemoMode() && user.username === DEMO_USERNAME)) {
      await incrementFailedAttempt(prisma, user.id);
    }
  } catch (error) {
    logger.warn({ err: error }, "Failed sign-in lockout tracking error");
  }
}

// The response carries the fresh session as a signed cookie
// (`better-auth.session_token=<token>.<signature>`); the stored
// Session.token is the part before the signature. In HTTPS deployments
// Better Auth emits it with the `__Secure-` prefix — this fork relaxes
// that for trusted-LAN HTTP, but a deployment that keeps HTTPS must not
// silently lose the server-side revoke of the other sessions.
const SESSION_TOKEN_COOKIE =
  /^(?:__Secure-)?better-auth\.session_token=([^;]+)/;

export function sessionTokenFromCookies(
  response: Response
): string | undefined {
  for (const cookie of response.headers.getSetCookie()) {
    const match = SESSION_TOKEN_COOKIE.exec(cookie);
    if (match?.[1]) {
      const value = decodeURIComponent(match[1]);
      const dot = value.lastIndexOf(".");
      return dot > 0 ? value.slice(0, dot) : value;
    }
  }
}

async function auditTwoFactorVerify(
  auth: Auth,
  headers: Headers,
  prisma: PrismaClient,
  pathname: string,
  response: Response
): Promise<void> {
  // A 2FA verify completes the pending sign-in: the credential POST
  // was answered with twoFactorRedirect and no session, so it never
  // hit the sign-in audit branch. The new session only exists on the
  // response — read the user from the body, but only when the request
  // itself carried no session (verifying from the profile to enable
  // 2FA is not a sign-in).
  const hasSession = await auth.api.getSession({ headers });
  if (!hasSession?.user) {
    const data = (await response
      .clone()
      .json()
      .catch(() => null)) as {
      user?: { id: string; username?: string; email?: string };
    } | null;
    if (data?.user) {
      await auditSignInUser(prisma, data.user);
    }
    return;
  }
  if (pathname === "/api/auth/two-factor/verify-totp") {
    // 2FA was just enabled from the profile: every other session must
    // die server-side — relying on the client's revoke call would leave
    // a stolen session alive if that request never lands.
    const newToken = sessionTokenFromCookies(response);
    if (newToken) {
      try {
        await prisma.session.deleteMany({
          where: { userId: hasSession.user.id, token: { not: newToken } },
        });
      } catch (error) {
        logger.warn({ err: error }, "Revoke sessions on 2FA enable failed");
      }
    }
  }
}

function isSignInPost(method: string, pathname: string): boolean {
  return method === "POST" && pathname.includes("sign-in");
}

// Post-handler bookkeeping for the /api/auth/* proxy: sign-in audit,
// the completed-2FA audit (the session only exists on the response), and
// failed-sign-in lockout tracking.
async function auditAuthResponse(
  auth: Auth,
  headers: Headers,
  prisma: PrismaClient,
  request: { method: string; body: unknown },
  url: URL,
  response: Response
): Promise<void> {
  const pathname = url.pathname;
  if (response.status === 200 && isSignInPost(request.method, pathname)) {
    await auditSignIn(auth, headers, prisma);
  }

  if (
    response.status === 200 &&
    (pathname === "/api/auth/two-factor/verify-totp" ||
      pathname === "/api/auth/two-factor/verify-backup-code")
  ) {
    await auditTwoFactorVerify(auth, headers, prisma, pathname, response);
  }

  if (response.status !== 200 && isSignInPost(request.method, pathname)) {
    await handleFailedSignIn(prisma, request);
  }
}

// Better Auth serves the reset request under both names across versions.
const RESET_REQUEST_PATHS = new Set([
  "/api/auth/request-password-reset",
  "/api/auth/forget-password",
]);

async function forwardResponse(
  response: Response,
  reply: {
    header: (k: string, v: string) => void;
    send: (body: unknown) => void;
    status: (code: number) => { send: (body: unknown) => void };
  },
  method: string,
  pathname: string
): Promise<void> {
  reply.status(response.status);
  for (const [key, value] of response.headers.entries()) {
    if (key.toLowerCase() !== "content-length") {
      reply.header(key, value);
    }
  }
  const text = await response.text();
  const sanitized = sanitizeSignInResponse(text, method, pathname);
  reply.send(sanitized ?? null);
}

export async function checkSignInLockout(
  prisma: PrismaClient,
  request: { method: string; body: unknown }
): Promise<void> {
  if (request.method !== "POST") {
    return;
  }
  const reqBody =
    typeof request.body === "object" && request.body !== null
      ? (request.body as Record<string, unknown>)
      : {};
  const identifier = reqBody.username ?? reqBody.email;
  if (typeof identifier !== "string") {
    return;
  }
  // Same normalization as the sign-in path — a case variant must not
  // skip the lockout check.
  const normalized = identifier.toLowerCase().trim();
  const user = await prisma.user.findFirst({
    where: { OR: [{ username: normalized }, { email: normalized }] },
    select: { username: true, failedLoginAttempts: true, lockedUntil: true },
  });
  // Same demo exemption as the failure counter — the seeded demo account
  // must stay reachable even if a stale lock somehow made it into the row.
  if (isDemoMode() && user?.username === DEMO_USERNAME) {
    return;
  }
  if (user && isAccountLocked(user)) {
    throw new AppError("ACCOUNT_LOCKED");
  }
}

// biome-ignore lint/suspicious/useAwait: FastifyPluginAsync requires async
const authPlugin: FastifyPluginAsync = async (app) => {
  const prisma = app.prisma;
  const auth = createAuth(prisma);

  app.decorate("auth", auth);
  app.decorateRequest("user", null);

  // Anonymous capability probe for the login screen: the only truthful
  // answer is whether email delivery can work at all. It never reveals
  // user data — same flag for every caller.
  app.get(
    "/api/auth/recovery-options",
    {
      schema: {
        tags: ["auth"],
        summary: "Password recovery options",
      },
    },
    async () => ({ email: isEmailConfigured() })
  );

  app.all("/api/auth/*", async (request, reply) => {
    try {
      const scheme = (request.raw.socket as { encrypted?: boolean }).encrypted
        ? "https"
        : "http";
      const url = new URL(request.url, `${scheme}://${request.headers.host}`);
      // Without SMTP the request can only ever fail silently — Better Auth
      // still creates the token but sendEmail logs-and-drops. Answer
      // honestly with 503 (installation state, not user state) so the UI
      // can show the no-email recovery panel.
      if (
        request.method === "POST" &&
        RESET_REQUEST_PATHS.has(url.pathname) &&
        !isEmailConfigured()
      ) {
        throw new AppError("EMAIL_NOT_CONFIGURED");
      }
      const headers = fromNodeHeaders(request.headers);
      // O Request web não transporta o peer TCP. Como o Better Auth só lê
      // headers para rate limiting/sessões, substituímos qualquer XFF do
      // cliente pelo request.ip já resolvido pelo Fastify — socket em LAN
      // direta, ou a cadeia validada por TRUST_PROXY atrás de proxy.
      headers.set("x-forwarded-for", request.ip);
      const body = extractBody(request.method, request.body);

      const req = new Request(url.toString(), {
        method: request.method,
        headers,
        ...(body ? { body } : {}),
      });

      if (isSignInPost(request.method, url.pathname)) {
        await checkSignInLockout(prisma, request);
      }

      const response = await auth.handler(req);

      await auditAuthResponse(auth, headers, prisma, request, url, response);

      app.log.info(
        { status: response.status, path: url.pathname, method: request.method },
        "Better Auth handler response"
      );

      await forwardResponse(response, reply, request.method, url.pathname);
    } catch (err) {
      // AppErrors raised by our own guards (e.g. ACCOUNT_LOCKED from the
      // sign-in precheck) must surface intact — wrapping them as 500
      // would both hide the real status and mislead the client.
      if (isAppError(err)) {
        throw err;
      }
      app.log.error(err, "Better Auth handler error");
      throw new AppError("INTERNAL_ERROR");
    }
  });

  app.addHook("preHandler", async (request, _reply) => {
    // Path check on the normalized form: a %XX-encoded path
    // (/%61pi/...) must not slip past the session gate while the
    // router still resolves it to an /api handler.
    const pathname = normalizedRequestPath(
      request.routeOptions?.url,
      request.raw.url ?? request.url
    );

    if (
      pathname === "/health" ||
      pathname === "/api/csrf-token" ||
      pathname.startsWith("/api/auth") ||
      // Public demo entry — creates the session itself. Exact matches:
      // a prefix would also exempt any future /api/demo/* route we add.
      pathname === "/api/demo/login" ||
      pathname === "/api/demo/status" ||
      // First-run setup runs before any user exists; the route guards
      // itself (0 users + loopback or one-time token).
      pathname === "/api/setup" ||
      pathname === "/api/setup/status" ||
      pathname.startsWith("/api/jobs/lookup") ||
      pathname.startsWith("/api/public")
    ) {
      return;
    }

    if (!pathname.startsWith("/api")) {
      return;
    }

    const session = await getSessionFromRequest(auth, request);

    if (!session) {
      throw new AppError("UNAUTHORIZED");
    }

    if (!session.isActive) {
      throw new AppError("ACCOUNT_DISABLED");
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
      throw new AppError("ACCOUNT_LOCKED");
    }

    // The forced rotation must hold server-side too — a session with
    // mustChangePassword can otherwise call every API route directly
    // (the /api/auth/* endpoints it needs are exempted above).
    if (session.mustChangePassword) {
      throw new AppError("PASSWORD_CHANGE_REQUIRED");
    }

    request.user = session;
  });
};

export default fp(authPlugin);

declare module "fastify" {
  interface FastifyInstance {
    auth: Auth;
  }
  interface FastifyRequest {
    user: {
      id: string;
      name: string;
      username: string;
      email: string;
      role: string;
      isActive: boolean;
      mustChangePassword: boolean;
      twoFactorEnabled: boolean;
      sessionId: string;
    } | null;
  }
}
