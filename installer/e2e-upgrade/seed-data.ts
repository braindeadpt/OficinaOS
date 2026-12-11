/** Cria dados fictícios de teste: um cliente + uma reparação. Idempotente por telefone. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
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
const createdId = (job.data as { id?: string } | null)?.id;
assert(createdId, "resposta sem id da reparação criada");
// O verify-data corre num passo depois do upgrade na mesma VM — o id fica
// em RUNNER_TEMP (persiste entre passos do job) para comparar o mesmo objeto.
writeFileSync(join(process.env.RUNNER_TEMP ?? ".", "e2e-job-id.txt"), createdId);
console.log(`✓ reparação fictícia criada (${createdId})`);

const list = await request("GET", "/api/jobs?page=1&pageSize=50");
assert(list.status === 200, `listar reparações falhou: ${list.status}`);
console.log("SEED_DATA_OK");
