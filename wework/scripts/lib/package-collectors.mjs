import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

export async function packageCollectors(outdir) {
  const path = name => fileURLToPath(new URL('../../collectors/' + name + '.mjs', import.meta.url))
  await build({
    entryPoints: { 'collector-service': path('main'), 'collector-isolate': path('isolate') },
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
