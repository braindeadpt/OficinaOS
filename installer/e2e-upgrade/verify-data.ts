/** Verifica que os dados criados antes da atualização continuam presentes e a app responde. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assert, BASE_URL, ensureAdminSession, request, waitHealthy } from "./lib.ts";

await waitHealthy();
console.log(`✓ /health ok em ${BASE_URL} depois da atualização`);
await ensureAdminSession();

const idPath = join(process.env.RUNNER_TEMP ?? "", "e2e-job-id.txt");
const seededId = existsSync(idPath) ? readFileSync(idPath, "utf8").trim() : "";

const list = await request("GET", "/api/jobs?page=1&pageSize=50");
assert(list.status === 200, `listar reparações falhou: ${list.status} — ${JSON.stringify(list.data)}`);
const jobs = ((list.data as { jobs?: unknown[] } | null)?.jobs ?? []) as Record<string, unknown>[];
const job = jobs.find((j) =>
  seededId ? j.id === seededId : JSON.stringify(j).includes("912345678")
);
assert(job, "a reparação fictícia criada antes da atualização NÃO está presente");
const jobJson = JSON.stringify(job);
for (const [field, expected] of [
  ["customer", "912345678"],
  ["reportedProblem", "Ecrã partido"],
  ["deviceModel", "iPhone 13"],
] as const) {
  assert(jobJson.includes(expected), `campo ${field} alterado no upgrade — ${jobJson.slice(0, 300)}`);
}
console.log("✓ dados anteriores à atualização intactos (cliente + reparação)");

const version = await request("GET", "/api/version");
console.log(`versão reportada pela app: ${version.status} ${JSON.stringify(version.data).slice(0, 200)}`);
console.log("VERIFY_DATA_OK");
