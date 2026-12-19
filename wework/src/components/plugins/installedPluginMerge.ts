import i18n from '@/i18n'
import type { InstalledPlugin } from '@/types/api'
import { installedPluginSourceLabel as sourceLabel } from '@wegent/chat-core/installed-plugin-merge'
import { isBundledInstalledPlugin } from './pluginSourcePresentation'
export * from '@wegent/chat-core/installed-plugin-merge'
export function installedPluginSourceLabel(item: InstalledPlugin): string {
  if (isBundledInstalledPlugin(item)) return i18n.t('workbench.plugins_source_builtin')
  return sourceLabel(item, key => i18n.t(key))
}
