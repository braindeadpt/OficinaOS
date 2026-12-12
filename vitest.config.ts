import path from "node:path";
import { defineConfig } from "vitest/config";

const testInclude = [
  "src/**/*.{test,spec}.{ts,tsx}",
  "server/**/*.{test,spec}.ts",
  "shared/**/*.{test,spec}.ts",
];

// Integration files that create throwaway databases. Most also run
// `prisma migrate deploy`, so they share a capped worker pool below.
const integrationInclude = [
  "server/**/*.it.test.ts",
  "server/__tests__/delivery-payment-atomicity.test.ts",
  "server/__tests__/demo-reset.test.ts",
  "server/__tests__/loaner-concurrency.test.ts",
  "server/__tests__/seed-whatsapp-templates.test.ts",
  "server/__tests__/setup-concurrency.test.ts",
  "server/__tests__/task-rules-migration.test.ts",
  "server/__tests__/whatsapp-deprecation-migration.test.ts",
  "server/ai/__tests__/analyst-sandbox.test.ts",
];

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      "@shared": path.resolve(import.meta.dirname, "shared"),
      "@generated": path.resolve(import.meta.dirname, "generated"),
    },
  },
  test: {
    globals: true,
    environment: "node",
    // First test in a file builds the Fastify app and cold-imports modules —
    // under parallel load the 5s default flakes (seen in pre-commit runs).
    testTimeout: 15_000,
    // Integration teardowns close several Prisma/pg clients and then drop
    // throwaway databases/roles; under full-suite load the 10s default flakes.
    hookTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}", "server/**/*.ts", "shared/**/*.ts"],
    },
    setupFiles: ["./vitest.setup.ts"],
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: testInclude,
          exclude: integrationInclude,
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: "integration",
          include: integrationInclude,
          // Every file in this project creates a throwaway database and most
          // run `prisma migrate deploy`; uncapped parallelism saturates the
          // disposable PostgreSQL container and makes teardown time out.
          maxWorkers: 2,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
