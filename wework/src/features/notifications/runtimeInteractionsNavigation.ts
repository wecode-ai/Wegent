import { workspaceTabForId } from '@/features/workspace-tabs/workspaceDisplayTabs'
import type { WorkspaceTabsContextValue } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { INTERACTIONS_PATH, INTERACTIONS_TAB_ID } from './RuntimeInteractionsContext'

export function openRuntimeInteractionsTab(
  tabs: Pick<WorkspaceTabsContextValue, 'tabs' | 'selectTab' | 'openTab'>,
  title: string,
  contentRoute = INTERACTIONS_PATH
) {
  // The sidebar owns the return destination. Independent queues keep their own selection.
  const existing = workspaceTabForId(tabs.tabs, INTERACTIONS_TAB_ID)
  const destination = { title, contentRoute }
  if (existing) tabs.selectTab(existing.id, destination)
  else tabs.openTab('auxiliary', { id: INTERACTIONS_TAB_ID, ...destination })
}
