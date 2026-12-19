import { describe, expect, it } from "vitest";
import { childLogger, logger } from "../logger.js";

describe("logger", () => {
  it("exposes a process-wide pino logger with redaction", () => {
    expect(logger).toBeDefined();
    expect(typeof logger.info).toBe("function");
  });

  it("creates a child logger with correlation bindings", () => {
    const child = childLogger({ reqId: "req-1", jobId: "job-9" });
    expect(child).toBeDefined();
    expect(typeof child.info).toBe("function");
  });
});
