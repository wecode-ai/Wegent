import {
  ConnectionError,
  dependencyPlan,
  dependencySources,
  resolveProviderDependencies,
} from './connections.js'

function sourceKey(marketplace, plugin) {
  return JSON.stringify([marketplace, plugin])
}

function indexCatalog(catalog) {
  if (!Array.isArray(catalog.marketplaces) || catalog.marketplaceLoadErrors?.length) {
    throw new ConnectionError('dependency_catalog_failed', 'Cannot read the Codex plugin catalog')
  }
  const entries = new Map()
  for (const marketplace of catalog.marketplaces) {
    for (const plugin of marketplace.plugins ?? []) {
      const key = sourceKey(marketplace.name, plugin.id)
      if (entries.has(key)) continue
      entries.set(key, {
        marketplaceId: marketplace.name,
        pluginId: plugin.id,
        name: plugin.name,
        installed: false,
        enabled: false,
        version: plugin.localVersion ?? plugin.version,
        marketplacePath: marketplace.path,
        availability: plugin.availability,
      })
    }
  }
  return entries
}

export class ConnectionDependencies {
  constructor(request, satisfies) {
    this.request = request
    this.satisfies = satisfies
    this.inventoryReads = new Map()
  }

  inventory({ localOnly = false, sources, references } = {}) {
    const key = JSON.stringify([localOnly, sources, references])
    const pending = this.inventoryReads.get(key)
    if (pending) return pending
    const read = this.readInventory(localOnly, sources, references).finally(() =>
      this.inventoryReads.delete(key)
    )
    this.inventoryReads.set(key, read)
    return read
  }

  async readInventory(localOnly, sources, references) {
    const response = await this.request(
      'plugin/installed',
      references ? { references } : localOnly ? { localOnly, sources, cwds: [] } : { cwds: [] }
    )
    if (!Array.isArray(response.marketplaces) || response.marketplaceLoadErrors?.length) {
      throw new ConnectionError(
        'dependency_catalog_failed',
        'Cannot read the connection dependency inventory'
      )
    }
    return response.marketplaces.flatMap(marketplace => {
      if (!Array.isArray(marketplace.plugins))
        throw new ConnectionError('dependency_catalog_failed', 'Invalid dependency marketplace')
      return marketplace.plugins.map(plugin => ({
        marketplaceId: marketplace.name,
        pluginId: plugin.id,
        name: plugin.name,
        installed: plugin.installed === true,
        enabled: plugin.enabled === true,
        version: plugin.localVersion ?? plugin.version ?? null,
        marketplacePath: marketplace.path ?? null,
        availability: plugin.availability,
        ...(plugin.unavailable === true && { unavailable: true }),
      }))
    })
  }

  async plan(definition, catalog, entry) {
    const installed = options => this.inventory(options)
    const resolve = inventory =>
      entry
        ? resolveProviderDependencies(entry, inventory, this.satisfies)
        : inventory({
            localOnly: true,
            sources: Object.values(definition.dependencies).flatMap(dependencySources),
          }).then(rows => dependencyPlan(definition, rows, this.satisfies))
    if (catalog === undefined) return resolve(installed)
    const available = indexCatalog(catalog)
    return resolve(async options => {
      const rows = [...(await installed(options))]
      const existing = new Set(rows.map(row => sourceKey(row.marketplaceId, row.pluginId)))
      const keys = (options.references ?? options.sources)?.map(row =>
        sourceKey(row.marketplaceId, row.pluginId)
      )
      for (const key of keys ?? available.keys()) {
        const row = available.get(key)
        if (row && !existing.has(key)) rows.push(row)
      }
      return rows
    })
  }

  // The owning Runtime executes installations; a reader only produces a plan.
  async installationPlan(definition, aliases, catalog, entry) {
    if (!catalog || !Array.isArray(catalog.marketplaces))
      throw new ConnectionError(
        'dependency_catalog_failed',
        'Native dependency catalog is required'
      )
    const plan = await this.plan(definition, catalog, entry)
    const known = new Set(plan.map(item => item.alias))
    if (!Array.isArray(aliases) || aliases.some(alias => !known.has(alias))) {
      throw new ConnectionError('invalid_dependency', 'Unknown dependency alias')
    }
    const requested = new Set(aliases)
    const installations = []
    for (const dependency of plan.filter(item => requested.has(item.alias))) {
      if (dependency.status === 'ready') continue
      if (dependency.status !== 'missing' || !dependency.resolved) {
        throw new ConnectionError(
          'dependency_conflict',
          `Resolve dependency ${dependency.alias} before installing`
        )
      }
      const target = dependency.resolved
      if (
        dependency.version !== '*' &&
        (!target.version || !this.satisfies(target.version, dependency.version))
      ) {
        throw new ConnectionError(
          'dependency_conflict',
          'The available dependency version is incompatible'
        )
      }
      if (target.availability === 'DISABLED_BY_ADMIN') {
        throw new ConnectionError(
          'dependency_denied',
          'Dependency installation is disabled by the administrator'
        )
      }
      installations.push({ alias: dependency.alias, version: dependency.version, target })
    }
    return { dependencies: plan, installations }
  }
}
