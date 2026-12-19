import { describe, expect, it, vi } from "vitest";

const JOB_CODE_RE = /^REP-\d{4}-000042-[A-F0-9]{8}$/;
const ACCESS_CODE_RE = /^[a-f0-9]{32}$/;

describe("generateJobCode", () => {
  it("emits an 8-hex suffix (~32 bits) after year and sequence", async () => {
    const { generateJobCode } = await import("../job-code.js");
    const prisma = {
      $queryRaw: vi.fn().mockResolvedValue([{ lastSeq: 42 }]),
    };
    const { jobCode, accessCode } = await generateJobCode(prisma as never);
    expect(jobCode).toMatch(JOB_CODE_RE);
    expect(accessCode).toMatch(ACCESS_CODE_RE);
    expect(prisma.$queryRaw).toHaveBeenCalledOnce();
  });

  it("throws JOB_CODE_OVERFLOW when the year counter is exhausted", async () => {
    const { generateJobCode } = await import("../job-code.js");
    const prisma = {
      $queryRaw: vi.fn().mockResolvedValue([]),
    };
    await expect(generateJobCode(prisma as never)).rejects.toMatchObject({
      code: "JOB_CODE_OVERFLOW",
    });
  });
});
