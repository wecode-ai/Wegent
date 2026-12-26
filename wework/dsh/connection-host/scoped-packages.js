import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { ConnectionError, parseConnections } from '@wegent/dsh-plugin-runtime/connections'
import { startConnectionPackage } from './package-process.js'

const PREFIX = 'temporary-connection:'
const EMAIL_PROVIDER_ID = '@wegent/dsh-connection-runtime/email'
const METHODS = new Set([
  'check',
  'listResources',
  'validate',
  'initializeObservation',
  'collectObservation',
  'readSource',
])
const ACTION_METHODS = new Set([
  'executeAction',
  'dependencyPlan',
  'planDependencyInstallation',
  'manageEmailAccounts',
])

export function isTemporaryProvider(id) {
  return typeof id === 'string' && id.startsWith(PREFIX)
}

export function temporaryProviderPrefix(scope, digest) {
  const handle = createHash('sha256')
    .update(JSON.stringify([scope, digest]))
    .digest('hex')
  return `${PREFIX}${handle}/`
}

function unavailable() {
  return new ConnectionError('connection_unavailable', 'Connection is unavailable in this scope')
}

function withProvider(resource, id) {
  return resource && typeof resource === 'object' ? { ...resource, providerId: id } : resource
}

const PROVIDER_SCOPED_BRIDGE_METHODS = new Set([
  'runtime.connections.cli',
  'runtime.connections.mcp',
  'runtime.connections.cliAction',
])

async function readDeclaredNativeProviders(packageRoot) {
  const realRoot = await realpath(packageRoot)
  const manifestPath = join(realRoot, 'package.json')
  if ((await realpath(manifestPath)) !== manifestPath)
    throw new ConnectionError('invalid_connection', 'Provider manifest is not a package file')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const definition = parseConnections(manifest)
  if (!definition)
    throw new ConnectionError('invalid_connection', 'Missing connection package declaration')
  return new Set(definition.providers.map(provider => `${definition.packageName}/${provider.id}`))
}

function assertAllowedProvider(providerId, allowedNativeProviders) {
  if (typeof providerId !== 'string' || !allowedNativeProviders.has(providerId)) {
    throw new ConnectionError(
      'connection_dependency_denied',
      'Connection provider does not belong to this package'
    )
  }
}

function scopedBridge(bridge, prefix, allowedNativeProviders) {
  if (!bridge) return bridge
  return {
    ...bridge,
    inventory: (params, signal) => {
      if (!params || !Array.isArray(params.references)) {
        throw new ConnectionError(
          'connection_dependency_denied',
          'Connection dependency inventory requires declared package references'
        )
      }
      const references = params.references.map(ref => {
        assertAllowedProvider(ref?.providerId, allowedNativeProviders)
        return prefix ? { ...ref, providerId: prefix + ref.providerId } : ref
      })
      return bridge.inventory(
        {
          references,
          ...(params.localOnly !== undefined ? { localOnly: Boolean(params.localOnly) } : {}),
        },
        signal
      )
    },
    request: (method, params, options) => {
      if (PROVIDER_SCOPED_BRIDGE_METHODS.has(method)) {
        assertAllowedProvider(params?.providerId, allowedNativeProviders)
        const nextParams = prefix ? { ...params, providerId: prefix + params.providerId } : params
        return bridge.request(method, nextParams, options)
      }
      if (params && typeof params === 'object' && params.providerId !== undefined) {
        assertAllowedProvider(params.providerId, allowedNativeProviders)
        const nextParams = prefix ? { ...params, providerId: prefix + params.providerId } : params
        return bridge.request(method, nextParams, options)
      }
      return bridge.request(method, params, options)
    },
  }
}

