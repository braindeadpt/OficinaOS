import type { FastifyInstance } from "fastify";
import { maintainLanHttps } from "../services/lan-https.service.js";

const INTERVAL_MS = 15 * 60 * 1000;

/** Mantém HTTPS LAN sem bloquear o arranque: DNS/IP a cada 15 min e emissão
 * ou renovação com tentativas diárias dentro do serviço. */
export function startLanHttpsScheduler(app: FastifyInstance): () => void {
  const tick = () => {
    maintainLanHttps(app.prisma, app.log).catch((err) =>
      app.log.warn({ err }, "lan-https maintenance tick failed")
    );
  };
  const boot = setTimeout(tick, 5000);
  const handle = setInterval(tick, INTERVAL_MS);
  handle.unref();
  return () => {
    clearTimeout(boot);
    clearInterval(handle);
  };
}
