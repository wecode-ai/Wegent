import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CORE_DSH_VERSION, CORE_PLUGIN_PACKAGES } from './core-dsh-runtime.js'

export async function writeRuntime(
  root: string,
  version: string,
  fingerprintCharacter: string
): Promise<{
  root: string
  fingerprint: string
  pluginsRoot: string
  pluginRoots: Record<string, string>
}> {
  const fingerprint = fingerprintCharacter.repeat(64)
  const runtime = join(root, fingerprint)
  const packageRoot = join(runtime, 'node_modules', '@deepseek-ai', 'dsh')
  const pluginsRoot = join(root, 'core-plugins', fingerprint)
  const pluginRoots = Object.fromEntries(
    CORE_PLUGIN_PACKAGES.map(([packageName, directory]) => [
      packageName,
      join(pluginsRoot, directory),
    ])
  )
  pluginRoots['@wework/dsh-browser-auth'] = join(runtime, 'plugins', 'wework-browser-auth')
  await mkdir(join(packageRoot, 'lib'), { recursive: true })
  await Promise.all(Object.values(pluginRoots).map(root => mkdir(root, { recursive: true })))
  await writeFile(
    join(runtime, 'runtime.json'),
    JSON.stringify({
      dshVersion: version,
      role: version === CORE_DSH_VERSION ? 'core' : 'workbench',
      sourceFingerprint: fingerprint,
    })
  )
  await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ version }))
  await writeFile(join(packageRoot, 'lib', 'bin.js'), '')
  await Promise.all(
    Object.entries(pluginRoots).map(([name, root]) =>
      writeFile(join(root, 'package.json'), JSON.stringify({ name }))
    )
  )
  return {
    root: runtime,
    fingerprint,
    pluginsRoot,
    pluginRoots,
  }
}
