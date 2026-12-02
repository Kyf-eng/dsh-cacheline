import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  esbuild: { jsx: 'automatic' },
  resolve: {
    alias: {
      // DSH serves the real primitives at runtime via `staticModules`; tests use accessible stand-ins.
      '@deepseek-ai/dsh-client-ui-primitives': fileURLToPath(new URL('./test/mocks/dsh-primitives.tsx', import.meta.url)),
    },
  },
  test: {
    include: ['test/**/*.test.{ts,tsx}'],
    environment: 'node',
  },
})
