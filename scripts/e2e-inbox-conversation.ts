/**
 * E2E browser: abre uma conversa da caixa de entrada Pro "ai-inbox" e
 * valida resumo de handoff, «Assumir»/«Devolver à IA» e estado de entrega
 * do WhatsApp oficial. Regressão dos issues #316/#312.
 *
 * Corre contra um deployment descartável (CI: docker compose; local: dev),
 * com browser real via playwright-core. Nunca envia WhatsApp/Meta — a
 * conversa e o estado `read` são fixtures fictícias na base de dados.
 *
 * DESTRUTIVO: roda a password do admin e escreve fixtures na base de dados.
 * Só corre com E2E_DISPOSABLE=1 e com DATABASE_URL em loopback/`db`.
 */

import { existsSync } from "node:fs";
import pg from "pg";
import { chromium } from "playwright-core";

const BASE_URL = (process.env.BASE_URL ?? "http://localhost:4000").replace(
  /\/$/,
  ""
);
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const ADMIN_PASSWORD = process.env.SEED_ADMIN_PASSWORD?.trim();
const NEW_PASSWORD = "SmokeE2e-passw0rd";

if (process.env.E2E_DISPOSABLE !== "1") {
  console.error(
    "Refusing to run: set E2E_DISPOSABLE=1 to confirm the database is disposable."
  );
  process.exit(1);
}
if (!ADMIN_PASSWORD) {
  console.error("SEED_ADMIN_PASSWORD must be set");
  process.exit(1);
}
if (!DATABASE_URL) {
  console.error("DATABASE_URL must be set");
  process.exit(1);
}
{
  const dbUrl = new URL(DATABASE_URL);
  if (dbUrl.searchParams.has("host")) {
    console.error(
      "Refusing to run: DATABASE_URL must not use the host query parameter."
    );
    process.exit(1);
  }
  const host = dbUrl.hostname;
  const allowedHosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "db"]);
  if (!allowedHosts.has(host)) {
    console.error(
      `Refusing to run: database host must be loopback or the CI compose service, got "${host}".`
    );
    process.exit(1);
  }
}
{
  const appHost = new URL(BASE_URL).hostname;
  const allowedAppHosts = new Set([
    "localhost",
    "127.0.0.1",
    "::1",
    "[::1]",
    "oficinaos.test",
  ]);
  if (!allowedAppHosts.has(appHost)) {
    console.error(
      `Refusing to run: application host must be loopback or the CI compose origin, got "${appHost}".`
    );
    process.exit(1);
  }
}

