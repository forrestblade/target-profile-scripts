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
      // cli.ts is the two-line binary around command.ts and runs only as a child process in test/cli.test.ts; index.ts only re-exports.
      exclude: ["src/cli.ts", "src/index.ts"],
      reporter: ["text", "json-summary"],
      thresholds: { statements: 95, branches: 90, functions: 85, lines: 95 },
    },
  },
});
