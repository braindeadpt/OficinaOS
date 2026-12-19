import type { FastifyRequest } from "fastify";
import { demoRateLimitKey } from "../lib/demo.js";

export interface RateLimitConfig {
  keyGenerator?: (req: FastifyRequest) => string;
  max: number;
  timeWindow: string;
}

export interface RouteSecurityOverride {
  allowSensitiveKeys?: boolean;
  csrf?: boolean;
  rateLimit?: RateLimitConfig | false;
}

// Rate-limit keyed on the identifier the attacker is targeting (email/username)
// to prevent one IP from locking a NAT'd office out of sign-in, and to make
// credential-stuffing attacks wait per-account.
const signInKeyGenerator = (req: FastifyRequest): string => {
  const body = req.body as Record<string, unknown> | undefined;
  let identifier = "";
  if (typeof body?.email === "string") {
    identifier = body.email;
  } else if (typeof body?.username === "string") {
    identifier = body.username;
  }
  if (identifier) {
    return `signin:${identifier.toLowerCase().trim()}`;
  }
  return `signin:ip:${req.ip}`;
};

// Public customer tracking is unauthenticated, so it gets the strictest
// budget in the app and always keys on the caller's IP.
const lookupKeyGenerator = (req: FastifyRequest): string => req.ip;

// Demo login uses the shared demo key (see lib/demo.ts): CF-Connecting-IP
// when the peer is trusted (private/edge IP or the explicit env flag),
// else the socket IP — a spoofable header must never mint extra budget.
const demoLoginKeyGenerator = (req: FastifyRequest): string =>
  demoRateLimitKey(req);

// The global keyGenerator is per IP (see plugins/security.ts): staff on
// one shop LAN share a budget, which is intended — per-user keys would
// need request.user, which is not populated yet when rate limits run.
export const DEFAULT_SECURITY: RouteSecurityOverride = {
  rateLimit: { max: 300, timeWindow: "1 minute" },
  allowSensitiveKeys: false,
};

export const MUTATION_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

export function isMutation(method: string): boolean {
  return MUTATION_METHODS.has(method.toUpperCase());
}

export function matchRoute(
  url: string,
  rules: [string, RouteSecurityOverride][]
): RouteSecurityOverride | undefined {
  for (const [pattern, config] of rules) {
    if (routeMatchesPattern(url, pattern)) {
      return config;
    }
  }
  return;
}

/**
 * Resolves a route's effective security config: the central map supplies the
 * baseline, and a config declared on the route itself wins key by key.
 *
 * This is the step that used to discard route-level rate limits — the map was
 * spread last, so a route pinning a stricter budget silently inherited the
 * looser parent rule. Keeping it exported and tested is what makes that
 * regression visible.
 *
 * Security limits belong in `routeSecurity` so there is a single place to
 * audit; a route-level override is the more specific author intent.
 */
export function mergeRouteConfig(
  routeConfig: Record<string, unknown> | undefined,
  override: RouteSecurityOverride | undefined
): Record<string, unknown> {
  const merged: Record<string, unknown> = {
    ...DEFAULT_SECURITY,
    ...override,
  };

  // Handle rateLimit: false explicitly (disable rate limit for this route)
  if (override?.rateLimit === false) {
    merged.rateLimit = false;
  }

  return { ...merged, ...routeConfig };
}

function routeMatchesPattern(url: string, pattern: string): boolean {
  const urlSegments = url.split("/");
  const patternSegments = pattern.split("/");

  // URL must have at least as many segments as the pattern
  // (prefix match: /api/jobs matches /api/jobs/:id)
  if (urlSegments.length < patternSegments.length) {
    return false;
  }

  for (let i = 0; i < patternSegments.length; i++) {
    const patSeg = patternSegments[i];
    if (patSeg === "*") {
      continue;
    }
    if (patSeg.startsWith(":")) {
      continue;
    }
    if (urlSegments[i] !== patSeg) {
      return false;
    }
  }

  return true;
}

