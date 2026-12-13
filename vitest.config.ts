import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // The CLI tests spawn Node and trafficBucket runs 800 sandboxes; with coverage on a busy
    // machine either can pass Vitest's 5 s default.
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // cli.ts is the small binary around command.ts (it also reports promises a script left rejected) and runs only as a child process in test/cli.test.ts; index.ts only re-exports.
      exclude: ["src/cli.ts", "src/index.ts"],
      reporter: ["text", "json-summary"],
      // Just under the numbers on 2026-12-13 (97.68 / 94.75 / 92.59 / 99.19), so a drop fails CI.
      thresholds: { statements: 97, branches: 94, functions: 92, lines: 99 },
    },
  },
});
