const TEST_DB_PORT = "5434";

function normalizeHostname(hostname: string): string {
  let normalized = hostname.toLowerCase();
  if (normalized.startsWith("[")) {
    normalized = normalized.slice(1);
  }
  if (normalized.endsWith("]")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function isIpv4Loopback(hostname: string): boolean {
  const parts = hostname.split(".");
  if (parts.length !== 4 || parts[0] !== "127") {
    return false;
  }
  return parts.every((part) => {
    const digitsOnly =
      part.length > 0 &&
      part.length <= 3 &&
      [...part].every((char) => char >= "0" && char <= "9");
    return digitsOnly && Number(part) <= 255;
  });
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    isIpv4Loopback(normalized)
  );
}

function isTestDatabaseName(databaseName: string): boolean {
  return (
    databaseName.startsWith("test") ||
    databaseName.endsWith("_test") ||
    databaseName.includes("_it_")
  );
}

export function redactDatabaseUrl(databaseUrl: string): string {
  try {
    const url = new URL(databaseUrl);
    const auth = url.username
      ? `${url.username}${url.password ? ":***" : ""}@`
      : "";
    const query = new URLSearchParams(url.search);
    for (const key of [...query.keys()]) {
      if (key.toLowerCase().includes("password")) {
        query.set(key, "redacted");
      }
    }
    const serializedQuery = query.toString();
    return `${url.protocol}//${auth}${url.host}${url.pathname}${serializedQuery ? `?${serializedQuery}` : ""}`;
  } catch {
    return "<invalid DATABASE_URL>";
  }
}

export function assertTestDatabaseUrl(databaseUrl: string): void {
  let url: URL;
  let databaseName = "";
  try {
    url = new URL(databaseUrl);
    databaseName = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new Error(
      "Refusing to run tests: DATABASE_URL is not a valid PostgreSQL URL."
    );
  }

  const port = url.port || "5432";
  const reasons: string[] = [];

  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    reasons.push(`protocol "${url.protocol}" is not postgresql`);
  }
  if (!isLoopbackHost(url.hostname)) {
    reasons.push(`host "${url.hostname}" is not loopback`);
  }
  if (port !== TEST_DB_PORT) {
    reasons.push(`port "${port}" is not ${TEST_DB_PORT}`);
  }
  const targetOverrideKeys = new Set(
    [...url.searchParams.keys()].map((key) => key.toLowerCase())
  );
  for (const key of ["host", "port"]) {
    if (targetOverrideKeys.has(key)) {
      reasons.push(`query parameter "${key}" overrides the connection target`);
    }
  }
  if (!isTestDatabaseName(databaseName)) {
    reasons.push(
      `database "${databaseName || "(empty)"}" does not have a test name`
    );
  }

  if (reasons.length > 0) {
    throw new Error(
      "Refusing to run tests with DATABASE_URL " +
        `"${redactDatabaseUrl(databaseUrl)}": ${reasons.join("; ")}. Tests ` +
        "create and drop databases/roles and may only use the disposable " +
        `local PostgreSQL on port ${TEST_DB_PORT} with a test database name ` +
        "(starts with 'test', ends with '_test', or contains '_it_'). " +
        "Start it with `bun run test:db:up`."
    );
  }
}

export async function assertCiDatabaseReachable(
  databaseUrl: string
): Promise<void> {
  const { Client } = await import("pg");
  const probe = new Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5000,
  });
  try {
    await probe.connect();
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    const message = error instanceof Error ? error.message : String(error);
    const detail =
      [code, message].filter(Boolean).join(": ") || "unknown error";
    throw new Error(
      "Refusing to run tests in CI: the test PostgreSQL cluster is " +
        `unreachable (${detail}). Database-backed integration tests probe ` +
        "the cluster and skip when it is down; in CI that skip would hide " +
        "the failure, so the suite fails here instead. Check the PostgreSQL " +
        "service health in the workflow."
    );
  } finally {
    await probe.end().catch(() => {
      // best-effort cleanup
    });
  }
}
