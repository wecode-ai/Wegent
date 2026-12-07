import { createHash } from 'node:crypto'
import { ConnectionError } from '@wegent/dsh-plugin-runtime/connections'
import { startConnectionPackage } from './package-process.js'

const PREFIX = 'temporary-connection:'
const METHODS = new Set([
  'check',
  'listResources',
  'validate',
  'initializeObservation',
  'collectObservation',
  'readSource',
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

export function createScopedPackages(providerPrefix = temporaryProviderPrefix) {
  const providers = new Map()
  const scopes = new Map()
  const lifetime = new AbortController()
  return {
    // Package contents and scope come from an approved host operation.
    async start(scope, root, options) {
      if (!scope || !/^[a-f0-9]{64}$/.test(options.sha256) || lifetime.signal.aborted)
        throw unavailable()
      const worker = await startConnectionPackage(root, {
        home: options.home,
        signal: lifetime.signal,
      })
      try {
        const catalog = await worker.call(
          'catalog',
          undefined,
          { checkAccounts: false },
          lifetime.signal
        )
        if (lifetime.signal.aborted) throw unavailable()
        const prefix = providerPrefix(scope, options.sha256)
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
        for (const entry of entries) {
          providers.set(entry.id, entry)
          scoped.add(entry)
        }
        let stopping
        const stop = () => {
          stopping ??= (async () => {
            for (const entry of entries) {
              if (providers.get(entry.id) === entry) providers.delete(entry.id)
              scoped.delete(entry)
            }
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
      for (const entry of scopes.get(scope) ?? []) if (entry.id.startsWith(prefix)) return true
      return false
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
      if (!entry || entry.scope !== scope || !METHODS.has(method)) throw unavailable()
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
