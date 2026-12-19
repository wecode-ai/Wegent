import type { LocalConnectorAuthTarget } from '@/api/local/localConnectorAuth'

interface PendingLocalAuth {
  target: LocalConnectorAuthTarget
  purpose: 'install' | 'manage'
  title: string
  description?: string
  resolve(): void
  reject(error: Error): void
}
export const marketplaceUninstallOperationKey = (id: string | number) =>
  JSON.stringify(['marketplace-uninstall', String(id)])

interface ConfigurationScope {
  pending: Map<string, symbol>
  observers: Set<() => void>
  revision: number
}

const configurationScopes = new Map<string, ConfigurationScope>()
let configurationRevision = 0

function configurationScopeFor(key: string): ConfigurationScope {
  let scope = configurationScopes.get(key)
  if (!scope) {
    scope = { pending: new Map(), observers: new Set(), revision: ++configurationRevision }
    configurationScopes.set(key, scope)
  }
  return scope
}

function releaseIdleConfigurationScope(key: string, scope: ConfigurationScope) {
  if (!scope.pending.size && !scope.observers.size && configurationScopes.get(key) === scope)
    configurationScopes.delete(key)
}

export function createPluginWorkspaceOperations(key: string) {
  let snapshot: {
    installingMarketplacePluginIds: Set<string | number>
    uninstallingPluginIds: Set<string>
    updatingPluginPolicyIds: Set<string | number>
    connectorActionSlug: string | null
    connectorAuthRevision: number
    pendingLocalConnectorAuth: PendingLocalAuth | null
    configurationRevision: number
  } = {
    installingMarketplacePluginIds: new Set(),
    uninstallingPluginIds: new Set(),
    updatingPluginPolicyIds: new Set(),
    connectorActionSlug: null,
    connectorAuthRevision: 0,
    pendingLocalConnectorAuth: null,
    configurationRevision: 0,
  }
  const preparing = new Set<string | number>()
  const observers = new Set<() => void>()
  let generation = 0
  const publish = (patch: Partial<typeof snapshot>) => {
    snapshot = { ...snapshot, ...patch }
    observers.forEach(listener => listener())
  }
  const configurationChanged = () => {
    publish({ configurationRevision: configurationScopes.get(key)?.revision ?? 0 })
  }
  const publishConfiguration = (scope: ConfigurationScope) => {
    scope.revision = ++configurationRevision
    scope.observers.forEach(listener => listener())
  }
  return {
    key,
    getSnapshot() {
      const revision = configurationScopes.get(key)?.revision ?? 0
      if (snapshot.configurationRevision !== revision)
        snapshot = { ...snapshot, configurationRevision: revision }
      return snapshot
    },
    subscribe(listener: () => void) {
      observers.add(listener)
      const scope = configurationScopeFor(key)
      scope.observers.add(configurationChanged)
      return () => {
        observers.delete(listener)
        queueMicrotask(() => {
          if (!observers.size) {
            scope.observers.delete(configurationChanged)
            releaseIdleConfigurationScope(key, scope)
            generation += 1
            preparing.clear()
            snapshot.pendingLocalConnectorAuth?.reject(new Error('Plugin scope changed'))
            publish({
              installingMarketplacePluginIds: new Set(),
              uninstallingPluginIds: new Set(),
              updatingPluginPolicyIds: new Set(),
              connectorActionSlug: null,
            })
          }
        })
      }
    },
    isPreparing: (id: string | number) => preparing.has(id),
    reservePreparation(id: string | number) {
      preparing.add(id)
    },
    releasePreparation(id: string | number) {
      preparing.delete(id)
    },
    beginInstall(id: string | number) {
      publish({
        installingMarketplacePluginIds: new Set(snapshot.installingMarketplacePluginIds).add(id),
      })
    },
    finishInstall(id: string | number) {
      const next = new Set(snapshot.installingMarketplacePluginIds)
      next.delete(id)
      publish({ installingMarketplacePluginIds: next })
    },
    beginUninstall(id: string | number, marketplaceItemId?: string | number) {
      const next = new Set(snapshot.uninstallingPluginIds).add(String(id))
      if (marketplaceItemId !== undefined)
        next.add(marketplaceUninstallOperationKey(marketplaceItemId))
      publish({ uninstallingPluginIds: next })
    },
    finishUninstall(id: string | number, marketplaceItemId?: string | number) {
      const next = new Set(snapshot.uninstallingPluginIds)
      next.delete(String(id))
      if (marketplaceItemId !== undefined)
        next.delete(marketplaceUninstallOperationKey(marketplaceItemId))
      publish({ uninstallingPluginIds: next })
    },
    beginPolicy(id: string | number) {
      publish({ updatingPluginPolicyIds: new Set(snapshot.updatingPluginPolicyIds).add(id) })
    },
    finishPolicy(id: string | number) {
      const next = new Set(snapshot.updatingPluginPolicyIds)
      next.delete(id)
      publish({ updatingPluginPolicyIds: next })
    },
    beginConnector(slug: string) {
      if (snapshot.connectorActionSlug !== null) return null
      const token = ++generation
      publish({
        connectorActionSlug: slug,
        connectorAuthRevision: snapshot.connectorAuthRevision + 1,
      })
      return token
    },
    finishConnector(token: number) {
      if (token !== generation) return
      publish({
        connectorActionSlug: null,
        connectorAuthRevision: snapshot.connectorAuthRevision + 1,
      })
    },
    beginConfiguration(pluginKey: string): symbol | null {
      const scope = configurationScopeFor(key)
      if (scope.pending.has(pluginKey)) return null
      const token = Symbol(pluginKey)
      scope.pending.set(pluginKey, token)
      publishConfiguration(scope)
      return token
    },
    finishConfiguration(pluginKey: string, token: symbol): void {
      const scope = configurationScopes.get(key)
      if (!scope || scope.pending.get(pluginKey) !== token) return
      scope.pending.delete(pluginKey)
      publishConfiguration(scope)
      releaseIdleConfigurationScope(key, scope)
    },
    isConfigurationBusy(pluginKey: string): boolean {
      return configurationScopes.get(key)?.pending.has(pluginKey) ?? false
    },
    promptLocalAuth(input: Omit<PendingLocalAuth, 'resolve' | 'reject'>) {
      return new Promise<void>((resolve, reject) => {
        snapshot.pendingLocalConnectorAuth?.reject(new Error('Connector authorization superseded'))
        const pending: PendingLocalAuth = {
          ...input,
          resolve() {
            if (snapshot.pendingLocalConnectorAuth === pending)
              publish({ pendingLocalConnectorAuth: null })
            resolve()
          },
          reject(error) {
            if (snapshot.pendingLocalConnectorAuth === pending)
              publish({ pendingLocalConnectorAuth: null })
            reject(error)
          },
        }
        publish({ pendingLocalConnectorAuth: pending })
      })
    },
    dismissLocalAuth(pending: PendingLocalAuth | null) {
      if (pending && snapshot.pendingLocalConnectorAuth === pending)
        publish({ pendingLocalConnectorAuth: null })
    },
  }
}
