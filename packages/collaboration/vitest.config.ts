import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Node selects Panzoom's UMD main. Exercise the same ESM build as Vite.
    alias: { '@panzoom/panzoom': '@panzoom/panzoom/dist/panzoom.es.js' },
    setupFiles: ['./src/test/setup.ts'],
    // Limit concurrent jsdom workers so full-suite runs stay below the contention point.
    maxWorkers: 2,
  },
})
