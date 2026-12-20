import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

/** Build only. Never evaluate an integration while packaging it. */
export async function bundleIntegration(directory) {
  const root = resolve(directory)
  const manifest = JSON.parse(await readFile(resolve(root, 'integration.json'), 'utf8'))
  if (manifest.version !== 1 || !manifest.id || !manifest.name)
    throw new Error('Invalid integration manifest')
  if (manifest.program?.url) return manifest
  const result = await build({
    absWorkingDir: root,
    entryPoints: ['index.ts'],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'projectProgram',
    platform: 'neutral',
    target: 'es2022',
    charset: 'utf8',
    legalComments: 'inline',
    metafile: true,
    alias: {
      '@wegent/smart-app-sdk/integration': fileURLToPath(
        new URL('./integration.js', import.meta.url)
      ),
    },
  })
  const program =
    '(() => {\n' + result.outputFiles[0].text + '\nreturn projectProgram.default\n})()'
  if (program.length > 256 * 1024) throw new Error('Program exceeds 256 KiB')
  return { ...manifest, program }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , directory, file] = process.argv
  if (!directory || !file)
    throw new Error('Usage: node build-integration.mjs <program-dir> <output.json>')
  const manifest = await bundleIntegration(directory)
  await mkdir(dirname(resolve(file)), { recursive: true })
  await writeFile(file, JSON.stringify(manifest, null, 2) + '\n')
}
