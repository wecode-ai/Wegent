import { iconModule, iconModuleSource, revision } from '@wegent/collaboration/icons/lucide'

export function workbenchIcons() {
  return {
    name: `wework-icon-artwork-${revision}`,
    enforce: 'pre' as const,
    load: {
      filter: { id: iconModule },
      handler: iconModuleSource,
    },
  }
}
