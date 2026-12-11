/** Helpers partilhados pelos scripts E2E da matriz de upgrade Windows. */

export const BASE_URL = (process.env.BASE_URL ?? "http://localhost:4000").replace(/\/$/, "");

export const SEED_ROTATED_PASSWORD = "SmokeE2e-passw0rd";

const cookies = new Map<string, string>();
let csrfToken = "";

function storeCookies(res: Response) {
  for (const header of res.headers.getSetCookie()) {
    const [nameValue] = header.split(";");
    const eq = nameValue.indexOf("=");
    if (eq > 0) {
      cookies.set(nameValue.slice(0, eq).trim(), nameValue.slice(eq + 1).trim());
    }
  }
}

function headers(json = true): Record<string, string> {
  const h: Record<string, string> = {
    Cookie: [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; "),
    Origin: BASE_URL,
  };
  if (json) h["Content-Type"] = "application/json";
  if (csrfToken) h["X-CSRF-Token"] = csrfToken;
  return h;
}

export async function request(
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; data: unknown }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: headers(),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  storeCookies(res);
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // resposta não-JSON
  }
  return { status: res.status, data };
}

export function assert(cond: boolean, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

export async function waitHealthy(timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Timeout à espera do /health");
    try {
      const res = await fetch(`${BASE_URL}/health`, {
        signal: AbortSignal.timeout(remaining),
      });
      if (res.ok) return;
    } catch {
      // ainda não arrancou, ou a resposta excedeu o tempo que restava
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

export async function refreshCsrf() {
  const csrf = await request("GET", "/api/csrf-token");
  csrfToken =
    typeof csrf.data === "object" && csrf.data !== null
      ? ((csrf.data as { token?: string }).token ?? "")
      : "";
  assert(csrf.status === 200 && csrfToken, `sem CSRF token (${csrf.status})`);
}

export async function login(username: string, password: string) {
  await refreshCsrf();
  const r = await request("POST", "/api/auth/sign-in/username", { username, password });
  assert(r.status === 200, `login falhou: ${r.status} — ${JSON.stringify(r.data)}`);
}

/**
 * Garante uma sessão de admin, por ordem:
 * 1. first-run setup (instalação nova sem utilizadores)
 * 2. admin semeado com SEED_ADMIN_PASSWORD (+ rotação obrigatória)
 * 3. admin semeado já rodado (instância onde a semente já correu)
 */
export async function ensureAdminSession() {
  const seedPassword = process.env.SEED_ADMIN_PASSWORD?.trim();
  const status = await request("GET", "/api/setup/status");
  const needsSetup =
    typeof status.data === "object" && status.data !== null
      ? (status.data as { needsSetup?: boolean }).needsSetup === true
      : false;

  if (needsSetup) {
    const password = seedPassword ?? "E2eOwner-passw0rd1";
    await refreshCsrf();
    const setup = await request("POST", "/api/setup", {
      shopName: "Loja E2E Fictícia",
      name: "Dono E2E",
      login: "admin",
      password,
      confirmPassword: password,
    });
    assert(setup.status === 201, `setup falhou: ${setup.status} — ${JSON.stringify(setup.data)}`);
    console.log("✓ first-run setup concluído");
    await login("admin", password);
    console.log("✓ login do owner criado no setup");
    return;
  }

  if (!seedPassword) {
    try {
      await login("admin", "E2eOwner-passw0rd1");
      console.log("✓ login admin (password criada no first-run setup)");
      return;
    } catch {
      assert(false, "SEM needsSetup nem SEED_ADMIN_PASSWORD — não consigo autenticar");
    }
  }
  try {
    await login("admin", seedPassword);
  } catch {
    await login("admin", SEED_ROTATED_PASSWORD);
    console.log("✓ login admin (password já rodada)");
    return;
  }
  const ch = await request("POST", "/api/auth/change-password", {
    oldPassword: seedPassword,
    newPassword: SEED_ROTATED_PASSWORD,
  });
  assert(ch.status === 200, `rotação de password falhou: ${ch.status}`);
  console.log("✓ login admin semeado (+ rotação obrigatória)");
}