export function createScopedPackages(
  providerPrefix = temporaryProviderPrefix,
  { allowActions = false, bridge: defaultBridge } = {}
) {
  const providers = new Map()
  const scopes = new Map()
  const prefixes = new Map()
  const lifetime = new AbortController()
  return {
    // Package contents and scope come from an approved host operation.
    async start(scope, root, options) {
      if (!scope || !/^[a-f0-9]{64}$/.test(options.sha256) || lifetime.signal.aborted)
        throw unavailable()
      const prefix = providerPrefix(scope, options.sha256)
      const allowedNativeProviders = await readDeclaredNativeProviders(root)
      const worker = await startConnectionPackage(root, {
        home: options.home,
        signal: lifetime.signal,
        bridge: scopedBridge(options.bridge ?? defaultBridge, prefix, allowedNativeProviders),
        ownerId: options.ownerId,
        allowSecureStorage: options.allowSecureStorage === true,
        allowGitBridge: options.allowGitBridge === true,
      })
      try {
        const catalog = await worker.call(
          'catalog',
          undefined,
          { checkAccounts: false },
          lifetime.signal
        )
        if (lifetime.signal.aborted) throw unavailable()
        if (catalog.some(provider => !allowedNativeProviders.has(provider.id)))
          throw new ConnectionError(
            'invalid_connection',
            'Worker catalog contains undeclared provider'
          )
        const entries = catalog.map(provider => ({
          scope,
          worker,
          nativeId: provider.id,
          id: prefix + provider.id,
        }))
        if (entries.some(entry => providers.has(entry.id)))
          throw new ConnectionError(
            'connection_already_active',
            'Temporary connection version is already active'
          )
        const scoped = scopes.get(scope) ?? new Set()
        scopes.set(scope, scoped)
        const scopedPrefixes = prefixes.get(scope) ?? new Map()
        prefixes.set(scope, scopedPrefixes)
        for (const entry of entries) {
          providers.set(entry.id, entry)
          scoped.add(entry)
        }
        scopedPrefixes.set(prefix, (scopedPrefixes.get(prefix) ?? 0) + entries.length)
        let stopping
        const stop = () => {
          stopping ??= (async () => {
            for (const entry of entries) {
              if (providers.get(entry.id) === entry) providers.delete(entry.id)
              scoped.delete(entry)
            }
            const remaining = (scopedPrefixes.get(prefix) ?? 0) - entries.length
            if (remaining > 0) scopedPrefixes.set(prefix, remaining)
            else scopedPrefixes.delete(prefix)
            if (!scopedPrefixes.size && prefixes.get(scope) === scopedPrefixes)
              prefixes.delete(scope)
            if (!scoped.size && scopes.get(scope) === scoped) scopes.delete(scope)
            await worker.dispose()
            await options.cleanup?.()
          })()
          return stopping
        }
        for (const entry of entries) entry.stop = stop
        void worker.closed.then(stop).catch(() => {})
        return {
          providers: entries.map(entry => entry.id),
          catalog: catalog.map(provider => ({ ...provider, id: prefix + provider.id })),
          alive: worker.alive,
          stop,
        }
      } catch (error) {
        await worker.dispose()
        throw error
      }
    },
    async catalog(scope, { providerId, checkAccounts = true } = {}, signal) {
      if (!scope) return []
      if (providerId) {
        const entry = providers.get(providerId)
        if (entry?.scope !== scope) return []
        const page = await entry.worker.call('catalog', entry.nativeId, { checkAccounts }, signal)
        return providers.get(providerId) === entry && page.length
          ? [{ ...page[0], id: providerId }]
          : []
      }
      const scoped = [...(scopes.get(scope) ?? [])]
      const workers = new Map()
      for (const { worker } of scoped)
        if (!workers.has(worker))
          workers.set(worker, worker.call('catalog', undefined, { checkAccounts }, signal))
      const pages = new Map()
      await Promise.all(
        [...workers].map(async ([worker, pending]) => {
          try {
            pages.set(worker, new Map((await pending).map(item => [item.id, item])))
          } catch {
            pages.set(worker, new Map())
          }
        })
      )
      return scoped.flatMap(entry => {
        const provider = pages.get(entry.worker).get(entry.nativeId)
        return provider && providers.get(entry.id) === entry ? [{ ...provider, id: entry.id }] : []
      })
    },
    hasPackage(scope, prefix) {
      return (prefixes.get(scope)?.get(prefix) ?? 0) > 0
    },
    has(scope, id) {
      return providers.get(id)?.scope === scope
    },
    async stop(scope, id) {
      const entry = providers.get(id)
      if (!entry) return
      if (entry.scope !== scope) throw unavailable()
      await entry.stop()
    },
    async call(scope, id, method, input, signal) {
      const entry = providers.get(id)
      const allowed =
        METHODS.has(method) ||
        (allowActions &&
          ACTION_METHODS.has(method) &&
          (method !== 'manageEmailAccounts' || entry?.nativeId === EMAIL_PROVIDER_ID))
      if (!entry || entry.scope !== scope || !allowed) throw unavailable()
      let parameters = input
      if (input?.source)
        parameters = { ...input, source: withProvider(input.source, entry.nativeId) }
      else if (input?.providerId === id) parameters = withProvider(input, entry.nativeId)
      const result = await entry.worker.call(method, entry.nativeId, parameters, signal)
      if (providers.get(id) !== entry) throw unavailable()
      if (method === 'initializeObservation')
        return { ...result, source: withProvider(result.source, id) }
      if (method === 'listResources')
        return { ...result, items: result.items.map(item => withProvider(item, id)) }
      return result
    },
    async dispose() {
      lifetime.abort(unavailable())
      const stops = new Set([...providers.values()].map(entry => entry.stop))
      await Promise.all([...stops].map(stop => stop()))
    },
  }
}
