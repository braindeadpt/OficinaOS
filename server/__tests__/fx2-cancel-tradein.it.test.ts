/**
 * FX2 integration tests: cancellation releasing linked trade-ins and the
 * race between cancellation and part addition, verified against a real
 * PostgreSQL database with concurrent transactions in both orders.
 */
import { spawn } from "node:child_process";
import { PrismaClient } from "@generated/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { transitionStatus } from "../services/job.service.js";
import { add as addJobPart } from "../services/job-parts.service.js";

const DB_NAME = `fx2_it_${process.pid}_${Math.random()
  .toString(36)
  .slice(2, 8)}`;

const baseUrl = process.env.DATABASE_URL as string;
const m = (baseUrl ?? "").match(
  /^(postgresql:\/\/(?:[^/@:]+(?::[^/]*)?@)?[^/]+)\/([^?]+)(.*)$/
);
const adminUrl = m ? `${m[1]}/postgres${m[3] ?? ""}` : null;
const testDbUrl = m ? `${m[1]}/${DB_NAME}${m[3] ?? ""}` : null;

let serverReachable = false;
if (m && adminUrl) {
  const probe = new Client({
    connectionString: adminUrl,
    connectionTimeoutMillis: 3000,
  });
  try {
    await probe.connect();
    serverReachable = true;
  } catch (err) {
    console.warn(
      "[fx2-it] no PostgreSQL reachable — tests will skip:",
      (err as Error).message
    );
  } finally {
    await probe.end().catch(() => {
      // best-effort probe teardown
    });
  }
}

let adminClient: Client | null = null;
let prisma: PrismaClient | null = null;
let prisma2: PrismaClient | null = null;
const extraClients: PrismaClient[] = [];

const run = async (
  command: string,
  args: string[]
): Promise<{ code: number; output: string }> => {
  const child = spawn(command, args, {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: testDbUrl as string },
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (c: Buffer) => (output += c.toString()));
  child.stderr?.on("data", (c: Buffer) => (output += c.toString()));
  const code = await new Promise<number>((resolve) => {
    child.on("close", resolve);
    child.on("error", () => resolve(-1));
  });
  return { code, output };
};

const db = (): PrismaClient => {
  if (!prisma) {
    throw new Error("integration prisma client missing — beforeAll failed?");
  }
  return prisma;
};

const newTestClient = (): PrismaClient => {
  const client = new PrismaClient({
    adapter: new PrismaPg({ connectionString: testDbUrl as string }),
  });
  extraClients.push(client);
  return client;
};

const db2 = (): PrismaClient => {
  if (!prisma2) {
    throw new Error(
      "second integration prisma client missing — beforeAll failed?"
    );
  }
  return prisma2;
};

beforeAll(async () => {
  if (!(adminUrl && testDbUrl && serverReachable)) {
    return;
  }
  adminClient = new Client({ connectionString: adminUrl });
  await adminClient.connect();
  await adminClient.query(`DROP DATABASE IF EXISTS "${DB_NAME}"`);
  await adminClient.query(`CREATE DATABASE "${DB_NAME}"`);

  const migrate = await run("bunx", ["prisma", "migrate", "deploy"]);
  if (migrate.code !== 0) {
    console.error(`[fx2-it] migrate output:\n${migrate.output}`);
    throw new Error(`prisma migrate deploy exited with ${migrate.code}`);
  }

  prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: testDbUrl }),
  });
  // Uma segunda fábrica/ligação independente: a operação concorrente não
  // pode ficar simplesmente à espera de uma ligação do mesmo pool.
  prisma2 = new PrismaClient({
    adapter: new PrismaPg({ connectionString: testDbUrl }),
  });
}, 120_000);

