import { copyFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export async function packageCollectors(outdir, prepared) {
  const path = name => fileURLToPath(new URL('../../collectors/' + name + '.mjs', import.meta.url))
  const entryPoints = { 'collector-service': path('main'), 'collector-isolate': path('isolate') }
  if (prepared) {
    await mkdir(outdir, { recursive: true })
    for (const name of Object.keys(entryPoints)) {
      const file = name + '.mjs'
      await copyFile(join(prepared, file), join(outdir, file))
    }
    return
  }
  const { build } = await import('esbuild')
  await build({
    entryPoints,
    outdir,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    outExtension: { '.js': '.mjs' },
    legalComments: 'inline',
    banner: {
      js: "import {createRequire as nativeRequire} from 'node:module'; const require = nativeRequire(import.meta.url);",
    },
  })
}
