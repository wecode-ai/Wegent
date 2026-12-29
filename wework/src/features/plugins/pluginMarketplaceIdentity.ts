export {
  marketplaceNameForVisibility,
  managedComposerMarketplaceName as managedMarketplaceName,
} from '@wegent/chat-core/composer-plugin-metadata'

export function createdPluginSlugFromKey(pluginKey: string): string {
  return pluginKey.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
}
