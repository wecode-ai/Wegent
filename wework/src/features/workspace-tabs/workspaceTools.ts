import { workspaceTabForRoute } from './workspaceDisplayTabs'
import { useMemo } from 'react'
import type { WeworkDshSidebarNavigationItem } from '@/features/dsh-runtime/dshSidebarNavigation'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import { useDshSlotEntries } from '@/features/dsh-runtime/useDshSlotEntries'
import { inferWorkspaceTabKind } from './workspaceTabs'
import type { WorkspaceTabsContextValue } from './workspaceTabsContextValue'

export function useWorkspaceTools(experimentalFeaturesEnabled: boolean) {
  const registered = useDshSlotEntries<WeworkDshSidebarNavigationItem>(
    WEWORK_DSH_SLOTS.sidebarNavigation
  )
  return useMemo(
    () =>
      registered
        .filter(item => !item.experimental || experimentalFeaturesEnabled)
        .sort((left, right) => (left.order ?? 100) - (right.order ?? 100)),
    [experimentalFeaturesEnabled, registered]
  )
}

export function openWorkspaceTool(
  workspace: Pick<WorkspaceTabsContextValue, 'tabs' | 'openTab' | 'selectTab'>,
  contentRoute: string,
  title?: string
) {
  const existing = workspaceTabForRoute(workspace.tabs, contentRoute)
  if (existing) workspace.selectTab(existing.id)
  else
    workspace.openTab(inferWorkspaceTabKind(contentRoute.split('?', 1)[0]), { contentRoute, title })
}
