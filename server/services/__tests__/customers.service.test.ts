import type { PrismaClient } from "@generated/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { create, list, search, update } from "../customers.service";

function mockPrisma() {
  return {
    $queryRaw: vi.fn().mockResolvedValue([]),
    shopSettings: {
      findUnique: vi.fn().mockResolvedValue({ countryCode: "PT" }),
    },
    customer: {
      upsert: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      groupBy: vi.fn(),
    },
  } as unknown as PrismaClient;
}

describe("create", () => {
  let prisma: ReturnType<typeof mockPrisma>;

  beforeEach(() => {
    prisma = mockPrisma();
  });

  it("upserts customer by phone number", async () => {
    (prisma.customer.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      email: "test@example.com",
      id: "cust-1",
      name: "John Doe",
      phone: "+1234567890",
    });

    const result = await create(prisma, {
      email: "test@example.com",
      name: "John Doe",
      phone: "+1234567890",
    });

    expect(result).toHaveProperty("id", "cust-1");
    expect(prisma.customer.upsert).toHaveBeenCalled();
  });

  it("trims email and handles empty string as null", async () => {
    (prisma.customer.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      email: undefined,
      id: "cust-1",
      name: "Jane Doe",
      phone: "+0987654321",
    });

    await create(prisma, {
      email: "  ",
      name: "Jane Doe",
      phone: "+0987654321",
    });

    const upsertCall = (prisma.customer.upsert as ReturnType<typeof vi.fn>).mock
      .calls[0];
    expect(upsertCall[0].create.email).toBeNull();
  });

  it("refuses to create a customer with address or notes without personal-data permission", async () => {
    await expect(
      create(
        prisma,
        {
          address: "Rua Nova 1",
          name: "Jane Doe",
          notes: "Nota nova",
          phone: "+0987654321",
        },
        { canWritePersonalData: false }
      )
    ).rejects.toMatchObject({ code: "CUSTOMER_PERSONAL_FIELDS_FORBIDDEN" });
    expect(prisma.customer.upsert).not.toHaveBeenCalled();
  });

  it("creates address and notes when the actor has personal-data permission", async () => {
    (prisma.customer.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "cust-1",
    });

    await create(
      prisma,
      {
        address: "Rua Nova 1",
        name: "Jane Doe",
        notes: "Nota nova",
        phone: "+0987654321",
      },
      { canWritePersonalData: true }
    );

    const upsertCall = (prisma.customer.upsert as ReturnType<typeof vi.fn>).mock
      .calls[0][0];
    expect(upsertCall.create.address).toBe("Rua Nova 1");
    expect(upsertCall.create.notes).toBe("Nota nova");
  });

  it("rejects a phone that matches an existing customer in another format", async () => {
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "cust-9", name: "Maria Silva", phone: "912345678" },
    ]);

    await expect(
      create(prisma, { name: "Maria S.", phone: "912 345 678" })
    ).rejects.toMatchObject({
      code: "DUPLICATE_CUSTOMER_PHONE",
      status: 409,
      details: {
        existingCustomerId: "cust-9",
        existingCustomerName: "Maria Silva",
      },
    });
    expect(prisma.customer.upsert).not.toHaveBeenCalled();
  });

  it("looks the phone up by its normalized form", async () => {
    (prisma.customer.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "cust-1",
    });

    await create(prisma, { name: "Rui", phone: " 00351 912-345-678 " });

    const sqlValues = (
      prisma.$queryRaw as ReturnType<typeof vi.fn>
    ).mock.calls[0].slice(1);
    expect(sqlValues).toContain("+351912345678");
  });

  it("reuses the existing customer when useExisting is set, keeping its name", async () => {
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "cust-9", name: "Maria Silva", phone: "912345678" },
    ]);
    (prisma.customer.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "cust-9",
      name: "Maria Silva",
      phone: "912345678",
    });

    const result = await create(
      prisma,
      {
        name: "Maria S.",
        phone: "912 345 678",
        useExisting: true,
        whatsappConsent: true,
      },
      { canEditExisting: true }
    );

    expect(result).toHaveProperty("id", "cust-9");
    const call = (prisma.customer.upsert as ReturnType<typeof vi.fn>).mock
      .calls[0][0];
    expect(call.where).toEqual({ phone: "912345678" });
    expect(call.update).not.toHaveProperty("name");
    expect(call.update).toHaveProperty("whatsappConsent", true);
  });

  it("reuses an existing customer without edits when the caller cannot edit customers", async () => {
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "cust-9", name: "Maria Silva", phone: "912345678" },
    ]);
    (prisma.customer.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "cust-9",
      name: "Maria Silva",
      phone: "912345678",
    });

    await create(prisma, {
      address: "Rua Nova 1",
      email: "nova@example.com",
      name: "Maria S.",
      notes: "Nota nova",
      phone: "912 345 678",
      taxId: "123456789",
      useExisting: true,
      whatsappConsent: true,
    });

    const call = (prisma.customer.upsert as ReturnType<typeof vi.fn>).mock
      .calls[0][0];
    expect(call.update).toEqual({});
  });
});