function chromePath(): string {
  const candidates = [
    process.env.CHROME_PATH ?? "",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    `${process.env.HOME}/.local/bin/google-chrome`,
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "Chrome não encontrado — define CHROME_PATH ou instala google-chrome"
  );
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

const cookies = new Map<string, string>();
let csrfToken = "";

function storeCookies(res: Response) {
  for (const header of res.headers.getSetCookie()) {
    const [nameValue] = header.split(";");
    const eq = nameValue.indexOf("=");
    if (eq > 0) {
      cookies.set(
        nameValue.slice(0, eq).trim(),
        nameValue.slice(eq + 1).trim()
      );
    }
  }
}

async function request(
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; data: unknown }> {
  const headers: Record<string, string> = {
    Cookie: [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; "),
    Origin: BASE_URL,
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (csrfToken) {
    headers["X-CSRF-Token"] = csrfToken;
  }
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  storeCookies(res);
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // resposta não-JSON — irrelevante aqui
  }
  return { status: res.status, data };
}

async function currentAdminPassword(): Promise<string> {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    const result = await client.query<{ mustChangePassword: boolean }>(
      'SELECT "mustChangePassword" FROM users WHERE username = $1',
      ["admin"]
    );
    assert(result.rows.length === 1, "utilizador admin não encontrado");
    return result.rows[0].mustChangePassword ? ADMIN_PASSWORD : NEW_PASSWORD;
  } finally {
    await client.end();
  }
}

async function login() {
  const csrf = await request("GET", "/api/csrf-token");
  csrfToken =
    typeof csrf.data === "object" && csrf.data !== null
      ? ((csrf.data as { token?: string }).token ?? "")
      : "";
  assert(csrf.status === 200 && csrfToken, "No CSRF token");

  // Não tentar primeiro a password antiga: cada 401 conta para o rate limit
  // de sign-in, que passou a ser aplicado com o IP real da ligação.
  const password = await currentAdminPassword();
  const login = await request("POST", "/api/auth/sign-in/username", {
    username: "admin",
    password,
  });
  assert(login.status === 200, `login failed: ${login.status}`);
  const session = await request("GET", "/api/auth/get-session");
  const user =
    typeof session.data === "object" && session.data !== null
      ? (session.data as { user?: { mustChangePassword?: boolean } }).user
      : undefined;
  if (user?.mustChangePassword) {
    const changePassword = await request("POST", "/api/auth/change-password", {
      newPassword: NEW_PASSWORD,
      oldPassword: password,
    });
    assert(
      changePassword.status === 200,
      `change-password failed: ${changePassword.status}`
    );
  }
  console.log("✓ login");
}

async function fixtureInbox() {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    await client.query(`
      INSERT INTO shop_settings (id, "updatedAt") VALUES ('default', now())
      ON CONFLICT (id) DO NOTHING;

      UPDATE shop_settings
      SET "cloudEntitlements" = '["ai-inbox"]'::jsonb,
          "cloudSyncedAt" = now()
      WHERE id = 'default';

      INSERT INTO customers (id, name, phone, "createdAt", "updatedAt")
      VALUES (
        'e2e-inbox-customer',
        'Mariana E2E',
        '+351910000099',
        now(),
        now()
      )
      ON CONFLICT (phone) DO UPDATE SET name = EXCLUDED.name;

      INSERT INTO inbox_conversations (
        id,
        "conversationKey",
        channel,
        phone,
        "customerId",
        status,
        "aiReplyCount",
        "handoffSummary",
        "unreadCount",
        "lastMessageAt",
        "lastInboundAt",
        "lastOutboundAt",
        "createdAt",
        "updatedAt"
      ) VALUES (
        'e2e-inbox-conversation',
        'whatsapp:+351910000099',
        'whatsapp',
        '+351910000099',
        'e2e-inbox-customer',
        'OPEN',
        15,
        'Limite de respostas da IA atingido · Respostas da IA (24h): 15',
        1,
        now(),
        now() - interval '2 minutes',
        now(),
        now(),
        now()
      )
      ON CONFLICT ("conversationKey") DO UPDATE SET
        "customerId" = EXCLUDED."customerId",
        status = 'OPEN',
        "aiReplyCount" = EXCLUDED."aiReplyCount",
        "aiPausedAt" = NULL,
        "assignedToId" = NULL,
        "handoffSummary" = EXCLUDED."handoffSummary",
        "unreadCount" = EXCLUDED."unreadCount",
        "lastMessageAt" = EXCLUDED."lastMessageAt",
        "lastInboundAt" = EXCLUDED."lastInboundAt",
        "lastOutboundAt" = EXCLUDED."lastOutboundAt",
        "updatedAt" = now();

      INSERT INTO business_messages (
        id,
        channel,
        direction,
        "deliveryStatus",
        subject,
        body,
        correspondent,
        "customerId",
        "receivedAt",
        "conversationKey",
        "conversationId",
        "handledBy"
      ) VALUES (
        'e2e-inbox-message-in',
        'whatsapp',
        'INBOUND',
        'CAPTURED',
        'WhatsApp',
        'Obrigado, fico a aguardar.',
        '+351910000099',
        'e2e-inbox-customer',
        now() - interval '2 minutes',
        'whatsapp:+351910000099',
        'e2e-inbox-conversation',
        NULL
      )
      ON CONFLICT (id) DO UPDATE SET body = EXCLUDED.body;

      INSERT INTO business_messages (
        id,
        channel,
        direction,
        "deliveryStatus",
        subject,
        body,
        correspondent,
        "customerId",
        "receivedAt",
        "conversationKey",
        "conversationId",
        "handledBy",
        "waMessageId",
        "waDeliveryStatus",
        "waDeliveryAt"
      ) VALUES (
        'e2e-inbox-message-out',
        'whatsapp',
        'OUTBOUND',
        'SENT',
        'WhatsApp',
        'Vou confirmar a disponibilidade da peça.',
        '+351910000099',
        'e2e-inbox-customer',
        now(),
        'whatsapp:+351910000099',
        'e2e-inbox-conversation',
        'BOT',
        'wamid.E2E-INBOX-0001',
        'read',
        now()
      )
      ON CONFLICT (id) DO UPDATE SET
        body = EXCLUDED.body,
        "waDeliveryStatus" = EXCLUDED."waDeliveryStatus";
    `);
  } finally {
    await client.end();
  }
  console.log("✓ fixture ai-inbox na BD");
}

async function main() {
  await login();
  await fixtureInbox();

  const browser = await chromium.launch({
    executablePath: chromePath(),
    headless: true,
  });
  try {
    const context = await browser.newContext({
      locale: "pt-PT",
      viewport: { height: 800, width: 1280 },
    });
    await context.addCookies(
      [...cookies.entries()].map(([name, value]) => ({
        name,
        url: BASE_URL,
        value,
      }))
    );
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.goto(`${BASE_URL}/inbox`, { waitUntil: "domcontentloaded" });
    await page
      .getByRole("button", { name: /Mariana E2E/ })
      .waitFor({ state: "visible", timeout: 10_000 });
    await page.getByRole("button", { name: /Mariana E2E/ }).click();

    await page.getByText("Resumo da passagem").waitFor({
      state: "visible",
      timeout: 5000,
    });
    await page
      .getByText(/Limite de respostas da IA atingido/)
      .waitFor({ state: "visible", timeout: 5000 });
    await page.getByText("Lida").first().waitFor({
      state: "visible",
      timeout: 5000,
    });
    console.log("✓ conversa abre com resumo e estado de entrega");

    await page.getByRole("button", { name: "Assumir" }).click();
    await page.getByRole("button", { name: "Devolver à IA" }).waitFor({
      state: "visible",
      timeout: 5000,
    });
    await page.getByText("Em atendimento humano").waitFor({
      state: "visible",
      timeout: 5000,
    });
    console.log("✓ Assumir pausa a IA");

    await page.getByRole("button", { name: "Devolver à IA" }).click();
    await page.getByRole("button", { name: "Assumir" }).waitFor({
      state: "visible",
      timeout: 5000,
    });
    console.log("✓ Devolver à IA repõe o controlo");

    const unexpectedErrors = consoleErrors.filter(
      (line) =>
        !line.includes("favicon") &&
        !line.includes("Download the React DevTools") &&
        !line.includes("Cross-Origin-Opener-Policy")
    );
    assert(
      unexpectedErrors.length === 0,
      `console errors: ${unexpectedErrors.join(" | ")}`
    );
    console.log("✓ sem erros de consola");
    console.log("E2E inbox conversation: PASS");
  } finally {
    await browser.close();
  }
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
