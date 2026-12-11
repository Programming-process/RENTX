import { defineConfig } from "vitest/config"
import react from "@vitejs/plugin-react"

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    include: ["tests/**/*.{test,spec}.{ts,tsx}"],
    setupFiles: ["./tests/test-setup.ts"],
    clearMocks: true,
    restoreMocks: true,
    coverage: {
      // Floor below the measured coverage (about 82-86%); raise it as tests grow.
      thresholds: {
        statements: 80,
        functions: 80,
        lines: 80,
      },
    },
  },
})
