import { useMemo } from 'react'
import { useRuntimeComposerCatalog } from '@/components/chat/composer/useRuntimeComposerCatalog'
import { useWorkspaceTabsReader } from '@/features/workspace-tabs/workspaceTabsContextValue'

/** Keep configuration drafts mounted while browsing available plugins. */
export function useStandInComposerCatalog(...args: Parameters<typeof useRuntimeComposerCatalog>) {
  const catalog = useRuntimeComposerCatalog(...args)
  const readTabs = useWorkspaceTabsReader()
  return useMemo(
    () => ({
      ...catalog,
      openMarketplace: readTabs
        ? () => readTabs().openTab('auxiliary', { contentRoute: '/plugins' })
        : undefined,
    }),
    [catalog, readTabs]
  )
}
