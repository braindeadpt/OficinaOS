import pino from "pino";

/** Fields that must never land in logs (session cookies, tokens, passwords). */
const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "req.headers['x-setup-token']",
  "req.headers['x-oficinaos-webhook-token']",
  "*.password",
  "*.token",
  "*.accessToken",
  "*.refreshToken",
  "*.sessionToken",
  "*.secret",
];

/**
 * Process-wide logger. HTTP request logging stays on Fastify's own logger
 * (which already carries request ids from `server/index.ts`). Use
 * `logger.child({ reqId })` or `logger.child({ jobId, runId })` for
 * background work that needs correlation without replacing Fastify.
 */
export const logger = pino({
  name: "oficinaos",
  level: process.env.LOG_LEVEL ?? "info",
  redact: {
    paths: REDACT_PATHS,
    censor: "[Redacted]",
  },
});

export function childLogger(
  bindings: Record<string, string | number | boolean | undefined>
) {
  return logger.child(bindings);
}
