/**
 * E2E browser: POS completed-sale modal + «Emitir fatura» toast — ONE click
 * must reach the toast action and produce exactly ONE invoice request.
 * Regression test for the overlay intercepting the first click (#268).
 *
 * Runs against a running deployment (CI: docker compose; local: dev server)
 * with a REAL browser (system Chrome via playwright-core — no download).
 *
 * DESTRUTIVO: roda a password do admin, cria vendas e altera definições da
 * loja na base de dados. Só corre com E2E_DISPOSABLE=1 e se o host da
 * DATABASE_URL for loopback (localhost/127.0.0.1/::1) ou o serviço `db`
 * do compose de CI — nunca contra uma base de dados real ou partilhada.
 *
 *   BASE_URL=http://localhost:4000 \
 *   DATABASE_URL=postgresql://oficinaos:oficinaos@localhost:5432/oficinaos \
 *   SEED_ADMIN_PASSWORD=… bun scripts/e2e-pos-invoice-click.ts
 */

import { existsSync } from "node:fs";
import pg from "pg";
import { chromium } from "playwright-core";

const BASE_URL = (process.env.BASE_URL ?? "http://localhost:4000").replace(
  /\/$/,
  ""
);
const DATABASE_URL = process.env.DATABASE_URL ?? "";

if (process.env.E2E_DISPOSABLE !== "1") {
  console.error(
    "Refusing to run: set E2E_DISPOSABLE=1 to confirm the database is disposable."
  );
  process.exit(1);
}
{
  const dbUrl = new URL(DATABASE_URL);
  // pg-connection-string dá prioridade a um parâmetro `host` na query sobre
  // o host do URL — um URL com `?host=` remoto passaria a guarda mas ligava
  // a outra base de dados. Por isso o parâmetro é recusado outright.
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
  // A base de dados descartável não prova que a app também o é: o login
  // roda a password do admin e o browser cria vendas através do BASE_URL.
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
const ADMIN_PASSWORD = process.env.SEED_ADMIN_PASSWORD?.trim();
const NEW_PASSWORD = "SmokeE2e-passw0rd";

if (!ADMIN_PASSWORD) {
  console.error("SEED_ADMIN_PASSWORD must be set");
  process.exit(1);
}
if (!DATABASE_URL) {
  console.error("DATABASE_URL must be set (fixture de faturação na BD)");
  process.exit(1);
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
    console.log("✓ login (+ rotação de password)");
  } else {
    console.log("✓ login");
  }
}

async function fixtureInvoicing() {
  // Materializa a linha shop_settings ANTES do UPDATE — a seed não a cria
  // e um UPDATE sem linha falha em silêncio.
  const mode = await request("GET", "/api/ponto/mode");
  assert(mode.status === 200, `ponto/mode failed: ${mode.status}`);
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    const result = await client.query(
      `UPDATE shop_settings
       SET "invoicingEnabled" = true,
           "cloudEntitlements" = '["invoicing"]'::jsonb,
           "cloudSyncedAt" = now()`
    );
    assert(
      (result.rowCount ?? 0) > 0,
      "fixture de faturação não encontrou a linha shop_settings"
    );
  } finally {
    await client.end();
  }
  console.log("✓ fixture de faturação na BD");
}

async function main() {
  await login();
  await fixtureInvoicing();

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
    // O recibo abre num separador novo — fecha os popups (nunca a página
    // principal, que também dispara o evento "page" do contexto).
    context.on("page", (popup) => {
      if (popup !== page) {
        popup.close().catch(() => undefined);
      }
    });

    let invoicePosts = 0;
    page.on("request", (req) => {
      if (
        req.method() === "POST" &&
        /\/api\/sales\/[^/]+\/invoice/.test(new URL(req.url()).pathname)
      ) {
        invoicePosts += 1;
      }
    });

    await page.goto(`${BASE_URL}/pos`, { waitUntil: "domcontentloaded" });

    // Artigo personalizado no carrinho.
    await page
      .getByRole("button", { name: /Artigo personalizado|Custom item/ })
      .click();
    await page
      .getByLabel(/Nome do artigo|Item name/)
      .fill("Capa E2E clique único");
    await page.getByLabel(/Preço unitário|Unit price/).fill("10");
    await page.getByRole("button", { name: /^Adicionar$|^Add$/ }).click();

    // Checkout: valor já vem preenchido com o total.
    await page
      .getByRole("button", { name: /Finalizar venda|Checkout/ })
      .click();
    await page
      .getByRole("button", { name: /Adicionar pagamento|Add payment/ })
      .click();
    await page
      .getByRole("button", { name: /Concluir venda|Complete sale/ })
      .click();

    // O modal de venda concluída TEM de estar aberto quando o clique acontece
    // — é essa a regressão do #268. O locator é específico para não apanhar
    // o dialog de checkout, que ainda está aberto no fim do clique anterior.
    const completedDialog = page
      .getByRole("dialog")
      .filter({ hasText: /concluída|completed/ });
    await completedDialog.waitFor({ state: "visible", timeout: 5000 });

    const action = page.getByRole("button", {
      name: /Emitir fatura|Issue invoice/,
    });
    await action.waitFor({ state: "visible", timeout: 4000 });
    assert(
      await completedDialog.isVisible(),
      "modal de venda concluída não está visível antes do clique"
    );

    // UM clique — se o overlay intercetar, o hit-test do Playwright falha
    // aqui com timeout (o botão nunca recebe o clique).
    await action.click({ timeout: 4000 });

    // Espera o pedido no contador (o clique pode dispará-lo antes de
    // qualquer waitForRequest ficar registado) e deixa assentar:
    // exatamente um POST de emissão.
    const deadline = Date.now() + 5000;
    while (invoicePosts === 0 && Date.now() < deadline) {
      await page.waitForTimeout(100);
    }
    await page.waitForTimeout(1500);
    assert(
      invoicePosts === 1,
      `um clique gerou ${invoicePosts} pedidos de emissão (esperado: 1)`
    );

    // O modal continua utilizável e fecha pelo botão.
    await page.getByRole("button", { name: /^Fechar$|^Close$/ }).last().click();
    console.log("✓ um clique em «Emitir fatura» → um pedido de emissão");
    console.log("E2E POS invoice click: PASS");
  } finally {
    await browser.close();
  }
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
