#!/usr/bin/env node

import { createRequire } from 'node:module'
import { copyFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { mobileBuilderConfig } from '../e2e/desktop/modules/mobile-local-payload-builders.mjs'
import { buildProjectWorkbenches } from './lib/project-workbench-fixtures.mjs'
import { packageCollectors } from './lib/package-collectors.mjs'

const outputDirectory = process.argv[2]
if (!outputDirectory) throw new Error('A desktop E2E client output directory is required')

const require = createRequire(new URL('../../packages/chat-core/package.json', import.meta.url))
const entries = [
  ['socket.io-client', require.resolve('socket.io-client')],
  [
    'wework-worker',
    fileURLToPath(new URL('../../packages/wework-worker/index.js', import.meta.url)),
  ],
  ['yaml', createRequire(new URL('../electron/package.json', import.meta.url)).resolve('yaml')],
  ['lz-string', fileURLToPath(new URL('./desktop-e2e-inventory-codec.mjs', import.meta.url))],
  ['tiktoken', createRequire(import.meta.url).resolve('tiktoken')],
  [
    'mobile-local-payload',
    fileURLToPath(new URL('./desktop-e2e-mobile-builders.mjs', import.meta.url)),
  ],
]
for (const [name, entry] of entries) {
  await build({
    configFile: false,
    ...(name === 'mobile-local-payload' && mobileBuilderConfig()),
    publicDir: false,
    // Node artifacts use Rolldown's TypeScript transform, not App-specific tsconfigs.
    oxc: false,
    ssr: { noExternal: true },
    build: {
      ssr: entry,
      outDir: resolve(outputDirectory),
      emptyOutDir: false,
      minify: false,
      rolldownOptions: {
        tsconfig: false,
        output: { format: 'cjs', entryFileNames: `${name}.cjs` },
      },
    },
  })
}
await copyFile(
  createRequire(import.meta.url).resolve('tiktoken/tiktoken_bg.wasm'),
  resolve(outputDirectory, 'tiktoken_bg.wasm')
)
// Consumer shards assemble device deliveries without installing the workspace toolchain.
await packageCollectors(resolve(outputDirectory, 'collectors'))
await writeFile(
  resolve(outputDirectory, 'project-workbenches.json'),
  JSON.stringify(await buildProjectWorkbenches())
)
