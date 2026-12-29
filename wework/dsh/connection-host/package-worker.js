import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { satisfies } from 'semver'
import { ConnectionError, parseConnections } from '@wegent/dsh-plugin-runtime/connections'
import { ConnectionDependencies } from '@wegent/dsh-plugin-runtime/connection-dependencies'
import { createConnectionRuntime } from '@wegent/dsh-plugin-runtime/connection-runtime'
import { initializeObservation } from '@wegent/dsh-plugin-runtime/connection-observations'

const EMAIL_PROVIDER_ID = '@wegent/dsh-connection-runtime/email'
const EMAIL_PACKAGE_NAME = '@wegent/dsh-connection-runtime'

/**
 * Run the declared provider entry in a dedicated process. The caller owns
 * source approval, package verification and the lifetime of the child.
 */
export async function openConnectionPackage(packageRoot, { bridge } = {}) {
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
  const dependencies = bridge
    ? Object.assign(new ConnectionDependencies(async () => ({ marketplaces: [] }), satisfies), {
        inventory: options => bridge.inventory(options),
      })
    : { inventory: denyDependency }
  const request = bridge
    ? (method, params, options) => bridge.request(method, params, options)
    : denyDependency
  const runtime = createConnectionRuntime({
    dependencies,
    request,
    satisfies,
  })
  const { registry } = runtime
  const manifestUrl = pathToFileURL(manifestPath)
  const cleanups = []
  const pendingInjects = []
  const dispose = () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      try {
        cleanup()
      } catch {
        // Dispose all resources best-effort.
      }
    }
    runtime.dispose()
  }
  try {
    const secureStorage =
      bridge?.secureStorage && definition.packageName === EMAIL_PACKAGE_NAME
        ? Object.freeze({
            scope: namespace =>
              Object.freeze({
                get: key => bridge.secureStorage('get', namespace, key),
                set: (key, value) => bridge.secureStorage('set', namespace, key, value),
                delete: key => bridge.secureStorage('delete', namespace, key),
              }),
          })
        : undefined
    const pluginRuntime = secureStorage ? Object.freeze({ register() {} }) : undefined
    const ctx = Object.freeze({
      effect: setup => {
        const cleanup = setup()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      },
      weworkConnections: Object.freeze({
        register: (owner, url, implementations) => {
          if (owner !== ctx || String(url) !== manifestUrl.href)
            throw new ConnectionError('invalid_connection', 'Invalid provider registration owner')
          return registry.register(owner, manifestUrl, implementations)
        },
      }),
      ...(secureStorage
        ? {
            weworkSecureStorage: secureStorage,
            weworkPluginRuntime: pluginRuntime,
            inject: (services, callback) => {
              if (!Array.isArray(services) || services.some(name => !ctx[name])) return
              pendingInjects.push(Promise.resolve().then(() => callback(ctx)))
            },
          }
        : {}),
      get: name => ctx[name],
    })
    const plugin = await import(pathToFileURL(entry))
    if (typeof plugin.apply !== 'function')
      throw new ConnectionError('invalid_connection', 'Missing provider entry apply function')
    await plugin.apply(ctx)
    if (pendingInjects.length) await Promise.all(pendingInjects)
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
        if (method === 'dependencyPlan' || method === 'planDependencyInstallation') {
          if (!bridge)
            throw new ConnectionError(
              'connection_dependency_denied',
              'This package has no bound dependency'
            )
          const registered = registry.entries.get(id)
          if (!registered)
            throw new ConnectionError('connection_unavailable', 'Connection is not active')
          return method === 'dependencyPlan'
            ? dependencies.plan(registered.definition, undefined, registered)
            : dependencies.installationPlan(
                registered.definition,
                input.aliases,
                input.catalog,
                registered
              )
        }
        if (method === 'manageEmailAccounts') {
          if (id !== EMAIL_PROVIDER_ID)
            throw new ConnectionError(
              'invalid_connection',
              'Email account management is unsupported'
            )
          const registered = registry.entries.get(id)
          if (typeof registered?.implementation?.manageAccounts !== 'function')
            throw new ConnectionError('connection_unavailable', 'Connection is not active')
          const { __deadlineMs, ...accountInput } = input ?? {}
          const deadlineAt =
            typeof __deadlineMs === 'number' && Number.isFinite(__deadlineMs) && __deadlineMs > 0
              ? performance.now() + __deadlineMs
              : undefined
          return registered.implementation.manageAccounts(
            accountInput,
            signal,
            deadlineAt ? { deadlineAt } : undefined
          )
        }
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
