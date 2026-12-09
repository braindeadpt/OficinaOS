import type { PrismaClient } from "@generated/client";
import { Role } from "@shared/constants/roles";
import { ac, roles } from "@shared/permissions";
import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { fromNodeHeaders } from "better-auth/node";
import { admin, twoFactor, username } from "better-auth/plugins";
import {
  loadEnv,
  resolveLanHttpsPublicPort,
  resolveUrls,
} from "../config/env.js";
import { logger } from "../utils/logger.js";
import { isModuleEnabled } from "../utils/modules.js";
import { sendPasswordResetEmail } from "./email.js";
import { buildPasswordResetLink, localeFromRequest } from "./reset-link.js";

interface LanHttpsTrustRow {
  cloudEntitlements?: unknown;
  cloudSyncedAt?: Date | null;
  lanHttpsHostname?: string | null;
  lanHttpsManualHostname?: string | null;
  lanHttpsManualUpdatedAt?: Date | null;
}

const CLOUD_LAN_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.lan\.oficinaos\.app$/i;

/** As confianças Cloud e manual são independentes. O nome Pro só é confiável
 * com entitlement fresco; o nome manual só quando os metadados públicos já
 * voltaram a descrever esse par manual. Assim uma revogação Pro não deixa o
 * nome Cloud autorizado só por existir um certificado manual guardado. */
export function lanHttpsTrustedOrigin(
  row: LanHttpsTrustRow | null,
  publicPort: number | null
): string | null {
  const hostname = row?.lanHttpsHostname;
  if (!(hostname && publicPort)) {
    return null;
  }
  const cloudTrusted =
    isModuleEnabled(row, "lan-https") && CLOUD_LAN_HOSTNAME_RE.test(hostname);
  const manualTrusted = Boolean(
    row?.lanHttpsManualUpdatedAt &&
      row.lanHttpsManualHostname &&
      row.lanHttpsManualHostname === hostname
  );
  return cloudTrusted || manualTrusted
    ? new URL(`https://${hostname}:${publicPort}`).origin
    : null;
}

/**
 * Creates a Better Auth instance configured for OficinaOS.
 * Must be called after Prisma is initialized.
 */
export function createAuth(prisma: PrismaClient) {
  const env = loadEnv();
  const { appUrl, apiUrl, trustedOrigins, pageOrigins } = resolveUrls(env);
  // HTTPS on the public origin => Secure cookies; plain-HTTP LAN stays Lax.
  const isHttps = (env.APP_URL ?? apiUrl).startsWith("https://");

  return betterAuth({
    baseURL: apiUrl,
    basePath: "/api/auth",
    secret: env.BETTER_AUTH_SECRET,
    // O hostname LAN HTTPS é aleatório e específico de cada loja. Adicionar
    // um wildcard a todo o lan.oficinaos.app enfraquecia o CSRF/origin check:
    // qualquer outra loja Pro controlaria um subdomínio confiável. Por isso a
    // origem exata é lida da configuração local em cada pedido auth.
    trustedOrigins: async () => {
      const row = await prisma.shopSettings.findUnique({
        select: {
          cloudEntitlements: true,
          cloudSyncedAt: true,
          lanHttpsHostname: true,
          lanHttpsManualHostname: true,
          lanHttpsManualUpdatedAt: true,
        },
        where: { id: "default" },
      });
      const lanOrigin = lanHttpsTrustedOrigin(
        row,
        resolveLanHttpsPublicPort(env)
      );
      return lanOrigin ? [...trustedOrigins, lanOrigin] : trustedOrigins;
    },
    advanced: {
      // Cookie security follows the public origin's scheme instead of a
      // hardcoded value: HTTPS (public deploy, incl. Android Capacitor's
      // cross-site WebView) -> Secure + SameSite=None; plain-HTTP LAN ->
      // Lax without Secure so the browser actually stores the cookie.
      useSecureCookies: isHttps,
      defaultCookieAttributes: isHttps
        ? { sameSite: "none", secure: true, httpOnly: true }
        : { sameSite: "lax", httpOnly: true },
    },
    database: prismaAdapter(prisma, {
      provider: "postgresql",
    }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      // A password reset ends every other session — same semantics as the
      // admin-initiated reset in user.service.
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url }, request) => {
        try {
          const link = buildPasswordResetLink(url, appUrl, pageOrigins);
          await sendPasswordResetEmail(
            user.email,
            link,
            localeFromRequest(request)
          );
        } catch (error) {
          logger.error(
            { err: error },
            "[auth] Failed to send password reset email"
          );
          throw error;
        }
      },
      onPasswordReset: async ({ user }) => {
        try {
          await prisma.auditLog.create({
            data: {
              jobId: null,
              userId: user.id,
              action: "PASSWORD_RESET",
              toValue: `Password reset for ${user.email}`,
            },
          });
        } catch (error) {
          logger.error({ err: error }, "[auth] Failed to audit password reset");
        }
      },
    },
    session: {
      expiresIn: 604_800, // 7 days
      updateAge: 86_400, // 1 day rolling
      cookieCache: {
        enabled: false,
      },
    },
    user: {
      additionalFields: {
        role: {
          type: "string",
          required: true,
          defaultValue: Role.FRONT_DESK,
          input: false,
        },
        isActive: {
          type: "boolean",
          required: true,
          defaultValue: true,
          input: false,
        },
        mustChangePassword: {
          type: "boolean",
          required: true,
          defaultValue: false,
          input: false,
        },
        image: {
          type: "string",
          required: false,
          defaultValue: null,
          input: false,
        },
      },
    },
    plugins: [
      username({ maxUsernameLength: 50 }),
      admin({
        adminRoles: [Role.OWNER],
        ac,
        roles,
      }),
      // Optional TOTP second factor, managed by each user at /profile.
      twoFactor({ issuer: "OficinaOS" }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * Extracts session info from a Fastify request via Better Auth.
 * Returns null if no valid session, otherwise the user identity fields.
 */
export async function getSessionFromRequest(
  auth: Auth,
  request: { headers: Record<string, string | string[] | undefined> }
) {
  const headers = fromNodeHeaders(request.headers);
  const session = await auth.api.getSession({ headers });

  if (!(session?.user && session.session)) {
    return null;
  }

  return {
    id: session.user.id,
    name: (session.user.name as string) ?? "",
    username: session.user.username as string,
    email: session.user.email as string,
    role: session.user.role as string,
    isActive: session.user.isActive as boolean,
    mustChangePassword: session.user.mustChangePassword as boolean,
    twoFactorEnabled: session.user.twoFactorEnabled === true,
    sessionId: session.session.id,
  };
}
