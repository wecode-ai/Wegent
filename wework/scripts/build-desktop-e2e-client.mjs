#!/usr/bin/env node

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { copyFile, readFile, writeFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, normalizePath } from 'vite'
import { mobileBuilderConfig } from '../e2e/desktop/modules/mobile-local-payload-builders.mjs'
import { buildProjectWorkbenches } from './lib/project-workbench-fixtures.mjs'
import { packageCollectors } from './lib/package-collectors.mjs'

// Cache keys are calculated before installing Vite. Check their tracked input
// list against the actual module graph before a new bundle can be published.
const mobileInputs = {
  name: 'verify-desktop-mobile-inputs',
  async generateBundle() {
    const root = fileURLToPath(new URL('../../', import.meta.url))
    const manifest = resolve(root, '.github/scripts/wework-desktop-mobile-inputs.txt')
    const expected = (await readFile(manifest, 'utf8')).trimEnd().split(/\r?\n/)
    const actual = [...this.getModuleIds()]
      .map(id => normalizePath(relative(root, id)))
      .filter(file => file.startsWith('wework-mobile/src/'))
      .sort()
    assert.deepEqual(
      actual,
      expected,
      'Update wework-desktop-mobile-inputs.txt for the mobile bundle'
    )
  },
}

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
    ...(name === 'mobile-local-payload' && { ...mobileBuilderConfig(), plugins: [mobileInputs] }),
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
