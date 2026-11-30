/**
 * Integration test: administrative users and credential identity against a
 * real PostgreSQL database and the real Better Auth HTTP handler.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { PrismaClient } from "@generated/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { hashPassword } from "better-auth/crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Auth, createAuth } from "../lib/auth.js";
import { changePassword } from "../services/auth.service.js";
import { createFirstOwner } from "../services/setup.service.js";
import {
  createUser,
  updateUserProfileService,
} from "../services/user.service.js";

const COLLISION_ERROR_PATTERN = /usernames em conflito.*collisionuser/i;
const DB_NAME = `auth_it_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const baseUrl = process.env.DATABASE_URL as string;
const m = baseUrl.match(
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
  } catch {
    // skip below
  } finally {
    await probe.end().catch(() => {
      // best-effort cleanup
    });
  }
}

let adminClient: Client | null = null;
let prisma: PrismaClient | null = null;
let auth: Auth | null = null;

const run = async (command: string, args: string[]) => {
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

function db(): PrismaClient {
  if (!prisma) {
    throw new Error("integration prisma missing");
  }
  return prisma;
}

function authApi(): Auth {
  if (!auth) {
    throw new Error("integration auth missing");
  }
  return auth;
}

async function ensureOwner(): Promise<{ id: string }> {
  const existing = await db().user.findFirst({
    select: { id: true },
    where: { role: "OWNER" },
  });
  if (existing) {
    return existing;
  }
  return await createFirstOwner(db(), {
    login: "dono",
    name: "Dono",
    password: "Segura123",
    shopName: "Loja",
  });
}

function cookieHeader(response: Response): string {
  const headers = response.headers as Headers & {
    getSetCookie?: () => string[];
  };
  const setCookies = headers.getSetCookie?.() ?? [];
  return setCookies.map((value) => value.split(";")[0]).join("; ");
}

async function post(
  path: string,
  body: Record<string, unknown>,
  cookie = ""
): Promise<{ cookie: string; json: any; status: number }> {
  const response = await authApi().handler(
    new Request(`http://localhost:4000/api/auth${path}`, {
      body: JSON.stringify(body),
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:4000",
        ...(cookie ? { cookie } : {}),
      },
      method: "POST",
    })
  );
  const text = await response.text();
  return {
    cookie: cookieHeader(response),
    json: text ? JSON.parse(text) : null,
    status: response.status,
  };
}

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
    throw new Error(
      `prisma migrate deploy exited with ${migrate.code}\n${migrate.output}`
    );
  }
  prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: testDbUrl }),
  });
  auth = createAuth(prisma);
}, 120_000);

afterAll(async () => {
  await prisma?.$disconnect().catch(() => {
    // best-effort cleanup
  });
  if (adminClient) {
    await adminClient
      .query(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`)
      .catch(() => {
        // best-effort cleanup
      });
    await adminClient.end().catch(() => {
      // best-effort cleanup
    });
  }
});

describe.skipIf(!serverReachable)(
  "auth identity (Better Auth integration)",
  () => {
    it("creates a user who signs in by username and by email", async () => {
      const owner = await createFirstOwner(db(), {
        login: "dono",
        name: "Dono",
        password: "Segura123",
        shopName: "Loja",
      });
      const created = await createUser(
        db(),
        {
          email: "Novo.User@Example.com",
          password: "Segura123",
          role: "TECHNICIAN",
          username: "NovoUser",
        },
        owner.id,
        "OWNER"
      );
      expect(created?.username).toBe("novouser");
      expect(
        (
          await db().user.findUniqueOrThrow({
            where: { id: created?.id as string },
          })
        ).displayUsername
      ).toBe("NovoUser");

      const byUsername = await post("/sign-in/username", {
        password: "Segura123",
        username: "NovoUser",
      });
      expect(byUsername.status).toBe(200);
      expect(byUsername.json.user.id).toBe(created?.id);

      const byEmail = await post("/sign-in/email", {
        email: "novo.user@example.com",
        password: "Segura123",
      });
      expect(byEmail.status).toBe(200);
      expect(byEmail.json.user.id).toBe(created?.id);
    });

    it("keeps a legacy uppercase username able to sign in after normalization", async () => {
      const passwordHash = await hashPassword("Antiga123");
      const legacy = await db().user.create({
        data: {
          displayUsername: "LegacyUser",
          email: "Legacy@Example.com",
          emailVerified: false,
          mustChangePassword: false,
          name: "Legacy",
          role: "TECHNICIAN",
          username: "LegacyUser",
        },
      });
      await db().account.create({
        data: {
          accountId: legacy.id,
          password: passwordHash,
          providerId: "credential",
          userId: legacy.id,
        },
      });

      await db().$executeRawUnsafe(
        readFileSync(
          "prisma/migrations/20261130181000_auth_identity_normalization/migration.sql",
          "utf8"
        )
      );
      const normalized = await db().user.findUniqueOrThrow({
        where: { id: legacy.id },
      });
      expect(normalized.username).toBe("legacyuser");
      expect(normalized.displayUsername).toBe("LegacyUser");
      expect(normalized.email).toBe("legacy@example.com");

      const login = await post("/sign-in/username", {
        password: "Antiga123",
        username: "LegacyUser",
      });
      expect(login.status).toBe(200);
      expect(login.json.user.id).toBe(legacy.id);
    });

    it("treats underscore as a literal character in duplicate checks", async () => {
      const owner = await ensureOwner();
      await createUser(
        db(),
        {
          email: "axb@example.com",
          password: "Segura123",
          role: "TECHNICIAN",
          username: "axb",
        },
        owner.id,
        "OWNER"
      );

      const distinct = await createUser(
        db(),
        {
          email: "a_b@example.com",
          password: "Segura123",
          role: "TECHNICIAN",
          username: "a_b",
        },
        owner.id,
        "OWNER"
      );
      expect(distinct?.username).toBe("a_b");
    });

    it("aborts identity normalization with an explicit case-collision error", async () => {
      await db().user.create({
        data: {
          email: "collision-a@example.com",
          name: "Collision A",
          role: "TECHNICIAN",
          username: "CollisionUser",
        },
      });
      await db().user.create({
        data: {
          email: "collision-b@example.com",
          name: "Collision B",
          role: "TECHNICIAN",
          username: "collisionuser",
        },
      });

      try {
        await expect(
          db().$executeRawUnsafe(
            readFileSync(
              "prisma/migrations/20261130181000_auth_identity_normalization/migration.sql",
              "utf8"
            )
          )
        ).rejects.toThrow(COLLISION_ERROR_PATTERN);

        expect(
          await db().user.count({
            where: { username: { in: ["CollisionUser", "collisionuser"] } },
          })
        ).toBe(2);
      } finally {
        await db().user.deleteMany({
          where: { username: { in: ["CollisionUser", "collisionuser"] } },
        });
      }
    });

    it("preserves display capitalization when a profile save resends the lowercase username", async () => {
      const owner = await ensureOwner();
      const created = await createUser(
        db(),
        {
          email: "grafia@example.com",
          password: "Segura123",
          role: "TECHNICIAN",
          username: "GrafiaOriginal",
        },
        owner.id,
        "OWNER"
      );

      await updateUserProfileService(db(), created?.id as string, {
        username: "grafiaoriginal",
      });
      const preserved = await db().user.findUniqueOrThrow({
        where: { id: created?.id as string },
      });
      expect(preserved.username).toBe("grafiaoriginal");
      expect(preserved.displayUsername).toBe("GrafiaOriginal");
    });

    it("rolls back the user when credential creation fails", async () => {
      const owner = await ensureOwner();
      await db().$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION reject_auth_identity_account_insert()
        RETURNS trigger AS $trigger$
        BEGIN
          RAISE EXCEPTION 'forced credential failure';
        END;
        $trigger$ LANGUAGE plpgsql;
      `);
      await db().$executeRawUnsafe(`
        CREATE TRIGGER reject_auth_identity_account_insert
        BEFORE INSERT ON "accounts"
        FOR EACH ROW EXECUTE FUNCTION reject_auth_identity_account_insert()
      `);

      try {
        await expect(
          createUser(
            db(),
            {
              email: "rollback@example.com",
              password: "Segura123",
              role: "TECHNICIAN",
              username: "rollbackuser",
            },
            owner.id,
            "OWNER"
          )
        ).rejects.toThrow();
      } finally {
        await db().$executeRawUnsafe(`
          DROP TRIGGER IF EXISTS reject_auth_identity_account_insert ON "accounts"
        `);
        await db().$executeRawUnsafe(`
          DROP FUNCTION IF EXISTS reject_auth_identity_account_insert()
        `);
      }

      expect(
        await db().user.count({ where: { username: "rollbackuser" } })
      ).toBe(0);
    });

    it("keeps mandatory password change and username rotation compatible with login", async () => {
      const owner = await ensureOwner();
      const created = await createUser(
        db(),
        {
          email: "troca@example.com",
          password: "Inicial123",
          role: "TECHNICIAN",
          username: "AntesDaTroca",
        },
        owner.id,
        "OWNER"
      );

      const before = await post("/sign-in/username", {
        password: "Inicial123",
        username: "antesdatroca",
      });
      expect(before.status).toBe(200);

      await changePassword(
        db(),
        created?.id as string,
        "Inicial123",
        "NovaPass123",
        "DepoisDaTroca"
      );
      const updated = await db().user.findUniqueOrThrow({
        where: { id: created?.id as string },
      });
      expect(updated.username).toBe("depoisdatroca");
      expect(updated.displayUsername).toBe("DepoisDaTroca");
      expect(updated.mustChangePassword).toBe(false);

      const after = await post("/sign-in/username", {
        password: "NovaPass123",
        username: "DepoisDaTroca",
      });
      expect(after.status).toBe(200);
      expect(after.json.user.id).toBe(created?.id);
    });

    it("keeps TOTP two-factor sign-in working", async () => {
      const owner = await ensureOwner();
      await createUser(
        db(),
        {
          email: "totp@example.com",
          password: "Segura123",
          role: "TECHNICIAN",
          username: "totpuser",
        },
        owner.id,
        "OWNER"
      );

      const first = await post("/sign-in/username", {
        password: "Segura123",
        username: "totpuser",
      });
      expect(first.status).toBe(200);
      expect(first.cookie).toContain("better-auth.session_token");

      const enabled = await post(
        "/two-factor/enable",
        { method: "totp", password: "Segura123" },
        first.cookie
      );
      expect(enabled.status).toBe(200);
      expect(enabled.json.totpURI).toContain("secret=");
      const encodedSecret = new URL(enabled.json.totpURI).searchParams.get(
        "secret"
      ) as string;
      const secret = base32.decode(encodedSecret);
      const setupCode = await createOTP(secret, {
        digits: 6,
        period: 30,
      }).totp();
      const verified = await post(
        "/two-factor/verify-totp",
        { code: setupCode },
        enabled.cookie || first.cookie
      );
      expect(verified.status).toBe(200);

      const challenge = await post("/sign-in/username", {
        password: "Segura123",
        username: "totpuser",
      });
      expect(challenge.status).toBe(200);
      expect(challenge.json.twoFactorRedirect).toBe(true);
      expect(challenge.json.twoFactorMethods).toContain("totp");
      expect(challenge.cookie).toContain("better-auth.two_factor");

      const loginCode = await createOTP(secret, {
        digits: 6,
        period: 30,
      }).totp();
      const completed = await post(
        "/two-factor/verify-totp",
        { code: loginCode },
        challenge.cookie
      );
      expect(completed.status).toBe(200);
      expect(completed.cookie).toContain("better-auth.session_token");
    });
  }
);
