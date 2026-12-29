import { ConnectionError, ConnectionRegistry, dependencySources } from './connections.js'
import { connectionTools } from './connection-tools.js'
import { collectObservation, collectionOptions } from './connection-observations.js'
import { EventBus } from './event-bus.js'

// Diagnostic metadata must not split a shared provider poll.
function queryKey({ observationId: _observationId, ...value }) {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map(key => [key, item[key]])
        )
      : item
  )
}

/** Provider execution depends on read capabilities, never on a model session. */
export function createConnectionRuntime({ dependencies, request, satisfies, beforeRequest }) {
  const registry = new ConnectionRegistry({
    inventory: options => dependencies.inventory(options),
    satisfies,
    context: identity =>
      Object.freeze({
        ...identity,
        ...connectionTools(
          identity,
          dependencies,
          async (method, params) => {
            await beforeRequest?.()
            identity.signal.throwIfAborted()
            return request(method, params, { signal: identity.signal })
          },
          satisfies
        ),
      }),
  })
  const events = new EventBus()
  const registered = new WeakSet()
  return {
    registry,
    events,
    collect(providerId, input, signal) {
      const entry = registry.entries.get(providerId)
      if (!entry)
        throw new ConnectionError('connection_unavailable', 'Connection plugin is not active')
      if (!registered.has(entry)) {
        const unregister = events.registerProvider(providerId, {
          plan(entries) {
            const groups = new Map()
            for (const entry of entries) {
              const key = queryKey(entry.query)
              const group = groups.get(key) ?? { key, query: entry.query, entries: [] }
              group.entries.push(entry)
              groups.set(key, group)
            }
            return groups.values()
          },
          poll(input, signal, publishProgress) {
            return collectObservation(registry, providerId, input, { signal, publishProgress })
          },
          select: result => result,
        })
        entry.controller.signal.addEventListener('abort', unregister, { once: true })
        registered.add(entry)
      }
      const query = {
        source: input.source,
        checkpoint: input.checkpoint ?? null,
        ...collectionOptions(input),
      }
      return events.request(providerId, query, signal)
    },
    dispose() {
      events.stop()
      registry.dispose()
    },
    registration: () => ({
      observationOnlyProviders: [...registry.entries.values()]
        .map(entry => ({
          providerId: entry.id,
          resourceKinds: entry.provider.resourceKinds.filter(
            kind => !entry.provider.reviewHistory?.resourceKinds.includes(kind)
          ),
        }))
        .filter(entry => entry.resourceKinds.length),
      reviewHistoryProviders: [...registry.entries.values()]
        .filter(entry => entry.provider.reviewHistory)
        .map(entry => ({
          providerId: entry.id,
          resourceKinds: entry.provider.reviewHistory.resourceKinds,
        })),
      providerGuidance: [...registry.entries.values()]
        .filter(entry => entry.provider.assistance)
        .map(entry => ({ providerId: entry.id, assistance: entry.provider.assistance })),
      providers: [...registry.entries.values()].map(entry => ({
        providerId: entry.id,
        ...(entry.provider.channel ? { channel: entry.provider.channel } : {}),
        ...(entry.provider.activationMode ? { activationMode: entry.provider.activationMode } : {}),
        ...(entry.provider.resourceSelection
          ? { resourceSelection: entry.provider.resourceSelection }
          : {}),
        actions: (entry.provider.actions ?? []).map(action => ({
          id: action.id,
          resourceKinds: action.resourceKinds,
        })),
      })),
      dependencyReferences: [...registry.entries.values()].flatMap(entry =>
        entry.provider.uses.flatMap(alias =>
          dependencySources(entry.definition.dependencies[alias]).map(source => ({
            providerId: entry.id,
            alias,
            marketplaceId: source.marketplaceId,
            pluginId: source.pluginId,
            version: entry.definition.dependencies[alias].version,
            mcpRead:
              !!entry.provider.mcpReadTools?.[alias] ||
              (!entry.provider.cliReadTools?.[alias] && !entry.provider.cliActionTools?.[alias]),
            readTools: entry.provider.mcpReadTools?.[alias] ?? [],
            cliReadTools: entry.provider.cliReadTools?.[alias] ?? null,
            ...(entry.provider.cliActionTools?.[alias]
              ? { cliActionTools: entry.provider.cliActionTools[alias] }
              : {}),
          }))
        )
      ),
    }),
  }
}
