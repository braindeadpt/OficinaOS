/** Cria dados fictícios de teste: um cliente + uma reparação. Idempotente por telefone. */
import { assert, BASE_URL, ensureAdminSession, request, waitHealthy } from "./lib.ts";

await waitHealthy();
console.log(`✓ /health ok em ${BASE_URL}`);
await ensureAdminSession();

const job = await request("POST", "/api/jobs", {
  customerName: "E2E Cliente Fictício",
  customerPhone: "+351912345678",
  deviceBrand: "Apple",
  deviceModel: "iPhone 13",
  reportedProblem: "Ecrã partido (dados de teste upgrade)",
});
assert(job.status === 200 || job.status === 201, `criar reparação falhou: ${job.status} — ${JSON.stringify(job.data)}`);
console.log("✓ reparação fictícia criada");

const list = await request("GET", "/api/jobs?page=1&pageSize=50");
assert(list.status === 200, `listar reparações falhou: ${list.status}`);
console.log("SEED_DATA_OK");
