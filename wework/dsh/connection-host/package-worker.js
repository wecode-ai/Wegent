import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ConnectionError, parseConnections } from '@wegent/dsh-plugin-runtime/connections'
import { createConnectionRuntime } from '@wegent/dsh-plugin-runtime/connection-runtime'
import { initializeObservation } from '@wegent/dsh-plugin-runtime/connection-observations'

/**
 * Run the declared provider entry in a dedicated process. The caller owns
 * source approval, package verification and the lifetime of the child.
 */
export async function openConnectionPackage(packageRoot) {
  const root = await realpath(packageRoot)
  const manifestPath = join(root, 'package.json')
  if ((await realpath(manifestPath)) !== manifestPath)
    throw new ConnectionError('invalid_connection', 'Provider manifest is not a package file')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const definition = parseConnections(manifest)
  if (!definition || typeof manifest.main !== 'string' || isAbsolute(manifest.main))
    throw new ConnectionError('invalid_connection', 'Missing connection package or entry')
  const entry = await realpath(join(root, manifest.main))
  const location = relative(root, entry)
  if (isAbsolute(location) || location === '..' || location.startsWith(`..${sep}`))
    throw new ConnectionError('invalid_connection', 'Provider entry escapes its package')

  const denyDependency = async () => {
    throw new ConnectionError(
      'connection_dependency_denied',
      'This package has no bound dependency'
    )
  }
  const runtime = createConnectionRuntime({
    dependencies: { inventory: denyDependency },
    request: denyDependency,
  })
  const { registry } = runtime
  const manifestUrl = pathToFileURL(manifestPath)
  const dispose = () => runtime.dispose()
  try {
    const ctx = Object.freeze({
      effect: setup => setup(),
      weworkConnections: Object.freeze({
        register: (owner, url, implementations) => {
          if (owner !== ctx || String(url) !== manifestUrl.href)
            throw new ConnectionError('invalid_connection', 'Invalid provider registration owner')
          return registry.register(owner, manifestUrl, implementations)
        },
      }),
    })
    const plugin = await import(pathToFileURL(entry))
    if (typeof plugin.apply !== 'function')
      throw new ConnectionError('invalid_connection', 'Missing provider entry apply function')
    await plugin.apply(ctx)
    const providers = new Set(
      definition.providers.map(item => `${definition.packageName}/${item.id}`)
    )
    if (
      registry.entries.size !== providers.size ||
      [...registry.entries.keys()].some(id => !providers.has(id))
    )
      throw new ConnectionError(
        'invalid_connection',
        'Provider registration does not match its declaration'
      )
    return {
      dispose,
      call(method, id, input, signal) {
        if (method === 'catalog') return registry.catalog({ ...input, providerId: id })
        if (!providers.has(id))
          throw new ConnectionError(
            'connection_unavailable',
            'Connection belongs to another package'
          )
        if (method === 'initializeObservation')
          return initializeObservation(registry, id, input, { signal })
        if (method === 'collectObservation') return runtime.collect(id, input, signal)
        return registry.call(id, method, input, { signal })
      },
    }
  } catch (error) {
    dispose()
    throw error
  }
}
