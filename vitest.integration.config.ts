import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "src/test/labeling.registerReturn.integration.test.ts",
      "src/test/labeling.createOutputPallets.integration.test.ts",
      "src/test/labeling.corte4.integration.test.ts",
      "src/test/labeling.corte5.integration.test.ts",
      "src/test/labeling.cierreNormal.integration.test.ts",
    ],
    testTimeout: 120000,
    hookTimeout: 120000,
    maxWorkers: 1,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
