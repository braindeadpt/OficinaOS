import { describe, expect, it } from "vitest";
import {
  assertTestDatabaseUrl,
  redactDatabaseUrl,
} from "../lib/test-database-guard.js";

function guardError(databaseUrl: string): string {
  try {
    assertTestDatabaseUrl(databaseUrl);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected the test database guard to reject the URL");
}

describe("test database guard", () => {
  it.each([
    "postgresql://test:test@localhost:5434/test",
    "postgresql://reparilo:reparilo_test@127.0.0.1:5434/reparilo_test",
    "postgresql://u:p@[::1]:5434/mcp_it_123",
  ])("accepts the disposable local test database: %s", (databaseUrl) => {
    expect(() => assertTestDatabaseUrl(databaseUrl)).not.toThrow();
  });

  it.each([
    [
      "postgresql://x:secret@localhost:5432/oficinaos_cloud",
      'port "5432" is not 5434',
    ],
    [
      "postgresql://x:secret@localhost:5433/reparilo",
      'port "5433" is not 5434',
    ],
    [
      "postgresql://x:secret@localhost:5434/reparilo",
      'database "reparilo" does not have a test name',
    ],
    [
      "postgresql://x:secret@db.internal:5434/test",
      'host "db.internal" is not loopback',
    ],
    [
      "postgresql://x:secret@127.evil.com:5434/test",
      'host "127.evil.com" is not loopback',
    ],
    [
      "postgresql://x:secret@localhost:5434/test?host=127.0.0.1",
      'query parameter "host" overrides the connection target',
    ],
    [
      "postgresql://x:secret@localhost:5434/test?port=5433",
      'query parameter "port" overrides the connection target',
    ],
  ])("rejects %s", (databaseUrl, reason) => {
    expect(guardError(databaseUrl)).toContain(reason);
  });

  it("includes the refused URL with the password redacted", () => {
    const message = guardError(
      "postgresql://x:secret@localhost:5432/oficinaos_cloud"
    );
    expect(message).toContain(
      "postgresql://x:***@localhost:5432/oficinaos_cloud"
    );
    expect(message).not.toContain("secret");
  });

  it("redacts only the password when rendering a URL", () => {
    expect(redactDatabaseUrl("postgresql://user:pw@localhost:5434/test")).toBe(
      "postgresql://user:***@localhost:5434/test"
    );
  });

  it("redacts password query parameters too", () => {
    expect(
      redactDatabaseUrl(
        "postgresql://localhost:5434/test?sslmode=require&password=secret"
      )
    ).toBe(
      "postgresql://localhost:5434/test?sslmode=require&password=redacted"
    );
  });
});
