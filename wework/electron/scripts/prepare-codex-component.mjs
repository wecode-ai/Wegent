import { cp, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { hashComponentPath } from '../../scripts/lib/component-content-hash.mjs'

export async function prepareCodexComponent({
  sharedResourcesRoot,
  resourcesRoot,
  target,
  enabled,
}) {
  if (!enabled) return undefined

  const source = join(sharedResourcesRoot, 'binaries', 'codex')
  const destination = join(resourcesRoot, 'codex')
  await cp(join(source, target), destination, { recursive: true, dereference: true })
  await cp(join(source, 'legal'), join(destination, 'legal'), { recursive: true })
  const metadata = JSON.parse(await readFile(join(destination, 'WEGENT_CODEX_BINARY.json'), 'utf8'))
  return {
    version: metadata.codexVersion,
    path: 'codex',
    sha256: await hashComponentPath(destination),
  }
}
