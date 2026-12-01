import { glob } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))

export async function* rendererSourceFiles(extensionPattern) {
  for await (const file of glob(
    [`src/**/*.${extensionPattern}`, `dsh/*/src/**/*.${extensionPattern}`],
    { cwd: root }
  )) {
    yield join(root, file)
  }
}
