import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { build } from '../../../packages/smart-app-sdk/build.mjs'
import { buildEditor } from '../../../examples/project-workbench/weibo-hot-editor/build.mjs'
import { signalStore } from '../../../examples/project-workbench/weibo-hot-editor/lib/weiboEdition.js'
import { teamStore } from '../../../examples/project-workbench/weibo-hot-editor/lib/weiboTeam.js'

const source = fileURLToPath(
  new URL('../../../examples/project-workbench/customer-service/', import.meta.url)
)

/** Package the actual examples in-process with the production SDK. */
async function projectBundle(compile) {
  const stage = await mkdtemp(join(tmpdir(), 'project-app-'))
  try {
    const root = await compile(join(stage, 'release'))
    const files = {}
    const manifest = await readFile(join(root, 'project-app.json'))
    for (const path of await readdir(join(root, 'dist'), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!path.isFile()) continue
      const file = join(path.parentPath, path.name)
      files[file.slice(root.length + 1).replaceAll('\\', '/')] = await readFile(file, 'base64')
    }
    return {
      manifest: JSON.parse(manifest.toString('utf8')),
      files,
    }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export async function buildProjectWorkbenches() {
  const customer = await projectBundle(destination => build(source, destination))
  const editor = await projectBundle(buildEditor)
  return { customer, editor, signalStore, teamStore }
}