afterAll(async () => {
  // As notificações de cancelamento são fire-and-forget no serviço; esperar
  // um instante evita que uma escrita retardada tente usar a base já removida.
  await sleep(300);
  if (prisma) {
    await prisma.$disconnect().catch(() => {
      // best-effort
    });
  }
  if (prisma2) {
    await prisma2.$disconnect().catch(() => {
      // best-effort
    });
  }
  await Promise.all(
    extraClients.map((client) =>
      client.$disconnect().catch(() => {
        // best-effort
      })
    )
  );
  if (adminClient) {
    await adminClient
      .query(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`)
      .catch(() => {
        // best-effort
      });
    await adminClient.end().catch(() => {
      // best-effort
    });
  }
});

let phoneSeq = 1;

const nextPhone = () => {
  phoneSeq += 1;
  return phoneSeq;
};

const createUser = async (tag: string) =>
  await db().user.create({
    data: {
      email: `fx2-${tag}@test.local`,
      name: `FX2 ${tag}`,
      role: "OWNER",
      username: `fx2-${tag}`,
    },
  });

const createJobFixture = async (tag: string) => {
  const user = await createUser(tag);
  const customer = await db().customer.create({
    data: { name: `Cliente ${tag}`, phone: `+3519100${nextPhone()}` },
  });
  const brand = await db().brand.create({ data: { name: `Brand-${tag}` } });
  const device = await db().device.create({
    data: { brandId: brand.id, model: `Model-${tag}` },
  });
  const job = await db().job.create({
    data: {
      accessCode: `ac-${tag}`,
      createdById: user.id,
      customerId: customer.id,
      deviceId: device.id,
      jobCode: `R-2026-${tag}`,
      reportedProblem: "ecrã partido",
      status: "INTAKE",
    },
  });
  const tradeIn = await db().tradeIn.create({
    data: {
      code: `TI-${tag}`,
      condition: "GOOD",
      customerId: customer.id,
      deviceBrand: "Apple",
      deviceModel: "iPhone 11",
      paymentMethod: "CASH",
      purchasePrice: 50,
      sellerIdNumber: "12345678",
      sellerIdType: "CC",
      status: "PURCHASED",
    },
  });
  return { customer, job, tradeIn, user };
};

const cancelJob = (jobId: string, userId: string, client = db()) =>
  transitionStatus(
    client,
    jobId,
    "CANCELLED",
    userId,
    { prisma: db() },
    {
      requestingRole: "OWNER",
    }
  );

const addTradeInPart = (
  jobId: string,
  tradeInId: string,
  userId: string,
  client = db()
) =>
  addJobPart(
    client,
    jobId,
    {
      category: "OTHER",
      partName: "Retoma iPhone 11",
      quantity: 1,
      tradeInId,
      unitPrice: 120,
    } as never,
    userId
  );

const finalStates = async (jobId: string, tradeInId: string) => {
  const job = await db().job.findUniqueOrThrow({
    select: { status: true },
    where: { id: jobId },
  });
  const tradeIn = await db().tradeIn.findUniqueOrThrow({
    select: { status: true },
    where: { id: tradeInId },
  });
  const part = await db().jobPart.findFirst({
    where: { jobId, tradeInId },
  });
  return {
    jobStatus: job.status,
    partExists: Boolean(part),
    tradeInStatus: tradeIn.status,
  };
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const JOB_LOCK_QUERY = 'SELECT "id" FROM "jobs"';

function rawQueryText(first: unknown): string {
  if (Array.isArray(first)) {
    return first.join("?");
  }
  return typeof first === "string" ? first : "";
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string) {
  return Promise.race([
    promise,
    sleep(ms).then(() => {
      throw new Error(message);
    }),
  ]);
}

/**
 * Mantém a primeira transação parada DEPOIS de obter o lock real da linha
 * da reparação. A libertação só acontece quando pg_stat_activity prova que
 * a segunda transação está mesmo à espera desse lock.
 */
function createJobLockGate(baseClient: PrismaClient = newTestClient()) {
  let enteredResolve!: () => void;
  let releaseResolve!: () => void;
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  const releasePromise = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });

  const base = baseClient as any;
  const client = new Proxy(base, {
    get(target, property, receiver) {
      if (property !== "$transaction") {
        return Reflect.get(target, property, receiver);
      }
      const transaction = Reflect.get(target, property, target).bind(target);
      return async (callback: any, ...rest: any[]) =>
        await transaction(async (tx: any) => {
          const queryRaw = tx.$queryRaw.bind(tx);
          tx.$queryRaw = (...args: any[]) => {
            const result = (async () => await queryRaw(...args))();
            if (!rawQueryText(args[0]).includes(JOB_LOCK_QUERY)) {
              return result;
            }
            return result.then(async (rows: unknown) => {
              enteredResolve();
              await releasePromise;
              return rows;
            });
          };
          return await callback(tx);
        }, rest[0] ?? { timeout: 15_000 });
    },
  }) as PrismaClient;

  return {
    client,
    entered,
    release: () => releaseResolve(),
  };
}

describe.skipIf(!serverReachable)(
  "FX2 cancellation × trade-in (integration)",
  () => {
    it("cancellation returns the linked trade-in to PURCHASED — final state in the DB", async () => {
      const { job, tradeIn, user } = await createJobFixture("final-state");

      const added = await addTradeInPart(job.id, tradeIn.id, user.id);
      if (!added || typeof added !== "object" || "error" in added) {
        throw new Error("trade-in part was not created");
      }
      const soldBefore = await db().tradeIn.findUniqueOrThrow({
        where: { id: tradeIn.id },
      });
      expect(soldBefore.status).toBe("SOLD");

      const result = await cancelJob(job.id, user.id);
      expect(result).not.toHaveProperty("error");

      const finalState = await finalStates(job.id, tradeIn.id);
      expect(finalState.jobStatus).toBe("CANCELLED");
      expect(finalState.tradeInStatus).toBe("PURCHASED");
      // a linha fica retida na reparação cancelada — o que muda é o estado
      // da retoma, que volta a ser vendável
      expect(finalState.partExists).toBe(true);
    });

    const waitForLockWaiter = async (timeoutMs = 2000) => {
      const watcher = newTestClient();
      const start = Date.now();
      for (;;) {
        // Prova de contenção real: existe um backend à espera de um lock
        // na query FOR UPDATE. A base é temporária e isolada; neste ponto
        // só a segunda operação pode ser esse backend.
        const rows = await watcher.$queryRawUnsafe<Array<{ n: number }>>(
          `SELECT count(*)::int AS n
             FROM pg_stat_activity
            WHERE datname = current_database()
              AND pid <> pg_backend_pid()
              AND wait_event_type = 'Lock'
              AND position('FOR UPDATE' in query) > 0`
        );
        if ((rows[0]?.n ?? 0) > 0) {
          return;
        }
        if (Date.now() - start > timeoutMs) {
          throw new Error(
            "timeout à espera que a segunda transação bloqueie no lock"
          );
        }
        await sleep(25);
      }
    };

    it("cancelamento com o lock primeiro: a adição espera, é recusada e a retoma fica PURCHASED", async () => {
      const { job, tradeIn, user } =
        await createJobFixture("sync-cancel-first");

      const gate = createJobLockGate();
      const cancelPromise = cancelJob(job.id, user.id, gate.client);
      let addPromise: ReturnType<typeof addTradeInPart> | undefined;
      try {
        await withTimeout(
          gate.entered,
          5000,
          "o cancelamento não chegou ao lock da reparação"
        );
        addPromise = addTradeInPart(job.id, tradeIn.id, user.id, db2());
        await waitForLockWaiter();
      } finally {
        gate.release();
      }

      if (!addPromise) {
        throw new Error("a adição não foi iniciada");
      }
      const [cancelResult, addResult] = await Promise.all([
        cancelPromise,
        addPromise,
      ]);

      // os resultados de AMBAS as operações são verificados
      expect(cancelResult).not.toHaveProperty("error");
      expect(
        addResult === null ||
          (typeof addResult === "object" && "error" in addResult),
        "a adição admitida depois do cancelamento ter o lock tinha de ser recusada"
      ).toBe(true);

      const finalState = await finalStates(job.id, tradeIn.id);
      expect(finalState.jobStatus).toBe("CANCELLED");
      expect(finalState.tradeInStatus).toBe("PURCHASED");
      expect(finalState.partExists).toBe(false);
    }, 60_000);

    it("adição com o lock primeiro: o cancelamento espera e o estado final é coerente", async () => {
      const { job, tradeIn, user } = await createJobFixture("sync-add-first");

      const gate = createJobLockGate();
      const addPromise = addTradeInPart(
        job.id,
        tradeIn.id,
        user.id,
        gate.client
      );
      let cancelPromise: ReturnType<typeof cancelJob> | undefined;
      try {
        await withTimeout(
          gate.entered,
          5000,
          "a adição não chegou ao lock da reparação"
        );
        cancelPromise = cancelJob(job.id, user.id, db2());
        await waitForLockWaiter();
      } finally {
        gate.release();
      }

      if (!cancelPromise) {
        throw new Error("o cancelamento não foi iniciado");
      }
      const [addResult, cancelResult] = await Promise.all([
        addPromise,
        cancelPromise,
      ]);

      // a adição venceu a corrida e commitou primeiro
      expect(addResult).not.toHaveProperty("error");

      const finalState = await finalStates(job.id, tradeIn.id);
      if (finalState.jobStatus === "CANCELLED") {
        // o cancelamento foi admitido depois: a retoma tem de estar
        // libertada — nunca SOLD numa reparação cancelada
        expect(finalState.tradeInStatus).toBe("PURCHASED");
        expect(cancelResult).not.toHaveProperty("error");
      } else {
        // ou o cancelamento foi recusado — e a retoma continua reclamada
        // pela linha que a adição commitou
        expect(cancelResult).toHaveProperty("error");
        expect(finalState.tradeInStatus).toBe("SOLD");
        expect(finalState.partExists).toBe(true);
      }
    }, 60_000);
  }
);