describe("update", () => {
  let prisma: ReturnType<typeof mockPrisma>;

  beforeEach(() => {
    prisma = mockPrisma();
  });

  it("returns null when customer not found", async () => {
    (prisma.customer.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(
      null
    );

    const result = await update(prisma, "non-existent", { name: "New Name" });

    expect(result).toBeNull();
  });

  it("updates only provided fields", async () => {
    (prisma.customer.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "cust-1",
      name: "Old Name",
    });
    (prisma.customer.update as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "cust-1",
      name: "New Name",
    });

    await update(prisma, "cust-1", { name: "New Name" });

    const updateCall = (prisma.customer.update as ReturnType<typeof vi.fn>).mock
      .calls[0];
    expect(updateCall[0].data).toHaveProperty("name", "New Name");
    expect(updateCall[0].data).not.toHaveProperty("email");
    expect(updateCall[0].data).not.toHaveProperty("phone");
  });

  it("returns existing customer when no updates provided", async () => {
    const existingCustomer = {
      email: "test@test.com",
      id: "cust-1",
      name: "Same Name",
      phone: "+1234567890",
    };
    (prisma.customer.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(
      existingCustomer
    );

    const result = await update(prisma, "cust-1", {});

    expect(result).toEqual(existingCustomer);
    expect(prisma.customer.update).not.toHaveBeenCalled();
  });
});

describe("list", () => {
  let prisma: ReturnType<typeof mockPrisma>;

  beforeEach(() => {
    prisma = mockPrisma();
  });

  it("returns customers with pagination", async () => {
    const mockCustomers = [
      {
        _count: { jobs: 2 },
        email: "a@test.com",
        id: "1",
        name: "Alice",
        phone: "+111",
      },
      {
        _count: { jobs: 0 },
        email: "b@test.com",
        id: "2",
        name: "Bob",
        phone: "+222",
      },
    ];
    (prisma.customer.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      mockCustomers
    );
    (prisma.customer.count as ReturnType<typeof vi.fn>).mockResolvedValue(2);

    const result = await list(prisma, {
      cursor: undefined,
      limit: 10,
      search: undefined,
    });

    expect(result.customers).toHaveLength(2);
    expect(result.totalCount).toBe(2);
    expect(result.nextCursor).toBeNull();
  });

  it("does not serialize imported address and notes in list rows", async () => {
    (prisma.customer.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        _count: { jobs: 0 },
        address: "Rua Fictícia 1",
        email: null,
        id: "1",
        name: "Alice",
        notes: "Nota interna",
        phone: "+111",
      },
    ]);
    (prisma.customer.count as ReturnType<typeof vi.fn>).mockResolvedValue(1);

    const result = await list(prisma, {
      cursor: undefined,
      limit: 10,
      search: undefined,
    });

    expect(result.customers[0]).not.toHaveProperty("address");
    expect(result.customers[0]).not.toHaveProperty("notes");
  });

  it("searches by name or phone", async () => {
    (prisma.customer.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      []
    );
    (prisma.customer.count as ReturnType<typeof vi.fn>).mockResolvedValue(0);

    await list(prisma, {
      cursor: undefined,
      limit: 10,
      search: "Alice",
    });

    const findManyCall = (prisma.customer.findMany as ReturnType<typeof vi.fn>)
      .mock.calls[0];
    expect(findManyCall[0].where.OR).toBeDefined();
    expect(findManyCall[0].where.OR).toHaveLength(2);
  });

  it("filters by whatsappConsent true for GDPR campaign lists", async () => {
    (prisma.customer.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      []
    );
    (prisma.customer.count as ReturnType<typeof vi.fn>).mockResolvedValue(0);

    await list(prisma, {
      consent: "true",
      cursor: undefined,
      limit: 10,
      search: undefined,
    });

    const findManyCall = (prisma.customer.findMany as ReturnType<typeof vi.fn>)
      .mock.calls[0];
    expect(findManyCall[0].where.whatsappConsent).toBe(true);
  });

  it("filters by whatsappConsent false (includes never-asked customers)", async () => {
    (prisma.customer.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      []
    );
    (prisma.customer.count as ReturnType<typeof vi.fn>).mockResolvedValue(0);

    await list(prisma, {
      consent: "false",
      cursor: undefined,
      limit: 10,
      search: undefined,
    });

    const findManyCall = (prisma.customer.findMany as ReturnType<typeof vi.fn>)
      .mock.calls[0];
    expect(findManyCall[0].where.whatsappConsent).toBe(false);
  });

  it("returns global consent summary alongside the list", async () => {
    (prisma.customer.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      []
    );
    (prisma.customer.count as ReturnType<typeof vi.fn>).mockResolvedValue(0);
    (prisma.customer.groupBy as ReturnType<typeof vi.fn>).mockResolvedValue([
      { _count: { _all: 7 }, whatsappConsent: true },
      { _count: { _all: 13 }, whatsappConsent: false },
    ]);

    const result = await list(prisma, {
      cursor: undefined,
      limit: 10,
      search: undefined,
    });

    expect(result.consentSummary).toEqual({ optedIn: 7, optedOut: 13 });
    expect(prisma.customer.groupBy).toHaveBeenCalledWith({
      _count: { _all: true },
      by: ["whatsappConsent"],
    });
  });

  it("skips the consent summary when paginating with a cursor", async () => {
    (prisma.customer.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      []
    );

    const result = await list(prisma, {
      cursor: "cust-1",
      limit: 10,
      search: undefined,
    });

    expect(result.consentSummary).toEqual({ optedIn: 0, optedOut: 0 });
    expect(prisma.customer.groupBy).not.toHaveBeenCalled();
    expect(prisma.customer.count).not.toHaveBeenCalled();
  });

  it("does not filter by consent when unset", async () => {
    (prisma.customer.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      []
    );
    (prisma.customer.count as ReturnType<typeof vi.fn>).mockResolvedValue(0);

    await list(prisma, {
      cursor: undefined,
      limit: 10,
      search: undefined,
    });

    const findManyCall = (prisma.customer.findMany as ReturnType<typeof vi.fn>)
      .mock.calls[0];
    expect(findManyCall[0].where).not.toHaveProperty("whatsappConsent");
  });
});

