import { copyFile, cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build as bundle } from 'esbuild'
import { build } from '../../../packages/smart-app-sdk/build.mjs'
import { bundleIntegration } from '../../../packages/smart-app-sdk/build-integration.mjs'

export async function buildEditor(destination) {
  const stage = await mkdtemp(join(tmpdir(), 'weibo-editor-'))
  try {
    await copyFile(new URL('project-app.json', import.meta.url), join(stage, 'project-app.json'))
    await cp(new URL('dist/', import.meta.url), join(stage, 'dist'), {
      recursive: true,
    })
    const shared = new URL('./lib/', import.meta.url)
    const watch = await bundleIntegration(
      fileURLToPath(new URL('../../project-integrations/weibo-editor/', import.meta.url))
    )
    await writeFile(join(stage, 'dist', 'sync.js'), watch.program)
    for (const file of ['weiboEdition.js', 'weiboTeam.js', 'newsroom.js']) {
      await copyFile(new URL(file, shared), join(stage, 'dist', file))
    }
    await bundle({
      entryPoints: ['weiboSignals.js', 'weiboBatch.js'].map(file =>
        fileURLToPath(new URL(file, shared))
      ),
      outdir: join(stage, 'dist'),
      bundle: true,
      format: 'esm',
      external: ['./weiboEdition.js'],
    })
    return await build(stage, destination)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('Usage: node build.mjs <new-output-directory>')
  console.log(await buildEditor(process.argv[2]))
}
