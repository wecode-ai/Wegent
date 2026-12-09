import { createPluginAssetResolver } from '@wegent/chat-core/plugin-assets'
export { pluginNameInitial } from '@wegent/chat-core/plugin-reference'
export type { ResolvedPluginLogo } from '@wegent/chat-core/plugin-assets'

const PLUGIN_IMAGE_ROUTE = '/wework/executor/v1/plugin-image'

function localPluginImageUrl(path: string): string {
  if (path.startsWith(`${PLUGIN_IMAGE_ROUTE}?`)) {
    const url = new URL(path, 'http://wework.local')
    if (
      url.pathname === PLUGIN_IMAGE_ROUTE &&
      url.searchParams.size === 1 &&
      url.searchParams.get('path') &&
      !url.hash
    ) {
      return path
    }
  }
  return `${PLUGIN_IMAGE_ROUTE}?path=${encodeURIComponent(path)}`
}

export const {
  isNeutralPluginIconUrl,
  isRelativePluginAssetPath,
  resolvePluginAssetUrl,
  currentPluginLogoAppearanceMode,
  resolvePluginLogoUrl,
  installedPluginHasRelativeLogo,
  resolveInstalledPluginLogoUrl,
  resolvePluginLogo,
  resolvePreferredPluginLogo,
} = createPluginAssetResolver(localPluginImageUrl)