describe("search", () => {
  let prisma: ReturnType<typeof mockPrisma>;

  beforeEach(() => {
    prisma = mockPrisma();
  });

  it.each([
    "912345678",
    "912 345 678",
    "+351 912 345 678",
    "00351912345678",
  ])("matches the same customer when the phone is typed as %s", async (q) => {
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "cust-7" },
    ]);
    (prisma.customer.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      []
    );

    await search(prisma, { limit: 10, q });

    const sqlCall = (prisma.$queryRaw as ReturnType<typeof vi.fn>).mock
      .calls[0];
    expect(sqlCall.slice(1)).toContain("912345678");
    const findManyCall = (prisma.customer.findMany as ReturnType<typeof vi.fn>)
      .mock.calls[0];
    expect(findManyCall[0].where.OR).toContainEqual({
      id: { in: ["cust-7"] },
    });
  });

  it("does not run the phone lookup for a name", async () => {
    (prisma.customer.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      []
    );

    await search(prisma, { limit: 10, q: "Maria 2" });

    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("searches by name or phone", async () => {
    const mockResults = [
      { email: "john@test.com", id: "1", name: "John", phone: "+1234567890" },
    ];
    (prisma.customer.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      mockResults
    );

    const result = await search(prisma, {
      limit: 10,
      q: "john",
    });

    expect(result).toHaveLength(1);
    expect(prisma.customer.findMany).toHaveBeenCalled();
  });

  it("uses phone startsWith for phone searches", async () => {
    (prisma.customer.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      []
    );

    await search(prisma, {
      limit: 10,
      q: "+123",
    });

    const findManyCall = (prisma.customer.findMany as ReturnType<typeof vi.fn>)
      .mock.calls[0];
    expect(findManyCall[0].where.OR[1]).toEqual({
      phone: { startsWith: "+123" },
    });
  });
});

describe("E.164 (issue #77)", () => {
  it("guarda números novos em E.164 com o indicativo da loja", async () => {
    const prisma = mockPrisma();
    (prisma.customer.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "cust-1",
      name: "Rui",
      phone: "+351912345678",
    });

    await create(prisma, { name: "Rui", phone: "912 345 678" });

    const upsertCall = (prisma.customer.upsert as ReturnType<typeof vi.fn>).mock
      .calls[0];
    expect(upsertCall[0].create.phone).toBe("+351912345678");
    // "+351 912 345 678" e "00351912345678" produzem o mesmo valor
    expect(
      (await import("@shared/utils/phone")).normalizePhoneE164(
        "+351 912 345 678",
        "351"
      )
    ).toBe("+351912345678");
    expect(
      (await import("@shared/utils/phone")).normalizePhoneE164(
        "00351912345678",
        "351"
      )
    ).toBe("+351912345678");
  });

  it("número estrangeiro fica intacto", async () => {
    const prisma = mockPrisma();
    (prisma.customer.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "cust-2",
      name: "Jo",
      phone: "+447700900123",
    });

    await create(prisma, { name: "Jo", phone: "+44 7700 900123" });

    const upsertCall = (prisma.customer.upsert as ReturnType<typeof vi.fn>).mock
      .calls[0];
    expect(upsertCall[0].create.phone).toBe("+447700900123");
  });

  it("a deduplicação procura já com a forma E.164", async () => {
    const prisma = mockPrisma();
    (prisma.customer.upsert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "cust-3",
    });

    await create(prisma, { name: "Rui", phone: "912345678" });

    // O $queryRaw do findByNormalizedPhone recebe a forma E.164 e o
    // indicativo da loja — as linhas legadas sem indicativo são
    // normalizadas no SQL com o mesmo indicativo.
    const rawCalls = (prisma.$queryRaw as ReturnType<typeof vi.fn>).mock.calls;
    expect(rawCalls.length).toBeGreaterThan(0);
    const values = rawCalls[0].slice(1);
    expect(values).toContain("+351912345678");
    expect(values).toContain("351");
  });
});
