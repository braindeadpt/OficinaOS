import { afterEach, describe, expect, it, vi } from "vitest";
import { sendEvolutionText } from "../evolution.service.js";

const SETTINGS = {
  cloudEntitlements: ["whatsapp-bot"],
  cloudSyncedAt: new Date(),
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sendEvolutionText", () => {
  it("marca timeout/sem resposta HTTP como entrega incerta", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("timeout")))
    );
    await expect(
      sendEvolutionText(
        { apiKey: "key", baseUrl: "http://evo", instance: "inst" },
        "351912345000",
        "reply",
        SETTINGS
      )
    ).resolves.toMatchObject({ success: false, uncertain: true });
  });

  it("uma rejeição HTTP é uma falha confirmada", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        json: async () => ({ message: "rejeitado" }),
        ok: false,
        status: 400,
      }))
    );
    const result = await sendEvolutionText(
      { apiKey: "key", baseUrl: "http://evo", instance: "inst" },
      "351912345000",
      "reply",
      SETTINGS
    );
    expect(result).toMatchObject({ success: false });
    expect(result).not.toHaveProperty("uncertain");
  });
});
