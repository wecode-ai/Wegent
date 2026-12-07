import { ConnectionError, dependencyPlan, dependencySources } from './connections.js'

export class ConnectionDependencies {
  constructor(request, satisfies) {
    this.request = request
    this.satisfies = satisfies
    this.inventoryReads = new Map()
  }

  inventory({ localOnly = false, sources } = {}) {
    const key = JSON.stringify([localOnly, sources])
    const pending = this.inventoryReads.get(key)
    if (pending) return pending
    const read = this.readInventory(localOnly, sources).finally(() =>
      this.inventoryReads.delete(key)
    )
    this.inventoryReads.set(key, read)
    return read
  }

  async readInventory(localOnly, sources) {
    const response = await this.request(
      'plugin/installed',
      localOnly ? { cwds: [], localOnly: true, sources } : { cwds: [] }
    )
    if (!Array.isArray(response.marketplaces) || response.marketplaceLoadErrors?.length) {
      throw new ConnectionError(
        'dependency_catalog_failed',
        'Cannot read the complete Codex plugin catalog'
      )
    }
    return response.marketplaces.flatMap(marketplace => {
      if (!Array.isArray(marketplace.plugins))
        throw new ConnectionError('dependency_catalog_failed', 'Invalid Codex marketplace')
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

  async plan(definition, catalog) {
    const installed = await this.inventory({
      localOnly: true,
      sources: Object.values(definition.dependencies).flatMap(dependencySources),
    })
    if (catalog === undefined) return dependencyPlan(definition, installed, this.satisfies)
    const response = catalog
    if (!Array.isArray(response.marketplaces) || response.marketplaceLoadErrors?.length) {
      throw new ConnectionError('dependency_catalog_failed', 'Cannot read the Codex plugin catalog')
    }
    const inventory = [...installed]
    for (const marketplace of response.marketplaces) {
      for (const plugin of marketplace.plugins ?? []) {
        if (
          inventory.some(
            item => item.marketplaceId === marketplace.name && item.pluginId === plugin.id
          )
        )
          continue
        inventory.push({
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
    return dependencyPlan(definition, inventory, this.satisfies)
  }

  // The owning Runtime executes installations; a reader only produces a plan.
  async installationPlan(definition, aliases, catalog) {
    if (!catalog || !Array.isArray(catalog.marketplaces))
      throw new ConnectionError(
        'dependency_catalog_failed',
        'Native dependency catalog is required'
      )
    const plan = await this.plan(definition, catalog)
    if (
      !Array.isArray(aliases) ||
      aliases.some(alias => !plan.some(item => item.alias === alias))
    ) {
      throw new ConnectionError('invalid_dependency', 'Unknown dependency alias')
    }
    const installations = []
    for (const dependency of plan.filter(item => aliases.includes(item.alias))) {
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
