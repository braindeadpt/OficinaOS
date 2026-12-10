/** Verifica que os dados criados antes da atualização continuam presentes e a app responde. */
import { assert, BASE_URL, ensureAdminSession, request, waitHealthy } from "./lib.ts";

await waitHealthy();
console.log(`✓ /health ok em ${BASE_URL} depois da atualização`);
await ensureAdminSession();

const list = await request("GET", "/api/jobs?page=1&pageSize=50");
assert(list.status === 200, `listar reparações falhou: ${list.status} — ${JSON.stringify(list.data)}`);
const body = JSON.stringify(list.data);
assert(body.includes("E2E Cliente Fictício") || body.includes("912345678"), "a reparação fictícia criada antes da atualização NÃO está presente");
console.log("✓ dados anteriores à atualização intactos (cliente + reparação)");

const version = await request("GET", "/api/version");
console.log(`versão reportada pela app: ${version.status} ${JSON.stringify(version.data).slice(0, 200)}`);
console.log("VERIFY_DATA_OK");
