/** Prefetch the plugins workspace chunks before the user opens the page. */
export function prefetchPluginsWorkspace(): void {
  void import('../PluginsWorkspace')
  void import('./MarketplaceCatalogView')
  void import('../PluginDetailView')
}
