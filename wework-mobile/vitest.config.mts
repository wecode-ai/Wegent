import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    dedupe: ['react', 'socket.io-client'],
    alias: {
      '../../modules/wework-transcript': fileURLToPath(
        new URL('./test/transcriptDecoder.ts', import.meta.url)
      ),
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@pierre/diffs': fileURLToPath(
        new URL('../wework/node_modules/@pierre/diffs/dist/index.js', import.meta.url)
      ),
    },
  },
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'preview/**/*.test.ts'],
  },
})