export const routeSecurity: [string, RouteSecurityOverride][] = [
  ["/health", { rateLimit: false, csrf: false }],
  // Public demo entry — anonymous, IP-keyed, tight budget.
  [
    "/api/demo/login",
    {
      rateLimit: {
        keyGenerator: demoLoginKeyGenerator,
        max: 20,
        timeWindow: "15 minutes",
      },
    },
  ],
  ["/api/demo/status", { csrf: false }],
  [
    "/api/csrf-token",
    { rateLimit: { max: 60, timeWindow: "1 minute" }, csrf: false },
  ],
  [
    "/api/auth/change-password",
    {
      rateLimit: { max: 5, timeWindow: "1 minute" },
      allowSensitiveKeys: true,
    },
  ],
  [
    "/api/auth/must-change-password",
    { rateLimit: { max: 20, timeWindow: "1 minute" }, csrf: false },
  ],
  [
    "/api/auth/sign-in/email",
    {
      csrf: false,
      allowSensitiveKeys: true,
      rateLimit: {
        max: 5,
        timeWindow: "5 minute",
        keyGenerator: signInKeyGenerator,
      },
    },
  ],
  [
    "/api/auth/sign-in/username",
    {
      csrf: false,
      allowSensitiveKeys: true,
      rateLimit: {
        max: 5,
        timeWindow: "5 minute",
        keyGenerator: signInKeyGenerator,
      },
    },
  ],
  // Password-recovery probe — anonymous GET returning a constant capability
  // flag ({email}). No user data, so the budget is looser than sign-in: the
  // SPA fetches it once per login page, but a reload must not 429.
  [
    "/api/auth/recovery-options",
    {
      csrf: false,
      rateLimit: {
        max: 30,
        timeWindow: "5 minute",
        keyGenerator: signInKeyGenerator,
      },
    },
  ],
  ["/api/auth/*", { csrf: false, allowSensitiveKeys: true }],
  // First-run setup — unauthenticated by nature (no user exists yet), so it
  // is keyed on IP with a small budget. allowSensitiveKeys: the body carries
  // the new owner's password. CSRF stays on (the SPA fetches a token first).
  [
    "/api/setup/status",
    {
      csrf: false,
      rateLimit: {
        keyGenerator: lookupKeyGenerator,
        max: 30,
        timeWindow: "1 minute",
      },
    },
  ],
  [
    "/api/setup",
    {
      allowSensitiveKeys: true,
      rateLimit: {
        keyGenerator: lookupKeyGenerator,
        max: 10,
        timeWindow: "15 minutes",
      },
    },
  ],
  [
    "/api/users/:id/reset-password",
    {
      rateLimit: { max: 10, timeWindow: "1 minute" },
      allowSensitiveKeys: true,
    },
  ],
  [
    "/api/users/:id/status",
    {
      rateLimit: { max: 30, timeWindow: "1 minute" },
      allowSensitiveKeys: true,
    },
  ],
  // No rateLimit here: the map matches by prefix and for every method, so
  // a write budget on "/api/users" would silently cap GETs too (list,
  // stats, sessions). The 10/min create-user limit lives on the POST /
  // route config in routes/users.ts; reset-password and :id/status keep
  // their own entries above.
  ["/api/users", { allowSensitiveKeys: true }],
  // More specific patterns must precede their parent, since the first match wins.
  [
    "/api/jobs/lookup",
    {
      rateLimit: {
        keyGenerator: lookupKeyGenerator,
        max: 10,
        timeWindow: "15 minutes",
      },
    },
  ],
  // Public digital receipt — same identity proof and budget as lookup.
  [
    "/api/jobs/lookup-receipt",
    {
      rateLimit: {
        keyGenerator: lookupKeyGenerator,
        max: 10,
        timeWindow: "15 minutes",
      },
    },
  ],
  // Public quote response shares the tracking identity proof, so it gets the
  // same strict IP budget as the lookup endpoint. csrf:false — anonymous
  // customers have no session/token pair to validate.
  [
    "/api/public/quote-respond",
    {
      csrf: false,
      rateLimit: {
        keyGenerator: lookupKeyGenerator,
        max: 10,
        timeWindow: "15 minutes",
      },
    },
  ],
  // Public pre-check intake — anonymous form submissions, so no CSRF token
  // exists and the budget is tighter than lookup: a real customer submits
  // once, a spammer submits a lot.
  [
    "/api/public/pre-check",
    {
      csrf: false,
      rateLimit: {
        keyGenerator: lookupKeyGenerator,
        max: 5,
        timeWindow: "15 minutes",
      },
    },
  ],
  // LAN access-info (mDNS/IPs for /help QR). Useful on the shop LAN, but
  // cheap recon from the public internet — tighter than the 300/min default.
  [
    "/api/public/access-info",
    {
      csrf: false,
      rateLimit: {
        keyGenerator: lookupKeyGenerator,
        max: 30,
        timeWindow: "1 minute",
      },
    },
  ],
  // Public remote signature (/sign/:token) — anonymous customer page; the
  // bearer token is the secret, the IP budget just caps probing/retries.
  [
    "/api/public/sign",
    {
      csrf: false,
      rateLimit: {
        keyGenerator: lookupKeyGenerator,
        max: 30,
        timeWindow: "15 minutes",
      },
    },
  ],
  // SMS inbound webhook — o gateway na LAN não tem sessão nem CSRF token.
  // Budget por IP: um cliente que mande 20 SMS/seg só precisa que cada um
  // chegue uma vez.
  [
    "/api/public/sms/inbound",
    {
      csrf: false,
      rateLimit: {
        keyGenerator: lookupKeyGenerator,
        max: 60,
        timeWindow: "1 minute",
      },
    },
  ],
  // Evolution inbound webhook — como o SMS: a Evolution não tem sessão
  // nem CSRF token; o segredo viaja no header x-oficinaos-webhook-token
  // (a variante legada /inbound/:token também cai neste prefixo).
  // Budget por IP idêntico.
  [
    "/api/public/whatsapp/evolution/inbound",
    {
      csrf: false,
      rateLimit: {
        keyGenerator: lookupKeyGenerator,
        max: 60,
        timeWindow: "1 minute",
      },
    },
  ],
  // Staff screens poll and refetch jobs constantly (lists, detail, status
  // changes, notes). Keyed per signed-in user, 300/min stays far above normal
  // use even for a busy counter, while still capping a runaway client.
  ["/api/jobs", { rateLimit: { max: 300, timeWindow: "1 minute" } }],
  // A streaming completion is by far the most expensive request the API serves.
  ["/api/ai/chat/stream", { rateLimit: { max: 10, timeWindow: "1 minute" } }],
  ["/api/ai", { rateLimit: { max: 30, timeWindow: "1 minute" } }],
  // Each report opens a public GitHub issue — keep the budget small.
  ["/api/feedback", { rateLimit: { max: 5, timeWindow: "15 minutes" } }],
  ["/api/*", {}],
];
