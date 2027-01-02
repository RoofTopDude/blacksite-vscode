import { defineConfig } from "vitest/config";

/* Against a real Postgres, which scripts/database-tests.mjs starts. Nothing here is a stand-in for the
   driver or the server: what these check is what Postgres itself does. */
export default defineConfig({
  test: { environment: "node", include: ["tests/database/**/*.spec.ts"], testTimeout: 30_000, hookTimeout: 30_000 },
});
